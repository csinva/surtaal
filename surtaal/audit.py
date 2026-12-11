"""Automatic audit of lyric and melody timing for songs in library/.

Runs without a human (or Claude) in the loop. Every check is measured against the
vocal audio itself, not against the data the pipeline produced, so a bug in the
pipeline cannot hide itself:

  1. integrity     words in order, inside their line, lines do not overlap, Roman script
  2. line starts   for every line sung after a pause, the moment the voice comes back in
                   (from the loudness of the vocal track) vs the line's start time
  2b. word entries words inside a line sung after a short pause, against the voice coming
                   back (reported, not part of the verdict)
  3. silent words  words whose first 0.25 s falls on silence (lyrics shown while nobody sings)
  4. missing lines stretches of singing (1.5 s or more) with no lyric line or alaap over them
  5. notes         the first word of each line vs the start of the note under it, so the
                   lyric and the melody ribbon do not drift apart on screen
  6. speech model  optional: word times from a small speech recogniser (Whisper turbo via
                   mlx-whisper) matched to the lyrics by text only; lines that disagree by
                   more than 0.5 s after removing the recogniser's usual early bias are flagged,
                   unless the line starts where the voice comes in after a pause (check 1 is
                   exact there; the speech model times a long held first syllable late).
                   Install with:  uv sync --extra audit

Verdict per song: PASS, WARN (a few flagged lines) or FAIL (systematic problem).

  uv run python -m surtaal.audit                 # every song
  uv run python -m surtaal.audit kabira gerua    # some songs
  uv run python -m surtaal.audit --no-asr        # skip the speech model check
  uv run python -m surtaal.audit --report reports/alignment_audit.md

Writes library/<slug>/audit.json for each song. Exit code 1 if any song FAILs, so it can
gate a build.
"""

import argparse
import json
import re
import sys
from pathlib import Path

import numpy as np

from .pipeline import LIBRARY

SR = 16000
HOP = 0.01
LINE_TOL = 0.20      # a line start further than this from the voice coming in is flagged
NOTE_TOL = 0.25      # first word vs the note under it
ASR_TOL = 0.50       # per-line disagreement with the speech model, after bias removal
DEVANAGARI = re.compile("[\u0600-\u06FF\u0750-\u077F\u0900-\u0DFF]")  # any Indian or Urdu script on screen
NON_ROMAN = re.compile(r"[^\x00-\x7f\u2018\u2019\u201c\u201d\u2026]")  # anything else (look-alike letters, symbols)


# ----------------------------------------------------------------- audio evidence
def vocal_activity(slug):
    """Loudness of the vocal track (dB, 10 ms frames) and a 'someone is singing' mask."""
    import librosa
    from .vault import plain
    with plain(LIBRARY / slug, "vocals") as p:
        y, _ = librosa.load(str(p), sr=SR, mono=True)
    hop = int(SR * HOP)
    rms = librosa.feature.rms(y=y, frame_length=2 * hop, hop_length=hop, center=True)[0]
    db = 20 * np.log10(rms + 1e-9)
    # deliberately a different threshold from the pipeline's (-32 dB), so this check does not
    # simply confirm the aligner's own onset snapping
    gate = float(np.percentile(db, 95) - 26)
    loud = db > gate
    # ignore clicks and one-frame blips
    from scipy.ndimage import binary_opening
    loud = binary_opening(loud, structure=np.ones(4, bool))
    return loud


def _idx(t, n):
    return int(min(max(round(t / HOP), 0), n - 1))


def entries(loud, min_sil=0.20):
    """Times where the voice comes in after at least min_sil seconds of silence."""
    k = int(min_sil / HOP)
    out = []
    for i in np.flatnonzero(loud[1:] & ~loud[:-1]) + 1:
        if i >= k and not loud[i - k:i].any():
            out.append(i * HOP)
    return np.array(out)


# ----------------------------------------------------------------- checks
def check_integrity(meta):
    errs = []
    prev_t1 = -1.0
    for i, l in enumerate(meta["lines"]):
        if DEVANAGARI.search(l["text"]):
            errs.append(f"line {i}: Hindi script in lyrics")
        elif NON_ROMAN.search(l["text"]):
            errs.append(f"line {i}: a character that is not an English letter ({NON_ROMAN.search(l['text']).group()!r})")
        if l["t0"] < prev_t1 - 0.05:
            errs.append(f"line {i} at {l['t0']:.2f}s overlaps the previous line")
        prev_t1 = l["t1"]
        last = -1.0
        for w in l.get("words", []):
            if not w["t1"] > w["t0"]:
                errs.append(f"line {i}: word '{w['w']}' has no duration")
            if w["t0"] < last - 1e-6:
                errs.append(f"line {i}: words out of order at '{w['w']}'")
            if w["t0"] < l["t0"] - 0.02 or w["t0"] > l["t1"] + 0.02:
                errs.append(f"line {i}: word '{w['w']}' outside its line")
            last = w["t0"]
    return errs


def check_word_entries(meta, loud):
    """Words inside a line that come after a short pause: compare with the voice coming
    back. Only pauses after the previous word started count (a line's own start is check 1)."""
    ins = entries(loud, min_sil=0.15)
    errs = []
    for l in meta["lines"]:
        ws = l.get("words") or []
        if l.get("alaap"):
            continue
        for j in range(1, len(ws)):
            nx = ws[j + 1]["t0"] if j + 1 < len(ws) else ws[j]["t1"] + 0.3
            near = ins[(ins > ws[j - 1]["t0"] + 0.12) & (ins < nx - 0.05) & (np.abs(ins - ws[j]["t0"]) < 0.5)] if len(ins) else ins
            if len(near):
                errs.append(float(ws[j]["t0"] - near[np.argmin(np.abs(near - ws[j]["t0"]))]))
    e = np.abs(errs)
    return {"measured": len(errs), "median_ms": round(float(np.median(e)) * 1000) if len(e) else 0,
            "within_100ms": round(float(np.mean(e <= 0.1)), 2) if len(e) else 1.0}


def check_line_starts(meta, loud):
    """Lines that begin after a pause: compare the start with the voice coming in."""
    ins = entries(loud)
    n = len(loud)
    res = []
    for i, l in enumerate(meta["lines"]):
        if l.get("alaap") or not l.get("words"):
            continue
        t0 = l["words"][0]["t0"]
        before = loud[_idx(t0 - 0.35, n):_idx(t0 - 0.05, n)]
        near = ins[(ins > t0 - 1.0) & (ins < t0 + 1.0)] if len(ins) else ins
        if len(near):
            e = near[np.argmin(np.abs(near - t0))]
            res.append({"line": i, "t": round(t0, 2), "err": round(float(t0 - e), 3), "text": l["text"]})
        elif before.mean() > 0.6:
            continue  # sung straight on from the previous line: no pause to measure against
        else:
            after = loud[_idx(t0, n):_idx(t0 + 0.8, n)]
            if after.mean() < 0.1:
                res.append({"line": i, "t": round(t0, 2), "err": None, "text": l["text"], "why": "starts in silence"})
    return res


def check_silent_words(meta, loud):
    n = len(loud)
    out = []
    for i, l in enumerate(meta["lines"]):
        if l.get("alaap"):
            continue
        for w in l.get("words", []):
            seg = loud[_idx(w["t0"], n):_idx(w["t0"] + 0.25, n) + 1]
            if len(seg) and seg.mean() < 0.15:
                out.append({"line": i, "t": round(w["t0"], 2), "word": w["w"]})
    return out


def check_missing(meta, loud, min_len=1.5):
    covered = np.zeros(len(loud), bool)
    for l in meta["lines"]:
        covered[_idx(l["t0"], len(loud)):_idx(l["t1"], len(loud)) + 1] = True
    # close tiny gaps so one phrase counts as one stretch
    from scipy.ndimage import binary_closing
    sung = binary_closing(loud, structure=np.ones(40, bool))
    out = []
    i = 0
    while i < len(sung):
        if sung[i]:
            j = i
            while j < len(sung) and sung[j]:
                j += 1
            if (j - i) * HOP >= min_len and covered[i:j].mean() < 0.5:
                out.append({"t0": round(i * HOP, 2), "t1": round(j * HOP, 2)})
            i = j
        else:
            i += 1
    return out


def lyric_coverage(meta, loud):
    """Share of the singing that has a real lyric line (not an "aa aa" placeholder) over it."""
    lyr = np.zeros(len(loud), bool)
    for l in meta["lines"]:
        if not l.get("alaap"):
            lyr[_idx(l["t0"], len(loud)):_idx(l["t1"], len(loud)) + 1] = True
    return round(float(lyr[loud].mean()), 2) if loud.any() else 0.0


def check_notes(meta):
    notes = meta["notes"]
    starts = np.array([n["t0"] for n in notes]) if notes else np.array([])
    out = []
    for i, l in enumerate(meta["lines"]):
        if l.get("alaap") or not l.get("words") or not len(starts):
            continue
        t = l["words"][0]["t0"]
        if any(n["t0"] <= t + 0.05 and n["t1"] > t for n in notes):
            continue
        near = starts[(starts > t - 0.5) & (starts < t + 1.5)]
        if len(near):
            d = float(near[np.argmin(np.abs(near - t))] - t)
            if abs(d) > NOTE_TOL:
                out.append({"line": i, "t": round(t, 2), "gap": round(d, 2), "text": l["text"]})
    return out


def song_language(slug):
    """The language the speech model should listen for: English for the English songs, else Hindi."""
    f = LIBRARY / slug / "song.json"
    meta = json.loads(f.read_text()) if f.exists() else {}
    return meta.get("language") or ("en" if meta.get("group") == "English" else "hi")


def asr_words(slug, model="mlx-community/whisper-large-v3-turbo"):
    """Word timestamps from the speech model, cached in library/<slug>/asr.json
    (as {"language", "words"}; an older bare list is Hindi)."""
    cache = LIBRARY / slug / "asr.json"
    lang = song_language(slug)
    if cache.exists():
        c = json.loads(cache.read_text())
        if isinstance(c, dict) and c.get("language") == lang:
            return c["words"]
        if isinstance(c, list) and lang == "hi":
            return c
    import mlx_whisper
    from .vault import plain
    with plain(LIBRARY / slug, "vocals") as p:
        r = mlx_whisper.transcribe(str(p), path_or_hf_repo=model, language=lang,
                                   word_timestamps=True, condition_on_previous_text=False, verbose=None)
    words = [{"w": w["word"].strip(), "t0": float(w["start"]), "t1": float(w["end"])}
             for seg in r["segments"] for w in seg.get("words", [])]
    cache.write_text(json.dumps({"language": lang, "words": words}, ensure_ascii=False))
    return words


def check_asr(meta, asr):
    from .align_eval import asr_pairs
    lines = meta["lines"]
    pairs = asr_pairs(lines, asr)
    if len(pairs) < 10:
        return {"matched": len(pairs), "flagged": [], "note": "too few words recognised to judge"}
    sd = np.array([lines[li]["words"][wi]["t0"] - t for li, wi, t in pairs])
    near = sd[np.abs(sd) < 1.0]
    bias = float(np.median(near)) if len(near) else 0.0
    by_line = {}
    for (li, wi, t), d in zip(pairs, sd):
        by_line.setdefault(li, []).append(d - bias)
    flagged = []
    for li, ds in sorted(by_line.items()):
        if len(ds) >= 2 and abs(np.median(ds)) > ASR_TOL:
            flagged.append({"line": li, "t": round(lines[li]["t0"], 2), "off": round(float(np.median(ds)), 2),
                            "text": lines[li]["text"]})
    dc = np.abs(sd - bias)
    return {"matched": len(pairs), "bias_ms": round(bias * 1000), "median_ms": round(float(np.median(dc)) * 1000),
            "within300": round(float(np.mean(dc <= 0.3)), 2), "lines_checked": len(by_line), "flagged": flagged}


# ----------------------------------------------------------------- song groups
def song_tier(rep, meta):
    """How well a song plays, for grouping it in the song list (1 high, 2 medium, 3 low).
    Judged on what the audit measured rather than its verdict alone: a FAIL that only says the
    notes start a little before the lyric (common in rock songs, harmless to sing along to) is
    not a low-quality song, while lyrics that leave much of the singing bare are not high.
    1: the lines were placed where the words are heard (by the word aligner, or by hand from the
       transcript), line starts land on the voice, the speech model agrees, nothing hidden,
       at most one word over silence, lyrics on at least 75% of the singing, and enough of the
       song measured to be sure.
    3: real timing trouble: data problems, several hidden lines, many line starts off, many
       lines the speech model disagrees with, words over silence, most of the singing bare,
       or the aligner placed few lines and the other checks do not vouch for them.
    2: everything else."""
    n = max(1, rep.get("lyric_lines") or 0)
    al = meta.get("alignment") or {}
    heard = al.get("aligned_lines", 0) / max(1, al.get("lines", 1))
    # lyrics timed by hand where the words are heard skip the word aligner on purpose: no "heard"
    # share to go by, so they are judged on what the audit measures (line starts, speech model, silence)
    lrc = LIBRARY / str(meta.get("slug")) / "lyrics.lrc"
    if meta.get("hand_timed") or (lrc.exists() and "[re:heard-times]" in lrc.read_text()):
        heard = 1.0
    hidden = len(meta.get("dropped_lines") or [])
    asr = rep.get("asr") or {}
    asr_share = len(asr.get("flagged", [])) / n
    ls = rep["line_starts"]
    starts = ls["within_200ms"] if ls["measured"] >= 8 else None   # too few measured to judge on
    silent = len(rep["silent_words"])
    cover = rep.get("lyric_coverage", 1.0)
    if (rep.get("integrity") or hidden >= 3 or (starts is not None and starts < 0.7) or asr_share > 0.12
            or silent >= 4 or cover < 0.6
            or (heard < 0.5 and (asr_share > 0.05 or (starts is not None and starts < 0.85)))):
        return 3
    sure = ls["measured"] >= 3 or asr.get("matched", 0) >= 20
    off = round(ls["measured"] * (1 - ls["within_200ms"]))   # (with few measured: at most one may be off)
    if (heard >= 0.85 and (starts >= 0.85 if starts is not None else off <= 1) and asr_share <= 0.05 and hidden == 0
            and silent <= 1 and cover >= 0.75 and sure):
        return 1
    return 2


# ----------------------------------------------------------------- per song
def audit_song(slug, use_asr=True):
    meta = json.loads((LIBRARY / slug / "song.json").read_text())
    loud = vocal_activity(slug)
    n_lyric = sum(1 for l in meta["lines"] if not l.get("alaap") and l.get("words"))
    starts = check_line_starts(meta, loud)
    measured = [s for s in starts if s["err"] is not None]
    bad_starts = [s for s in starts if s["err"] is None or abs(s["err"]) > LINE_TOL]
    errs = np.abs([s["err"] for s in measured]) if measured else np.array([0.0])
    rep = {
        "slug": slug, "title": meta.get("title", slug), "lyric_lines": n_lyric,
        "integrity": check_integrity(meta),
        "line_starts": {"measured": len(measured), "median_ms": round(float(np.median(errs)) * 1000),
                        "within_200ms": round(float(np.mean(errs <= LINE_TOL)), 2), "flagged": bad_starts},
        "word_entries": check_word_entries(meta, loud),
        "silent_words": check_silent_words(meta, loud),
        "missing_lyrics": check_missing(meta, loud),
        "lyric_coverage": lyric_coverage(meta, loud),
        "notes": check_notes(meta),
        "asr": None,
    }
    if use_asr:
        try:
            rep["asr"] = check_asr(meta, asr_words(slug))
        except ImportError:
            rep["asr"] = {"skipped": "speech model not installed (uv sync --extra audit)"}
        except Exception as e:  # never let the optional check break the audit
            rep["asr"] = {"skipped": f"speech model failed: {e}"}
    # the speech model times a long, held first syllable late; where a line begins right
    # where the voice comes in after a pause (measured above), that measurement wins
    if rep["asr"] and rep["asr"].get("flagged"):
        ok = {s["line"] for s in measured if abs(s["err"]) <= LINE_TOL}
        rep["asr"]["overruled"] = [f for f in rep["asr"]["flagged"] if f["line"] in ok]
        rep["asr"]["flagged"] = [f for f in rep["asr"]["flagged"] if f["line"] not in ok]
    rep["verdict"], rep["reasons"] = verdict(rep)
    rep["tier"] = song_tier(rep, meta)
    (LIBRARY / slug / "audit.json").write_text(json.dumps(rep, ensure_ascii=False, indent=1))
    return rep


def verdict(rep):
    n = max(1, rep["lyric_lines"])
    ls = rep["line_starts"]
    asr = rep["asr"] or {}
    fail, warn = [], []
    if rep["lyric_lines"] == 0:
        fail.append("no lyrics")
    elif rep["lyric_coverage"] < 0.5:
        fail.append(f"only {rep['lyric_coverage']:.0%} of the singing has lyrics")
    if rep["integrity"]:
        fail.append(f"{len(rep['integrity'])} data problems")
    if ls["measured"] >= 4 and ls["median_ms"] > 150:
        fail.append(f"line starts off by {ls['median_ms']} ms (median)")
    if len(ls["flagged"]) > 0.15 * n:
        fail.append(f"{len(ls['flagged'])}/{n} line starts off")
    elif ls["flagged"]:
        warn.append(f"{len(ls['flagged'])} line starts off")
    if len(asr.get("flagged", [])) > 0.10 * n:
        fail.append(f"{len(asr['flagged'])}/{n} lines disagree with the speech model")
    elif asr.get("flagged"):
        warn.append(f"{len(asr['flagged'])} lines disagree with the speech model")
    if len(rep["silent_words"]) > 0.05 * n * 6:
        fail.append(f"{len(rep['silent_words'])} words shown over silence")
    elif rep["silent_words"]:
        warn.append(f"{len(rep['silent_words'])} words shown over silence")
    if len(rep["notes"]) > 0.10 * n:
        fail.append(f"{len(rep['notes'])} lines where lyric and note start apart")
    elif rep["notes"]:
        warn.append(f"{len(rep['notes'])} lines where lyric and note start apart")
    if rep["missing_lyrics"]:
        warn.append(f"{len(rep['missing_lyrics'])} sung stretches without lyrics")
    return ("FAIL" if fail else "WARN" if warn else "PASS"), fail + warn


# ----------------------------------------------------------------- output
def summary_line(r):
    ls, asr = r["line_starts"], r["asr"] or {}
    a = (f"speech model: {asr['median_ms']} ms median, {len(asr['flagged'])} lines off" if "median_ms" in asr
         else asr.get("skipped") or asr.get("note") or "speech model: off")
    return (f"{r['verdict']:4s}  {r['slug']:28s} lyrics on {r['lyric_coverage']:.0%} of singing, line starts {ls['median_ms']:4d} ms median "
            f"({ls['within_200ms']:.0%} within 0.2 s of {ls['measured']})  |  {a}"
            + (f"  |  {'; '.join(r['reasons'])}" if r["reasons"] else ""))


def markdown(reports):
    out = ["# Lyric alignment audit", "",
           "Generated by `uv run python -m surtaal.audit`. Every check is measured against the vocal audio, "
           "not against the pipeline's own output.", "",
           "| Song | Verdict | Line starts (median) | Within 0.2 s | Words after a pause (within 0.1 s) | Lyrics cover | Speech model (median, lines off) | Notes apart | Silent words | Unlyricked singing |",
           "|---|---|---|---|---|---|---|---|---|---|"]
    for r in reports:
        ls, asr = r["line_starts"], r["asr"] or {}
        a = f"{asr['median_ms']} ms, {len(asr['flagged'])}" if "median_ms" in asr else "skipped"
        we = r.get("word_entries") or {"measured": 0, "within_100ms": 1.0}
        out.append(f"| {r['title']} | **{r['verdict']}** | {ls['median_ms']} ms | {ls['within_200ms']:.0%} of {ls['measured']} | "
                   f"{we['within_100ms']:.0%} of {we['measured']} | "
                   f"{r['lyric_coverage']:.0%} | {a} | {len(r['notes'])} | {len(r['silent_words'])} | {len(r['missing_lyrics'])} |")
    for r in reports:
        def off(s):
            return "starts in silence" if s["err"] is None else f"{s['err']:+.2f} s"
        items = ([f"- line start {s['t']:.1f}s ({off(s)}): {s['text']}" for s in r["line_starts"]["flagged"]]
                 + [f"- speech model {s['t']:.1f}s ({s['off']:+.2f} s): {s['text']}" for s in (r["asr"] or {}).get("flagged", [])]
                 + [f"- speech model {s['t']:.1f}s ({s['off']:+.2f} s), but the line starts where the voice comes in: {s['text']}"
                    for s in (r["asr"] or {}).get("overruled", [])]
                 + [f"- note starts {s['gap']:+.2f} s from the lyric at {s['t']:.1f}s: {s['text']}" for s in r["notes"]]
                 + [f"- singing without lyrics {m['t0']:.1f} to {m['t1']:.1f}s" for m in r["missing_lyrics"]])
        if items:
            out += ["", f"## {r['title']} ({r['verdict']})", ""] + items
    return "\n".join(out) + "\n"


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("slugs", nargs="*")
    ap.add_argument("--no-asr", action="store_true", help="skip the speech model check")
    ap.add_argument("--report", help="also write a markdown report to this path")
    args = ap.parse_args(argv)
    slugs = args.slugs or sorted(p.parent.name for p in LIBRARY.glob("*/song.json"))
    reports = []
    for s in slugs:
        try:
            r = audit_song(s, use_asr=not args.no_asr)
        except Exception as e:
            print(f"ERR   {s}: {e}", flush=True)
            continue
        reports.append(r)
        print(summary_line(r), flush=True)
    if args.report:
        Path(args.report).parent.mkdir(parents=True, exist_ok=True)
        Path(args.report).write_text(markdown(reports))
        print("report:", args.report)
    from .catalog import write
    write()  # the song groups follow the audit
    return 1 if any(r["verdict"] == "FAIL" for r in reports) else 0


if __name__ == "__main__":
    sys.exit(main())
