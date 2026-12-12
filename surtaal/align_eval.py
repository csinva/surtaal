"""Objective checks for lyric timing. There is no hand-labelled ground truth, so this
measures how well word starts agree with sung onsets detected on the vocal stem.

  uv run python -m surtaal.align_eval                      # every song in library/
  uv run python -m surtaal.align_eval --before DIR         # compare with old song.json files in DIR/<slug>.json
  uv run python -m surtaal.align_eval kabira --show 4      # print lines with word times next to onsets

Metrics (lyric lines only, alaap lines skipped):
  on80 / on150   share of word starts within 80 / 150 ms of the nearest detected onset
                 (spectral-flux peak or voicing onset)
  med            median distance from a word start to the nearest onset (ms)
  chance80       on80 for the same words jittered by a random +/- 1 s (what a blind
                 guess scores, since onsets are dense)
  ph80 / ph150   recall on phrase starts: for each place the singer comes in after at
                 least 0.4 s of silence inside a lyric line, is there a word start within
                 80 / 150 ms? (a word must start there, so this is the sharpest check)
  line150        share of line starts within 150 ms of such a phrase start

  ASR lines      (--asr DIR) agreement with Whisper large-v3-turbo word timestamps on the
                 stem. Lyric words are matched to ASR words by text only, in sequence,
                 so this is independent of both the aligner and the onset detector.
                 Whisper's own word times are only good to roughly 100 to 300 ms on
                 singing, so read it as a coarse sanity check (median, within 300 ms).

Caveats, stated plainly: onset detection is itself imperfect; the old timing put words
on pitch-tracker note boundaries and the new timing snaps word starts to these same
onsets (within about 60 to 90 ms), so on80/med flatter both. The phrase-start recall is
the least circular number, and `--raw` style numbers (snapping off) are reported by the
development harness for the same reason.
"""

import argparse
import json
from pathlib import Path

import numpy as np

from . import align
from .pipeline import HOP_S, LIBRARY, SR_PITCH


def song_onsets(slug, meta):
    import librosa
    from .vault import plain
    with plain(LIBRARY / slug, "vocals") as p:
        y, _ = librosa.load(str(p), sr=SR_PITCH, mono=True)
    c = np.array([np.nan if v is None else v for v in meta["contour"]["values"]], float)
    contour = np.repeat(c, int(round(meta["contour"]["hop"] / HOP_S)))
    flux, voi = align.acoustic_onsets(y, contour, HOP_S)
    return flux, voi, np.isfinite(contour)


def phrase_starts(voi, act, flux, min_sil=0.4):
    """Where the singer comes in after a silence. Voicing starts 50 to 150 ms after an
    unvoiced consonant (k, t, s, ch...), so if a spectral-flux onset sits just before
    the voicing onset, that is taken as the start of the phrase."""
    out = []
    n = int(min_sil / HOP_S)
    for t in voi:
        i = int(round(t / HOP_S))
        if i >= n and not act[i - n:i].any():
            pre = flux[(flux >= t - 0.15) & (flux <= t)]
            out.append(pre[0] if len(pre) else t)
    return np.array(out)


def _nearest(x, ref):
    if len(ref) == 0 or len(x) == 0:
        return np.full(len(x), np.inf)
    ref = np.sort(ref)
    i = np.clip(np.searchsorted(ref, x), 1, len(ref) - 1) if len(ref) > 1 else np.zeros(len(x), int)
    if len(ref) == 1:
        return np.abs(x - ref[0])
    return np.minimum(np.abs(x - ref[i - 1]), np.abs(x - ref[i]))


def evaluate(lines, flux, voi, act, seed=0):
    lyr = [l for l in lines if not l.get("alaap") and l.get("words")]
    w0 = np.array([w["t0"] for l in lyr for w in l["words"]])
    l0 = np.array([l["t0"] for l in lyr])
    onsets = np.sort(np.concatenate([flux, voi]))
    d = _nearest(w0, onsets)
    rng = np.random.default_rng(seed)
    chance = np.mean([np.mean(_nearest(w0 + rng.uniform(-1, 1, len(w0)), onsets) <= 0.08) for _ in range(20)])
    ph = phrase_starts(voi, act, flux)
    inside = np.array([any(l["t0"] - 0.3 <= t <= l["t1"] for l in lyr) for t in ph], bool) if len(ph) else np.zeros(0, bool)
    dp = _nearest(ph[inside], w0) if inside.any() else np.array([])
    dl = _nearest(l0, ph)
    return {"words": len(w0), "on80": float(np.mean(d <= 0.08)), "on150": float(np.mean(d <= 0.15)),
            "med": float(np.median(d) * 1000), "chance80": float(chance),
            "phrases": int(inside.sum()), "ph80": float(np.mean(dp <= 0.08)) if len(dp) else float("nan"),
            "ph150": float(np.mean(dp <= 0.15)) if len(dp) else float("nan"),
            "ph_med": float(np.median(dp) * 1000) if len(dp) else float("nan"),
            "line150": float(np.mean(dl <= 0.15))}


# ----------------------------------------------------------------- ASR cross-check
def transcribe(slug, out_dir):
    """Whisper word timestamps for the vocal stem (independent of the aligner).
    Needs mlx-whisper, which is not a project dependency:
      uv run --with mlx-whisper python -m surtaal.align_eval --asr DIR --transcribe
    """
    import mlx_whisper
    out = Path(out_dir) / f"{slug}.json"
    if out.exists():
        return
    from .vault import plain
    with plain(LIBRARY / slug, "vocals") as p:
        r = mlx_whisper.transcribe(str(p), path_or_hf_repo="mlx-community/whisper-large-v3-turbo",
                                   language="hi", word_timestamps=True, condition_on_previous_text=False, verbose=None)
    words = [{"w": w["word"].strip(), "t0": float(w["start"]), "t1": float(w["end"])}
             for seg in r["segments"] for w in seg.get("words", [])]
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(words, ensure_ascii=False))


def _key(w):
    """Rough phonetic key so 'chhaaon' and a transliterated 'chaamv' can match."""
    import re
    from .translit import has_devanagari, romanize
    if has_devanagari(w):
        w = romanize(w)
    w = re.sub(r"[^a-z]", "", w.lower())
    for a, b in (("aa", "a"), ("ee", "i"), ("oo", "u"), ("ai", "e"), ("au", "o"), ("w", "v"), ("q", "k"), ("z", "j"), ("f", "ph")):
        w = w.replace(a, b)
    w = re.sub(r"(?<=[bcdgjkpt])h", "", w)
    w = re.sub(r"(.)\1+", r"\1", w)
    return re.sub(r"[nm]$", "", w) or w


def asr_pairs(lines, asr):
    """Match lyric words to ASR words by text only (never by time), as one monotonic
    sequence alignment. Returns [(line_index, word_index, asr_t0)] for confident
    matches that sit in a run of at least 3 consecutive matches."""
    from difflib import SequenceMatcher
    lw = [(li, wi, _key(w["w"])) for li, l in enumerate(lines) if not l.get("alaap") for wi, w in enumerate(l["words"])]
    aw = [(_key(w["w"]), w["t0"]) for w in asr if _key(w["w"])]
    n, m = len(lw), len(aw)
    if not n or not m:
        return []
    sim = np.zeros((n, m), np.float32)
    cache = {}
    for i in range(n):
        for j in range(m):
            k = (lw[i][2], aw[j][0])
            if k not in cache:
                cache[k] = SequenceMatcher(None, k[0], k[1]).ratio()
            sim[i, j] = cache[k]
    sc = np.where(sim >= 0.7, sim, -1.0)
    D = np.zeros((n + 1, m + 1), np.float32)
    for i in range(1, n + 1):
        row, up = D[i], D[i - 1]
        for j in range(1, m + 1):
            row[j] = max(up[j], row[j - 1], up[j - 1] + sc[i - 1, j - 1])
    i, j, pairs = n, m, []
    while i > 0 and j > 0:
        if D[i, j] == D[i - 1, j]:
            i -= 1
        elif D[i, j] == D[i, j - 1]:
            j -= 1
        else:
            pairs.append((i - 1, j - 1))
            i, j = i - 1, j - 1
    pairs.reverse()
    keep = []
    for k, (i, j) in enumerate(pairs):
        run = 1
        a = k
        while a > 0 and pairs[a - 1] == (pairs[a][0] - 1, pairs[a][1] - 1):
            a -= 1; run += 1
        b = k
        while b + 1 < len(pairs) and pairs[b + 1] == (pairs[b][0] + 1, pairs[b][1] + 1):
            b += 1; run += 1
        if run >= 3:
            keep.append((lw[i][0], lw[i][1], aw[j][1]))
    return keep


def asr_agreement(lines, asr):
    lyr_idx = [li for li, l in enumerate(lines) if not l.get("alaap")]
    pairs = asr_pairs(lines, asr)
    if not pairs:
        return None
    sd = np.array([lines[li]["words"][wi]["t0"] - t for li, wi, t in pairs])
    d = np.abs(sd)
    # Whisper word starts run early (it tends to start a word in the silence before
    # it), so also report agreement after removing the median signed offset
    near = sd[d < 1.0]
    bias = float(np.median(near)) if len(near) else 0.0
    dc = np.abs(sd - bias)
    nw = sum(len(lines[li]["words"]) for li in lyr_idx)
    return {"matched": len(d), "of": nw, "a150": float(np.mean(d <= 0.15)), "a300": float(np.mean(d <= 0.3)),
            "a1000": float(np.mean(d <= 1.0)), "med": float(np.median(d) * 1000), "bias": bias * 1000,
            "c150": float(np.mean(dc <= 0.15)), "cmed": float(np.median(dc) * 1000)}


def fmt_asr(r):
    if not r:
        return "no ASR matches"
    return (f"matched {r['matched']}/{r['of']} words by text | within150={r['a150']:.2f} within300={r['a300']:.2f} "
            f"within1s={r['a1000']:.2f} median={r['med']:.0f}ms | offset {r['bias']:+.0f}ms, after removing it: "
            f"within150={r['c150']:.2f} median={r['cmed']:.0f}ms")


def line_start_check(lines, flux, voi, act):
    """Independent check of line starts against voicing (the pitch tracker), which the
    aligner never sees. For a line that starts after silence, singing must become
    voiced within 0 to 200 ms of the line start (an unvoiced consonant may lead the
    voicing). Lines that start while the singer is already voiced (legato) cannot be
    checked this way; for those a spectral-flux onset within 100 ms counts as support.
    Returns (summary dict, list of missed lines)."""
    onsets = np.sort(flux)
    res = {"sil_n": 0, "sil_hit": 0, "leg_n": 0, "leg_hit": 0}
    lags, misses = [], []
    for l in lines:
        if l.get("alaap") or not l.get("words"):
            continue
        t0 = l["t0"]
        i = int(round(t0 / HOP_S))
        before = act[max(0, i - 30):max(0, i - 5)]
        if before.size == 0 or before.mean() < 0.2:
            res["sil_n"] += 1
            nz = np.flatnonzero(act[max(0, i - 5):i + 150])
            lag = (nz[0] - min(5, i)) * HOP_S if len(nz) else 9.9
            lags.append(lag)
            if -0.05 <= lag <= 0.2:
                res["sil_hit"] += 1
            else:
                misses.append((t0, lag, l["text"]))
        else:
            res["leg_n"] += 1
            d = _nearest(np.array([t0]), onsets)[0]
            if d <= 0.1:
                res["leg_hit"] += 1
            else:
                misses.append((t0, None, l["text"]))
    res["lag_med"] = float(np.median(lags) * 1000) if lags else float("nan")
    return res, misses


def fmt_lines(r):
    return (f"after silence: {r['sil_hit']}/{r['sil_n']} voiced within 0-200 ms of line start "
            f"(median lead {r['lag_med']:.0f} ms) | legato starts: {r['leg_hit']}/{r['leg_n']} have an onset within 100 ms")


def fmt(r):
    return (f"words={r['words']:4d} on80={r['on80']:.2f} on150={r['on150']:.2f} med={r['med']:4.0f}ms "
            f"chance80={r['chance80']:.2f} | phrases={r['phrases']:3d} ph80={r['ph80']:.2f} ph150={r['ph150']:.2f} "
            f"ph_med={r['ph_med']:4.0f}ms | line150={r['line150']:.2f}")


def show(lines, flux, voi, n=4, start=0):
    onsets = np.sort(np.concatenate([flux, voi]))
    lyr = [l for l in lines if not l.get("alaap")]
    step = max(1, (len(lyr) - start) // n)
    for l in lyr[start::step][:n]:
        print(f"  [{l['t0']:.2f} - {l['t1']:.2f}] {l['text']}")
        print("    words : " + "  ".join(f"{w['w']}@{w['t0']:.2f}" for w in l["words"]))
        on = onsets[(onsets >= l["t0"] - 0.3) & (onsets <= l["t1"] + 0.1)]
        vs = set(np.round(voi, 2))
        print("    onsets: " + " ".join(f"{t:.2f}{'v' if round(t, 2) in vs else ''}" for t in on))


def check_json(meta, n_lines_before=None):
    """Structural checks on a song.json. Returns a list of problems (empty = fine)."""
    bad = []
    prev_end = -1.0
    for i, l in enumerate(meta["lines"]):
        if any("ऀ" <= ch <= "ॿ" for ch in l["text"] + " ".join(w["w"] for w in l["words"])):
            bad.append(f"line {i}: Devanagari")
        if not l["t1"] > l["t0"]:
            bad.append(f"line {i}: t1 <= t0")
        if l["t0"] < prev_end - 1e-6:
            bad.append(f"line {i}: overlaps previous line ({l['t0']} < {prev_end})")
        prev_end = l["t1"]
        if [w["w"] for w in l["words"]] != l["text"].split():
            bad.append(f"line {i}: words do not match text")
        pt = l["t0"]
        for w in l["words"]:
            if not w["t1"] > w["t0"]:
                bad.append(f"line {i}: word {w['w']} t1 <= t0")
            if w["t0"] < pt - 1e-6:
                bad.append(f"line {i}: word {w['w']} out of order or before line start")
            if w["t1"] > l["t1"] + 1e-6:
                bad.append(f"line {i}: word {w['w']} ends after line")
            pt = w["t0"]
    if n_lines_before is not None and len(meta["lines"]) != n_lines_before:
        bad.append(f"line count {len(meta['lines'])} != before {n_lines_before}")
    return bad


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("slugs", nargs="*")
    ap.add_argument("--before", help="directory with old <slug>.json files to compare against")
    ap.add_argument("--show", type=int, default=0, help="print this many lines per song with onsets")
    ap.add_argument("--misses", action="store_true", help="list the line starts that fail the voicing check")
    ap.add_argument("--asr", help="directory of Whisper word timestamps (<slug>.json) for the ASR cross-check")
    ap.add_argument("--transcribe", action="store_true", help="create missing files in --asr DIR (needs mlx-whisper)")
    a = ap.parse_args()
    slugs = a.slugs or sorted(p.parent.name for p in LIBRARY.glob("*/song.json"))
    for slug in slugs:
        meta = json.loads((LIBRARY / slug / "song.json").read_text())
        flux, voi, act = song_onsets(slug, meta)
        print(f"{slug}")
        old = None
        if a.before and (Path(a.before) / f"{slug}.json").exists():
            old = json.loads((Path(a.before) / f"{slug}.json").read_text())
            print("  before: " + fmt(evaluate(old["lines"], flux, voi, act)))
            n_before = len(old["lines"])
        else:
            n_before = None
        print("  now   : " + fmt(evaluate(meta["lines"], flux, voi, act)))
        if old:
            print("  line starts before: " + fmt_lines(line_start_check(old["lines"], flux, voi, act)[0]))
        ls, misses = line_start_check(meta["lines"], flux, voi, act)
        print("  line starts now   : " + fmt_lines(ls))
        if a.misses:
            for t0, lag, txt in misses:
                print(f"      miss @{t0:7.2f} " + ("no onset nearby (legato)" if lag is None else f"voicing {lag * 1000:+.0f} ms") + f"  {txt}")
        if a.asr:
            if a.transcribe:
                transcribe(slug, a.asr)
            f = Path(a.asr) / f"{slug}.json"
            if f.exists():
                asr = json.loads(f.read_text())
                if n_before is not None:
                    print("  ASR before: " + fmt_asr(asr_agreement(old["lines"], asr)))
                print("  ASR now   : " + fmt_asr(asr_agreement(meta["lines"], asr)))
        bad = check_json(meta)
        print("  json  : " + ("ok" if not bad else f"{len(bad)} problems, e.g. {bad[:3]}")
              + (f" (lines {n_before} -> {len(meta['lines'])})" if n_before is not None else ""))
        if a.show:
            show(meta["lines"], flux, voi, a.show)


if __name__ == "__main__":
    main()
