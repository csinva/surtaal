"""Song processing pipeline.

a local audio file
  -> Demucs source separation (instrumental karaoke stem + isolated vocal stem)
  -> pYIN pitch tracking on the vocal stem -> target melody (contour + notes)
  -> tonic (Sa) estimation
  -> synced lyrics (LRCLIB, user LRC, plain text, or none) aligned to vocal activity
  -> library/<slug>/song.json + the instrumental and vocal tracks, encrypted (see vault.py)
"""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unicodedata
from pathlib import Path

import numpy as np
import requests

from .translit import has_devanagari, romanize

ROOT = Path(__file__).resolve().parent.parent
LIBRARY = ROOT / "library"
UA = {"User-Agent": "surtaal-karaoke/0.1 (https://github.com/csinva/surtaal)"}

HOP_S = 0.01  # pitch frame hop (10 ms)
SR_PITCH = 16000


def log(progress, msg, frac=None):
    if progress:
        progress(msg, frac)
    print(f"[surtaal] {msg}", flush=True)


def slugify(s):
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode()
    s = re.sub(r"[^a-zA-Z0-9]+", "-", s).strip("-").lower()
    return s or f"song-{int(time.time())}"


# ----------------------------------------------------------------- lyrics
def lrclib_search(title, artist=""):
    q = f"{title} {artist}".strip()
    try:
        r = requests.get("https://lrclib.net/api/search", params={"q": q}, headers=UA, timeout=20)
        r.raise_for_status()
        res = r.json()
    except Exception as e:  # network trouble should never kill the pipeline
        print("lrclib error", e)
        return None
    synced = [x for x in res if x.get("syncedLyrics") and title.lower().split("(")[0].strip() in x["trackName"].lower()]
    if not synced:
        return None
    # prefer entries whose artist matches and whose duration is the most common one
    def score(x):
        a = artist.lower()
        s = 0
        if a and any(w in x["artistName"].lower() for w in a.split()):
            s += 2
        if "lofi" in (x["albumName"] + x["trackName"]).lower() or "remix" in x["trackName"].lower():
            s -= 5
        if re.search(r"[\u0600-\u06FF\u0750-\u077F]", x["syncedLyrics"]):
            s -= 10  # Urdu (Arabic) script: we cannot write it in English letters
        elif not has_devanagari(x["syncedLyrics"]):
            s += 1.5  # user wants Roman-script lyrics; native romanised beats transliteration
        n_lines = x["syncedLyrics"].count("\n")
        s += min(n_lines, 60) / 30
        return s
    synced.sort(key=score, reverse=True)
    best = synced[0]
    return {"lrc": best["syncedLyrics"], "duration": best.get("duration"), "id": best["id"],
            "track": best["trackName"], "artist": best["artistName"], "album": best["albumName"]}


TS_RE = re.compile(r"\[(\d+):(\d+(?:\.\d+)?)\]")


# look-alike letters from other alphabets that lyric sites sometimes slip into Roman text
HOMOGLYPHS = str.maketrans("аеорсухіјАВЕКМНОРСТХ", "aeopcyxijABEKMHOPCTX")


def tidy_text(s):
    """Clean a lyric line for the screen: Latin letters only, no music-note symbols,
    one style of ellipsis, a space after punctuation. A line with no letters left is a
    break (empty)."""
    s = s.translate(HOMOGLYPHS)
    s = re.sub(r"[\u266a\u266b\u266c\u2669]+", " ", s)
    s = re.sub(r"\.{2,}", "...", s)
    s = re.sub(r"\.\.\.(?=[A-Za-z(])", "... ", s)
    s = s.replace(")(", ") (")
    s = re.sub(r"([,?!])(?=[A-Za-z(])", r"\1 ", s)
    s = re.sub(r"\s*[;,]\s*$", "", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s if re.search(r"[A-Za-z]", s) else ""


def _collapsed(ln):
    ws = ln.get("words") or []
    return len(ws) >= 2 and (ws[-1]["t1"] - ws[0]["t0"]) < 0.15 * len(ws)


def trim_held_words(lines, voiced, hop, tail=0.8, gap=0.6):
    """A line's last word must not stay lit over an instrumental break: where it runs on
    more than `tail` s past the end of the singing (gaps up to `gap` s allowed), it ends
    where the voice stops. Runs before the "aa aa aa" fillers are made, so singing a
    trimmed word no longer covers gets a filler. `voiced`: per-frame bools.
    Returns the number of words changed."""
    c = [True if v else None for v in voiced]
    n = 0
    for ln in lines:
        ws = ln.get("words") or []
        if ln.get("alaap") or not ws:
            continue
        w = ws[-1]
        i, end = int(w["t0"] / hop), min(len(c), int(w["t1"] / hop))
        last, k = None, i
        while k < end:
            if c[k] is not None:
                last = k
            elif last is not None and (k - last) * hop > gap:
                break
            elif last is None and (k - i) * hop > gap:
                break
            k += 1
        sung_end = (last + 1) * hop if last is not None else w["t0"] + 0.3
        if w["t1"] - sung_end > tail:
            w["t1"] = round(max(w["t0"] + 0.3, sung_end + 0.15), 2)
            ln["t1"] = w["t1"]
            n += 1
        # a first word stranded on its lyric-file stamp, far ahead of the rest of the line
        # over mostly unsung time, belongs with the singing just before the second word
        if len(ws) >= 2 and ws[1]["t0"] - ws[0]["t0"] > 4.0:
            a, b = int(ws[0]["t0"] / hop), int(ws[1]["t0"] / hop)
            if np.mean([x is not None for x in c[a:b]]) < 0.75:
                k, lo, g = b - 1, max(a, b - int(3.0 / hop)), max(1, int(0.15 / hop))
                while k > lo and any(c[j] is not None for j in range(max(lo, k - g), k)):
                    k -= 1
                while k < b - 1 and c[k] is None:  # start on the first sung frame
                    k += 1
                ws[0]["t0"] = round(min(k * hop, ws[1]["t0"] - 0.3), 2)
                ws[0]["t1"] = ws[1]["t0"]
                ln["t0"] = ws[0]["t0"]
                n += 1
    return n


def regroup_collapsed(lines, logp, labels, duration):
    """A line the aligner squeezed into a blink has usually lost its room to a neighbour
    placed a little too early or too late. Re-align the squeezed line together with its
    neighbours, as one ordered group, in the room between the lines either side of the
    group; keep the result only if every line gets real length and no neighbour is heard
    worse than before."""
    from . import align
    out = [dict(l) for l in lines]
    for it in range(3):  # a fix can free room for the next squeezed line
        bad = [k for k, l in enumerate(out) if not l.get("alaap") and _collapsed(l)]
        if not bad:
            break
        changed = False
        for k in bad:
            if not _collapsed(out[k]):
                continue
            a, b = max(0, k - 1), min(len(out) - 1, k + 1)
            while a > 0 and out[a].get("alaap"):
                a -= 1
            while b < len(out) - 1 and out[b].get("alaap"):
                b += 1
            group = [i for i in range(a, b + 1) if not out[i].get("alaap")]
            prev, nxt = out[a - 1] if a else None, out[b + 1] if b + 1 < len(out) else None
            lo = max([w["t1"] for w in prev.get("words") or []] or [prev["t1"]]) if prev else 0.0
            hi = min([w["t0"] for w in nxt.get("words") or []] or [nxt["t0"]]) if nxt else duration
            if hi - lo < 0.5:
                continue
            r = align.align_lyrics(logp, labels, [(out[i]["text"], lo, hi) for i in group])
            if not r or any(x is None for x in r):
                continue
            def old_conf(i):
                q = align.align_lyrics(logp, labels, [(out[i]["text"], out[i]["t0"] - 0.15, out[i]["t1"] + 0.15)])
                return align.line_conf(q[0]) if q and q[0] else 0.0
            new = []
            for i, words in zip(group, r):
                ts = [w[1] for w in words]
                if any(t is None for t in ts):
                    for j, t in enumerate(ts):  # words with no letters: next to their neighbours
                        if t is None:
                            pv = next((x for x in reversed(ts[:j]) if x is not None), None)
                            nx = next((x for x in ts[j + 1:] if x is not None), None)
                            ts[j] = pv + 0.1 if pv is not None else nx - 0.1
                ts = [t + 0.02 for t in ts]  # CTC frames fire slightly early (as in align_lines)
                ends = [w[2] for w in words if w[2] is not None]
                end = max(ends[-1] + 0.05, ts[-1] + 0.15)
                ws = [{"w": words[j][0], "t0": round(ts[j], 2), "t1": round(ts[j + 1] if j + 1 < len(ts) else end, 2)}
                      for j in range(len(ts))]
                new.append((i, ws, align.line_conf(words)))
            ok = all(not _collapsed({"words": ws}) for _, ws, _ in new)
            ok = ok and all(c >= old_conf(i) - 0.1 for i, _, c in new if i != k)
            ok = ok and next(c for i, _, c in new if i == k) >= 0.1
            if os.environ.get("SURTAAL_DEBUG"):
                print("   regroup", out[k]["text"][:30], f"room {lo:.2f}-{hi:.2f}", [(out[i]["text"][:18], round(ws[0]["t0"], 2), round(ws[-1]["t1"], 2),
                      round(c, 2), round(old_conf(i), 2), _collapsed({"words": ws})) for i, ws, c in new], "OK" if ok else "rejected")
            if not ok:
                continue
            for (i, ws, _), nx in zip(new, new[1:] + [(None, [{"t0": hi}], None)]):
                ws[-1]["t1"] = round(max(ws[-1]["t0"] + 0.05, min(ws[-1]["t1"], nx[1][0]["t0"])), 2)
                out[i] = {**out[i], "words": ws, "t0": ws[0]["t0"], "t1": ws[-1]["t1"]}
            # keep neighbours from overlapping the regrouped lines
            if prev and prev["t1"] > out[group[0]]["t0"]:
                prev["t1"] = out[group[0]]["t0"]
            print(f"  regrouped a squeezed line with its neighbours: {out[k]['text'][:40]}", flush=True)
            changed = True
        if not changed:
            break
    return out


REPEAT_CONF = 0.35  # a filler becomes a lyric line only when the acoustic model is this sure


def recover_repeats(lines, logp, labels, duration):
    """Lyric sheets often write a repeated line once. Where the singer repeats it, the
    singing has no lyric and became an "aa aa aa" filler. For each filler, try every line
    of the song (and the last 3+ words of each, for half-line repeats) in the gap between
    the neighbouring lines' sung words; if one is clearly sung there, show it."""
    from . import align
    lyr = [l for l in lines if not l.get("alaap")]
    full = list(dict.fromkeys(l["text"] for l in lyr))
    tails = [t for t in dict.fromkeys(" ".join(x.split()[-k:]) for x in full for k in range(3, len(x.split())))
             if t not in full]
    def wend(l):
        return max([w["t1"] for w in l.get("words") or []] or [l["t1"]])
    def wstart(l):
        return min([w["t0"] for w in l.get("words") or []] or [l["t0"]])
    out = []
    for f in lines:
        if not f.get("alaap") or f["t1"] - f["t0"] < 1.5:
            out.append(f); continue
        pv = [l for l in lyr if l["t0"] < f["t0"]]
        nx = [l for l in lyr if l["t0"] >= f["t1"] - 0.05]
        lo = max(f["t0"] - 2.0, wend(pv[-1]) + 0.05 if pv else 0.0)
        hi = min(f["t1"] + 2.0, wstart(nx[0]) - 0.05 if nx else duration)
        cands = []
        for text in full + tails:
            r = align.align_lyrics(logp, labels, [(text, lo, hi)])
            if not r or not r[0]:
                continue
            ws = [w for w in r[0] if w[1] is not None]
            if ws and ws[-1][2] - ws[0][1] >= 0.6:
                cands.append((align.line_conf(r[0]), len(text.split()), text, r[0]))
        best = max(cands, default=None)
        if best is None or best[0] < REPEAT_CONF:
            out.append(f); continue
        # the fullest text the model is about as sure of
        conf, _, text, r = max((c for c in cands if c[0] >= best[0] - 0.08), key=lambda c: (c[1], c[0]))
        ts = [w[1] for w in r]
        for j, t in enumerate(ts):  # words without letters: between their neighbours
            if t is None:
                pv_t = next((x for x in reversed(ts[:j]) if x is not None), None)
                nx_t = next((x for x in ts[j + 1:] if x is not None), None)
                ts[j] = pv_t + 0.1 if pv_t is not None else (nx_t - 0.1 if nx_t is not None else lo)
        ends = [w[2] for w in r if w[2] is not None]
        t0, t1 = round(ts[0], 2), round(max(ends[-1], ts[-1] + 0.2), 2)
        words = [{"w": w[0], "t0": round(ts[j], 2), "t1": round(ts[j + 1] if j + 1 < len(ts) else t1, 2)}
                 for j, w in enumerate(r)]
        if pv and pv[-1]["t1"] > t0:
            pv[-1]["t1"] = t0
        if t0 - f["t0"] > 1.2:  # wordless singing before or after the repeat stays a filler
            out.append({**f, "t1": t0})
        out.append({"t0": t0, "t1": t1, "text": text, "words": words, "repeat": True})
        if f["t1"] - t1 > 1.2:
            out.append({**f, "t0": t1})
        print(f"  filler at {f['t0']:.1f}s is a repeat (confidence {conf:.2f}): {text[:40]}", flush=True)
    return out


def parse_lrc(text):
    lines = []
    for raw in text.splitlines():
        stamps = TS_RE.findall(raw)
        if not stamps:
            continue
        lyric = TS_RE.sub("", raw).strip()
        for m, s in stamps:
            lines.append((int(m) * 60 + float(s), lyric))
    lines.sort()
    return lines


# ----------------------------------------------------------------- audio
def to_wav(src, dst):
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(src), "-ac", "2", "-ar", "44100", str(dst)],
                   check=True)
    return dst


def separate(wav, work, progress=None):
    """Demucs htdemucs two-stem separation. Returns (vocals.wav, no_vocals.wav)."""
    import torch
    device = "mps" if torch.backends.mps.is_available() else ("cuda" if torch.cuda.is_available() else "cpu")
    log(progress, "Separating the singer from the music (the slow step)...", 0.25)
    cmd = [sys.executable, "-m", "demucs", "--two-stems", "vocals", "-n", "htdemucs", "-d", device,
           "-o", str(work / "sep"), str(wav)]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0 and device != "cpu":
        log(progress, "Still separating, this can take a few minutes...", 0.3)
        cmd[cmd.index(device)] = "cpu"
        r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError("demucs failed: " + r.stderr[-2000:])
    d = work / "sep" / "htdemucs" / wav.stem
    return d / "vocals.wav", d / "no_vocals.wav"


# ----------------------------------------------------------------- karaoke version (optional)
KARAOKE_HOP = 0.05
KARAOKE_MIN_R = 0.35   # onset agreement below this: the karaoke file does not follow the original


def karaoke_evidence(wav, vocals_wav, karaoke_audio, work, out, progress=None):
    """With a karaoke version of the song on the same timeline (a re-recording is fine), learn where
    the lead singer really is: Demucs's "vocals" from the karaoke version holds whatever it mistakes
    for a voice in the backing (guitar solos, synth leads), so the singer is where the original's
    vocals are clearly louder than the karaoke's. Writes out/karaoke.json, which the voice check
    reads (voice.keep_voice); returns False if the two do not line up."""
    import librosa
    from scipy.ndimage import maximum_filter1d, uniform_filter1d
    log(progress, "Separating the karaoke version too...", 0.5)
    kwav = to_wav(karaoke_audio, work / "karaoke.wav")
    kvoc, _ = separate(kwav, work / "k", progress)
    sr, hop = 11025, 256
    fr = sr / hop
    a, _ = librosa.load(str(wav), sr=sr, mono=True)
    b, _ = librosa.load(str(kwav), sr=sr, mono=True)
    oa = librosa.onset.onset_strength(y=a, sr=sr, hop_length=hop)
    ob = librosa.onset.onset_strength(y=b, sr=sr, hop_length=hop)
    z = lambda x: (x - x.mean()) / (np.linalg.norm(x - x.mean()) + 1e-9)
    n = min(oa.size, ob.size)
    best = (0, -1.0)
    for lag in range(-int(3 * fr), int(3 * fr) + 1):   # karaoke time = original time + lag
        i0, j0, m = max(0, -lag), max(0, lag), n - abs(lag)
        r = float(np.dot(z(oa[i0:i0 + m]), z(ob[j0:j0 + m])))
        if r > best[1]:
            best = (lag, r)
    lag_s, r = best[0] / fr, best[1]
    if r < KARAOKE_MIN_R:
        log(progress, f"The karaoke version does not follow the original (agreement {r:.2f}): not used", 0.55)
        return False
    step = int(round(KARAOKE_HOP * sr))
    def level(path, shift=0.0):
        y, _ = librosa.load(str(path), sr=sr, mono=True)
        if shift > 0:
            y = y[int(shift * sr):]
        elif shift < 0:
            y = np.concatenate([np.zeros(int(-shift * sr)), y])
        rms = librosa.feature.rms(y=y, frame_length=2 * step, hop_length=step, center=True)[0]
        return 20 * np.log10(rms + 1e-9)
    vo, vk = level(vocals_wav), level(kvoc, lag_s)
    m = min(vo.size, vk.size)
    w = max(1, int(round(0.3 / KARAOKE_HOP)))   # the recordings need not match note for note
    so = uniform_filter1d(vo[:m], w)
    sk = maximum_filter1d(uniform_filter1d(vk[:m], w), w * 2)
    excess = np.clip(np.round(so - sk), -60, 60).astype(int)
    (out / "karaoke.json").write_text(json.dumps({"hop": KARAOKE_HOP, "lag": round(lag_s, 3), "agreement": round(r, 3),
                                                  "excess_db": excess.tolist()}))
    return True


def encode_mp3(src, dst, mono=False, br="192k"):
    cmd = ["ffmpeg", "-y", "-loglevel", "error", "-i", str(src)]
    if mono:
        cmd += ["-ac", "1"]
    cmd += ["-codec:a", "libmp3lame", "-b:a", br, str(dst)]
    subprocess.run(cmd, check=True)


# ----------------------------------------------------------------- pitch
def track_pitch(vocals_wav):
    import librosa
    y, sr = librosa.load(str(vocals_wav), sr=SR_PITCH, mono=True)
    hop = int(SR_PITCH * HOP_S)
    f0, voiced, vprob = librosa.pyin(y, fmin=65, fmax=1100, sr=sr, frame_length=1024, hop_length=hop,
                                     fill_na=np.nan, center=True)
    rms = librosa.feature.rms(y=y, frame_length=1024, hop_length=hop, center=True)[0]
    n = min(len(f0), len(rms))
    f0, voiced, vprob, rms = f0[:n], voiced[:n], vprob[:n], rms[:n]
    db = 20 * np.log10(rms + 1e-9)
    gate = db > (np.percentile(db, 95) - 32)  # drop demucs bleed / breath noise
    # Hysteresis: confident frames seed the melody, and it grows into neighbouring frames
    # that pYIN still calls voiced and that are loud enough. pYIN's probability collapses
    # during slides (a singer gliding into a phrase), so a flat threshold cut the start of
    # many phrases and made notes begin up to 0.4 s after the singer did.
    from scipy.ndimage import label
    cand = voiced & gate & np.isfinite(f0)
    seed = cand & (vprob > 0.25)
    lab, _ = label(cand)
    keep = np.unique(lab[seed & (lab > 0)])
    ok = np.isin(lab, keep) & (lab > 0)
    midi = np.full(n, np.nan)
    midi[ok] = librosa.hz_to_midi(f0[ok])
    return midi, len(y) / sr


def _fill_short_gaps(mask, max_gap):
    m = mask.copy()
    n = len(m)
    i = 0
    while i < n:
        if not m[i]:
            j = i
            while j < n and not m[j]:
                j += 1
            if 0 < i and j < n and (j - i) <= max_gap:
                m[i:j] = True
            i = j
        else:
            i += 1
    return m


def clean_contour(midi):
    """Median-smooth voiced runs and remove tiny islands / octave blips."""
    from scipy.ndimage import median_filter
    out = midi.copy()
    v = np.isfinite(out)
    # remove isolated octave errors: compare with local median
    filled = out.copy()
    filled[~v] = np.interp(np.flatnonzero(~v), np.flatnonzero(v), out[v]) if v.any() else 0
    med = median_filter(filled, size=15)
    jump = np.abs(filled - med)
    octave_err = v & (np.abs(jump - 12) < 1.2)
    out[octave_err] = med[octave_err]
    smooth = median_filter(np.where(v, out, med), size=5)
    out = np.where(v, smooth, np.nan)
    # drop voiced islands shorter than 60 ms
    i, n = 0, len(out)
    while i < n:
        if np.isfinite(out[i]):
            j = i
            while j < n and np.isfinite(out[j]):
                j += 1
            if j - i < 6:
                out[i:j] = np.nan
            i = j
        else:
            i += 1
    return out


def segment_notes(contour, tuning=0.0):
    """Turn a cleaned contour into discrete notes (Rock Band style tubes)."""
    notes = []
    n = len(contour)
    i = 0
    while i < n:
        if not np.isfinite(contour[i]):
            i += 1
            continue
        j = i
        while j < n and np.isfinite(contour[j]):
            j += 1
        seg = contour[i:j] - tuning
        # split the voiced run where the quantised pitch changes stably
        q = np.round(seg)
        lead = None
        start = 0
        k = 1
        cur = np.median(seg[: min(8, len(seg))])
        while k <= len(seg):
            if k == len(seg):
                end = k
            else:
                # change if next 4 frames sit > 0.7 semitone away from the running median
                look = seg[k:k + 4]
                if len(look) >= 3 and np.all(np.abs(look - cur) > 0.7):
                    end = k
                else:
                    cur = np.median(seg[start:k + 1][-12:])
                    k += 1
                    continue
            if end - start >= 7:  # >= 70 ms
                pitch = float(np.median(seg[start:end]))
                # a slide at the very start of a phrase belongs to the note it lands on,
                # so the note begins when the singer does
                t0 = i if lead is not None else i + start
                notes.append({"t0": round(t0 * HOP_S, 3), "t1": round((i + end) * HOP_S, 3),
                              "p": int(np.round(pitch)), "pf": round(pitch + tuning, 2)})
                lead = None
            elif notes and abs((i + start) * HOP_S - notes[-1]["t1"]) < 0.02:
                notes[-1]["t1"] = round((i + end) * HOP_S, 3)
            elif start == 0 or lead is not None:
                lead = 0  # still in the opening slide of this voiced run
            start = end
            if end < len(seg):
                cur = np.median(seg[end:end + 4])
            k = end + 1
        i = j
    # merge same-pitch neighbours with tiny gaps
    merged = []
    for nt in notes:
        if merged and nt["p"] == merged[-1]["p"] and nt["t0"] - merged[-1]["t1"] < 0.08:
            merged[-1]["t1"] = nt["t1"]
        else:
            merged.append(nt)
    return merged


KK_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
KK_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])
NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]


def estimate_tonic(notes):
    hist = np.zeros(12)
    for nt in notes:
        hist[nt["p"] % 12] += nt["t1"] - nt["t0"]
    if hist.sum() == 0:
        return 0, "major"
    best = (-9, 0, "major")
    for t in range(12):
        for prof, mode in ((KK_MAJOR, "major"), (KK_MINOR, "minor")):
            c = np.corrcoef(hist, np.roll(prof, t))[0, 1]
            if c > best[0]:
                best = (c, t, mode)
    return best[1], best[2]


# ----------------------------------------------------------------- lyrics alignment
def voiced_activity(contour):
    return np.isfinite(contour).astype(float)


def transcript_words(slug):
    """The speech model's words for this song, if it has a transcript in the song's own language
    (written by audit.asr_words; an older bare list is Hindi). None otherwise."""
    f = LIBRARY / slug / "asr.json"
    if not f.exists():
        return None
    try:
        from .audit import song_language
        c = json.loads(f.read_text())
        lang = song_language(slug)
        if isinstance(c, dict):
            return c["words"] if c.get("language") == lang else None
        return c if lang == "hi" else None
    except Exception:
        return None


HAND_TAG = "[re:heard-times]"   # marks a lyrics.lrc whose line times were set by hand from the transcript
SNAP_MIN = 0.6   # a line heard this far (seconds) from where the lyrics put it is re-timed
SNAP_MAX = 5.0   # further than this is more likely a repeated chorus matched to the wrong repeat


def snap_to_transcript(lines, slug):
    """Re-time lyric lines whose words the speech model clearly heard elsewhere: at least 2 words
    matched by text, and their median gap (after the model's overall bias) between SNAP_MIN and
    SNAP_MAX. Matched words move to where they were heard; the words between them are spread
    evenly. A line never crosses its neighbours. Returns how many lines were re-timed."""
    words = transcript_words(slug)
    if not words:
        return 0
    from .align_eval import asr_pairs
    pairs = asr_pairs(lines, words)
    heard = {}
    for li, wi, t in pairs:
        heard.setdefault(li, {})[wi] = t
    alld = np.array([t - lines[li]["words"][wi]["t0"] for li, hw in heard.items() for wi, t in hw.items()])
    near = alld[np.abs(alld) < 1.0] if alld.size else alld
    bias = float(np.median(near)) if near.size else 0.0
    moved = 0
    for li in sorted(heard):
        hw, L = heard[li], lines[li]
        ws = L.get("words") or []
        if len(hw) < 2 or not ws:
            continue
        d = float(np.median([t - ws[wi]["t0"] for wi, t in hw.items()])) - bias
        if not SNAP_MIN < abs(d) <= SNAP_MAX:
            continue
        lo = lines[li - 1]["t0"] + 0.3 if li > 0 else 0.0
        hi = lines[li + 1]["t0"] - 0.2 if li + 1 < len(lines) else 1e9
        # anchors: matched words at their heard time; others in between, evenly
        idx = sorted(hw)
        at = {wi: min(max(hw[wi] - bias, lo), hi) for wi in idx}
        t0s = np.interp(np.arange(len(ws)), idx, [at[i] for i in idx])
        if idx[0] > 0:      # words before the first anchor keep their spacing to it
            t0s[:idx[0]] = at[idx[0]] - (ws[idx[0]]["t0"] - np.array([w["t0"] for w in ws[:idx[0]]]))
        if idx[-1] < len(ws) - 1:
            t0s[idx[-1] + 1:] = at[idx[-1]] + (np.array([w["t0"] for w in ws[idx[-1] + 1:]]) - ws[idx[-1]]["t0"])
        t0s = np.clip(np.maximum.accumulate(t0s), lo, hi)
        for k, w in enumerate(ws):
            dur = max(0.08, w["t1"] - w["t0"])
            nxt = t0s[k + 1] if k + 1 < len(ws) else t0s[k] + dur
            w["t0"] = round(float(t0s[k]), 2)
            w["t1"] = round(float(min(t0s[k] + dur, max(nxt, t0s[k] + 0.08))), 2)
        L["t0"] = ws[0]["t0"]
        L["t1"] = round(max(ws[-1]["t1"], L["t0"] + 0.3), 2)
        moved += 1
    if moved:   # a line moved earlier can now start inside the one before: end that one first
        for a, b in zip(lines, lines[1:]):
            if a["t1"] > b["t0"] - 0.05:
                a["t1"] = round(max(a["t0"] + 0.1, b["t0"] - 0.05), 2)
                for w in a.get("words", []):
                    w["t1"] = round(min(w["t1"], a["t1"]), 2)
                    w["t0"] = round(min(w["t0"], w["t1"] - 0.02), 2)
    return moved


def asr_offset(slug, lyric_lines):
    """The lyrics' offset from the speech model's transcript, when the song has one in its own
    language (audit.asr_words caches it): lyric words matched to heard words by text alone, then
    the median gap between each matched line's first word and when it was heard. None when too
    few lines match to be sure. Catches offsets beyond best_offset's search (a longer intro)."""
    words = transcript_words(slug)
    if not words:
        return None
    try:
        from .align_eval import asr_pairs
        lines = [{"t0": t, "words": [{"w": w} for w in s.split()]} for t, s in lyric_lines if s.strip()]
        pairs = asr_pairs(lines, words)
        d = np.array([t - lines[li]["t0"] for li, wi, t in pairs if wi == 0])
        if d.size < 6:
            return None
        o = float(np.median(d))
        if np.mean(np.abs(d - o) < 1.0) < 0.6:   # the lines must agree on one shift
            return None
        return round(o, 2)
    except Exception:
        return None


def best_offset(line_times, act, search=4.0):
    """Shift lyric timestamps so line starts coincide with vocal onsets."""
    if not line_times:
        return 0.0
    cs = np.concatenate([[0], np.cumsum(act)])

    def frac(a, b):
        ia, ib = int(max(0, a) / HOP_S), int(max(0, b) / HOP_S)
        ia, ib = min(ia, len(act)), min(ib, len(act))
        return (cs[ib] - cs[ia]) / max(1, ib - ia)

    def score(o):
        s = 0.0
        for t in line_times:
            s += frac(t + o, t + o + 0.8) - 0.6 * frac(t + o - 0.5, t + o)
        return s

    offs = np.arange(-search, search + 1e-9, 0.05)
    scores = np.array([score(o) for o in offs])
    base = score(0.0)
    o = float(offs[np.argmax(scores)])
    # only move if clearly better (prevents drifting good LRCs)
    if scores.max() - base < 0.04 * len(line_times):
        return 0.0
    return round(o, 2)


def phrases_from_activity(contour, min_gap=0.55):
    v = np.isfinite(contour)
    v = _fill_short_gaps(v, int(min_gap / HOP_S))
    phr = []
    i, n = 0, len(v)
    while i < n:
        if v[i]:
            j = i
            while j < n and v[j]:
                j += 1
            if (j - i) * HOP_S > 0.4:
                phr.append((i * HOP_S, j * HOP_S))
            i = j
        else:
            i += 1
    return phr


def build_lines(lyric_lines, notes, contour, duration):
    """lyric_lines: list of (t0, text) already offset. Returns phrase dicts."""
    act = np.isfinite(contour)
    lines = []
    clean = [(t, txt) for t, txt in lyric_lines if txt.strip()]
    all_starts = [t for t, _ in lyric_lines] + [duration]
    for idx, (t0, txt) in enumerate(clean):
        nxt = min([s for s in all_starts if s > t0 + 0.05] or [duration])
        # end at last voiced frame before the next line (+ small tail)
        a, b = int(t0 / HOP_S), int(min(nxt, duration) / HOP_S)
        seg = np.flatnonzero(act[a:b])
        if len(seg) > 1:
            # stop at the first long silence (instrumental break) after the line got going
            gaps = np.flatnonzero(np.diff(seg) > int(1.8 / HOP_S))
            for g in gaps:
                if (seg[g] - seg[0]) * HOP_S > 1.0:
                    seg = seg[: g + 1]
                    break
        if len(seg):
            t_end = min(nxt, (a + seg[-1]) * HOP_S + 0.25)
            first = (a + seg[0]) * HOP_S
            # lyric stamp sits in an instrumental gap: start where the singing actually starts
            t_start = max(t0, first - 0.3) if first - t0 > 1.5 else min(t0, first)
        else:
            t_end = min(nxt, t0 + 3.0)
            t_start = t0
        lines.append({"t0": round(t_start, 2), "t1": round(max(t_end, t_start + 0.8), 2), "text": txt.strip()})
    return lines


def normalize_case(text):
    """Title Case Lyric Lines -> Sentence case (keeps the first letter capital)."""
    words = [w for w in text.split() if w[:1].isalpha()]
    if len(words) >= 3 and sum(w[0].isupper() for w in words) / len(words) > 0.6:
        text = text.lower()
        text = text[:1].upper() + text[1:]
    return text


def syllables(word):
    """Rough syllable count of a romanized Hindi word: its vowel groups."""
    return max(1, len(re.findall(r"[aeiou]+", word.lower())))


def add_word_timing(line, notes, by_syllable=False):
    """Heuristic word timing: spread the words over the voiced notes of the line."""
    words = line["text"].split()
    if not words:
        line["words"] = []
        return line
    ns = [n for n in notes if n["t1"] > line["t0"] and n["t0"] < line["t1"]]
    # voiced intervals within the line
    ivs = [(max(n["t0"], line["t0"]), min(n["t1"], line["t1"])) for n in ns]
    total = sum(b - a for a, b in ivs)
    weights = np.array([max(1, len(re.sub(r"[^\w]", "", w))) for w in words], float)
    if by_syllable:  # sung time tracks syllables more closely than letters
        weights = np.array([syllables(w) + 0.15 * min(len(w), 8) for w in words], float)
    cum = np.concatenate([[0], np.cumsum(weights)]) / weights.sum()
    if total <= 0.2:
        span = line["t1"] - line["t0"]
        times = [line["t0"] + c * span for c in cum]
    else:
        def voiced_to_time(x):
            target = x * total
            acc = 0.0
            for a, b in ivs:
                if acc + (b - a) >= target:
                    return a + (target - acc)
                acc += b - a
            return ivs[-1][1]
        times = [voiced_to_time(c) for c in cum]
    line["words"] = [{"w": w, "t0": round(times[i], 2), "t1": round(times[i + 1], 2)} for i, w in enumerate(words)]
    return line


# ----------------------------------------------------------------- word-level alignment
ALIGN = {"line_ok": 0.12, "snap": True, "enabled": True, "regroup": True}  # knobs (also used by align_eval)
ALIGN_DEBUG = {}  # last run's per-word confidences, for surtaal.align_eval


def _voiced_end(act, t_from, t_limit, max_gap=0.15):
    """End of the voiced stretch that is under way at (or starts just after) t_from."""
    i, n = int(round(t_from / HOP_S)), min(len(act), int(t_limit / HOP_S))
    last, gap = None, 0
    while i < n:
        if act[i]:
            last, gap = i, 0
        else:
            gap += 1
            if gap * HOP_S > max_gap:
                break
        i += 1
    return t_from if last is None else (last + 1) * HOP_S


def _refine_start(expected, lo, hi, act, voi, search=1.0):
    """Line start for a line the aligner could not hear clearly: the vocal onset
    after a silence nearest to the expected time, within +/- search seconds."""
    expected = float(np.clip(expected, lo, max(lo, hi)))
    best, bs = None, 1e9
    for t in voi[(voi >= max(lo, expected - search)) & (voi <= min(hi, expected + search))]:
        i = int(t / HOP_S)
        sil = 0
        while i - sil - 1 >= 0 and not act[i - sil - 1] and sil < 100:
            sil += 1
        if sil * HOP_S < 0.2 and abs(t - expected) > 0.4:
            continue  # mid-phrase re-articulation: only trust it close to the stamp
        sc = abs(t - expected) - 0.3 * min(sil * HOP_S, 1.0)
        if sc < bs:
            best, bs = float(t), sc
    return float(np.clip(expected if best is None else best, lo, max(lo, hi)))


def _fix_words(line):
    """Guarantee the invariants the game relies on: words in order, inside the line,
    each with t1 > t0."""
    ws = line.get("words") or []
    if not ws:
        return line
    n = len(ws)
    if line["t1"] - line["t0"] < 0.05 * n + 0.05:
        line["t1"] = line["t0"] + 0.05 * n + 0.05
    prev = line["t0"]
    for k, w in enumerate(ws):
        room = line["t1"] - 0.05 * (n - k)  # leave at least 50 ms for each later word
        w["t0"] = float(min(max(w["t0"], prev), room))
        prev = w["t0"] + 0.05
    for k, w in enumerate(ws):
        nxt = ws[k + 1]["t0"] if k + 1 < n else line["t1"]
        w["t1"] = float(min(max(w["t1"], w["t0"] + 0.05), max(nxt, w["t0"] + 0.02)))
    for w in ws:
        w["t0"], w["t1"] = round(w["t0"], 2), round(w["t1"], 2)
        if w["t1"] <= w["t0"]:
            w["t1"] = round(w["t0"] + 0.02, 2)
    line["t0"], line["t1"] = round(min(line["t0"], ws[0]["t0"]), 2), round(max(line["t1"], ws[-1]["t1"]), 2)
    return line


def align_lines(lyric_lines, y, contour, notes, duration, logp=None, labels=None):
    """Timed lines with word-level timing from CTC forced alignment (see align.py).

    lyric_lines: (stamp, text) pairs, already in Roman script; empty texts mark
    instrumental breaks. Lines the acoustic model cannot hear clearly fall back to the
    stamp-based method, with their start refined to the nearest vocal onset.
    Returns (lines, stats).
    """
    from . import align
    act = np.isfinite(contour)
    if logp is None:
        logp, labels = align.emissions(y)
    flux, voi = align.acoustic_onsets(y, contour, HOP_S)
    onsets = np.sort(np.concatenate([flux, voi]))
    db, gate = align.energy_db(y, HOP_S)
    stamps = [t for t, _ in lyric_lines] + [duration]
    sung_stamps = [t for t, txt in lyric_lines if txt.strip()] + [duration]
    idx = [i for i, (_, txt) in enumerate(lyric_lines) if txt.strip()]
    spec = []
    for i in idx:
        t = lyric_lines[i][0]
        # (stamp, next stamp of any kind, text, stamp of the next line that has words)
        spec.append((t, min([s for s in stamps if s > t + 0.05] or [duration]), lyric_lines[i][1].strip(),
                     min([s for s in sung_stamps if s > t + 0.05] or [duration])))
    # a blank stamp in a lyric sheet marks a break, but some sheets put it in the middle of a
    # held line: where the singing runs on past it, the line may run on with it
    res, local, is_anchor = align.align_song(logp, labels, spec, duration,
                                             sung_until=lambda a, b: _voiced_end(act, a, b, max_gap=0.6))
    if res is None:
        res = [None] * len(spec)
    conf = [align.line_conf(r) if r else 0.0 for r in res]
    ok = [bool(r) and c >= ALIGN["line_ok"] for r, c in zip(res, conf)]

    # 1. word starts for the lines the aligner heard
    starts = {}
    for k, r in enumerate(res):
        if not ok[k]:
            continue
        # CTC frames are 20 ms wide and fire slightly early: centre them
        ts = [None if w[1] is None else w[1] + 0.02 for w in r]
        for j, t in enumerate(ts):  # words without letters: squeeze in after the previous word
            if t is None:
                nx = next((x for x in ts[j + 1:] if x is not None), None)
                pv = ts[j - 1] if j else None
                ts[j] = (pv + nx) / 2 if pv is not None and nx is not None else (pv + 0.1 if pv is not None else nx - 0.1)
        if ALIGN["snap"]:
            # a word sung after a pause starts where the voice comes in; any other
            # word start moves to the nearest acoustic onset if one is within 50 ms
            sn = []
            for j, t in enumerate(ts):
                a = align.attack_time(t, db, gate, HOP_S)
                if a is None and j == 0:
                    prev_end = max([w[2] for q in range(k) if ok[q] for w in res[q] if w[2] is not None] or [0.0])
                    a = align.entry_with_letter(t, r[0][0], logp, labels, db, gate, HOP_S, not_before=prev_end)
                c = a if a is not None else align.snap(t, onsets)
                sn.append(c if (j == 0 or c > sn[j - 1] + 0.04) else max(t, sn[j - 1] + 0.04))
            ts = sn
        starts[k] = ts

    # 2. corrected line stamps: aligned lines start at their first word, the rest at
    #    the locally shifted stamp, refined to a vocal onset and kept between neighbours
    new_t = [None] * len(spec)
    for k in range(len(spec)):
        if ok[k]:
            new_t[k] = starts[k][0]
    for k in range(len(spec)):
        if ok[k]:
            continue
        pv = next((j for j in range(k - 1, -1, -1) if new_t[j] is not None), None)
        nx = next((j for j in range(k + 1, len(spec)) if ok[j]), None)
        if pv is None:
            lo = 0.0
        elif ok[pv]:
            # the previous line's last sung word end (a word with no letters, like a lone
            # quote mark, has no end time: fall back to that line's last word start)
            ends = [w[2] for w in res[pv] if w[2] is not None]
            lo = ends[-1] if ends else starts[pv][-1] + 0.2
        else:
            lo = new_t[pv] + 0.3
        hi = duration if nx is None else new_t[nx] - 0.3
        new_t[k] = _refine_start(spec[k][0] + local[k], lo, hi, act, voi)
    # break markers (empty lines) move with the line before them
    shifted, k, last_off = [], 0, (new_t[0] - spec[0][0]) if spec else 0.0
    for i, (t, txt) in enumerate(lyric_lines):
        if txt.strip():
            last_off = new_t[k] - t
            shifted.append((new_t[k], txt))
            k += 1
        else:
            shifted.append((t + last_off, txt))
    shifted_sorted = sorted(shifted, key=lambda x: x[0])
    lines = build_lines(shifted_sorted, notes, contour, duration)
    order = sorted(range(len(spec)), key=lambda k: new_t[k])  # build_lines keeps this order
    dbg = []
    for pos, k in enumerate(order):
        ln = lines[pos]
        ln["text"] = normalize_case(ln["text"])
        nxt_t = new_t[order[pos + 1]] if pos + 1 < len(order) else duration
        if ok[k]:
            ts, r = starts[k], res[k]
            ln["t0"] = ts[0]
            words = []
            for j, w in enumerate(ln["text"].split()):
                limit = ts[j + 1] if j + 1 < len(ts) else nxt_t
                sung_to = _voiced_end(act, max(ts[j], (r[j][2] or ts[j]) - 0.02), limit)
                if j + 1 < len(ts):
                    # hold the highlight to the next word unless the singer pauses first
                    t1 = limit if limit - sung_to < 0.35 else sung_to + 0.05
                else:
                    t1 = min(limit, max(sung_to, r[j][2] or ts[j]) + 0.05)
                words.append({"w": w, "t0": ts[j], "t1": max(t1, ts[j] + 0.05)})
            ln["words"] = words
            ln["t1"] = min(max(words[-1]["t1"], ln["t0"] + 0.8), max(nxt_t, words[-1]["t1"]))
        else:
            ln["t1"] = max(ln["t0"] + 0.3, min(ln["t1"], nxt_t))
            add_word_timing(ln, notes, by_syllable=True)
            prev = -1.0
            for w in ln["words"]:  # onset snapping is all we can do without the aligner
                s = align.snap(w["t0"], onsets, 0.12, 0.12) if ALIGN["snap"] else w["t0"]
                w["t0"] = s if s > prev + 0.04 else w["t0"]
                prev = w["t0"]
            for a, b in zip(ln["words"], ln["words"][1:]):
                a["t1"] = b["t0"]
        _fix_words(ln)
        dbg.append({"t0": ln["t0"], "ok": ok[k], "conf": conf[k], "anchor": bool(is_anchor[k]),
                    "shift": new_t[k] - spec[k][0],
                    "wconf": [w[3] for w in res[k]] if res[k] else [],
                    "raw": [w[1] for w in res[k]] if res[k] else []})
    # lines may not overlap
    for a, b in zip(lines, lines[1:]):
        if a["t1"] > b["t0"]:
            a["t1"] = b["t0"]
            if a["words"]:
                a["words"][-1]["t1"] = max(min(a["words"][-1]["t1"], a["t1"]), round(a["words"][-1]["t0"] + 0.02, 2))
    shifts = [d["shift"] for d in dbg if d["ok"]]
    stats = {"method": "mms_fa-ctc", "lines": len(spec), "aligned_lines": int(sum(ok)),
             "fallback_lines": int(len(spec) - sum(ok)), "mean_conf": round(float(np.mean(conf)), 3) if conf else 0.0,
             "median_shift": round(float(np.median(shifts)), 2) if shifts else 0.0,
             "max_abs_shift": round(float(np.max(np.abs(shifts))), 2) if shifts else 0.0}
    ALIGN_DEBUG.clear()
    ALIGN_DEBUG.update(lines=dbg, flux=flux, voi=voi)
    return lines, stats


def lines_from_plain_text(text, contour):
    """Untimed lyrics: map each text line onto detected vocal phrases."""
    txt_lines = [l.strip() for l in text.splitlines() if l.strip()]
    phr = phrases_from_activity(contour)
    if not txt_lines or not phr:
        return []
    # merge phrases greedily until counts match
    while len(phr) > len(txt_lines):
        gaps = [phr[i + 1][0] - phr[i][1] for i in range(len(phr) - 1)]
        k = int(np.argmin(gaps))
        phr[k] = (phr[k][0], phr[k + 1][1])
        del phr[k + 1]
    return [(phr[i][0], txt_lines[i]) for i in range(min(len(phr), len(txt_lines)))]


# ----------------------------------------------------------------- main entry
def process(*, slug, title, audio_file, artist="", film="", lrc_text=None, plain_lyrics=None, use_lrclib=True, progress=None, keep_work=False,
            karaoke_file=None):
    out = LIBRARY / slug
    out.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix=f"surtaal-{slug}-"))
    meta = {"slug": slug, "title": title, "artist": artist, "film": film}
    try:
        lyr = None
        if lrc_text:
            lyr = {"lrc": lrc_text, "duration": None, "source": "user"}
        elif use_lrclib and not plain_lyrics:
            log(progress, "Looking up time-synced lyrics...", 0.03)
            lyr = lrclib_search(title, artist)
            if lyr:
                lyr["source"] = f"lrclib:{lyr['id']}"
        log(progress, "Converting the audio...", 0.08)
        wav = to_wav(audio_file, work / "source.wav")

        vocals, inst = separate(wav, work, progress)
        if karaoke_file:
            meta["karaoke"] = karaoke_evidence(wav, vocals, karaoke_file, work, out, progress)
        log(progress, "Preparing the backing track and guide vocals...", 0.62)
        encode_mp3(inst, out / "instrumental.mp3")
        encode_mp3(vocals, out / "vocals.mp3", mono=True, br="128k")
        from .vault import write_track  # audio is kept encrypted at rest
        write_track(out, "instrumental", out / "instrumental.mp3")
        write_track(out, "vocals", out / "vocals.mp3")

        meta = analyse(out, meta, vocals, lyr, plain_lyrics, progress)
        (out / "song.json").write_text(json.dumps(meta, ensure_ascii=False))
        from .catalog import write
        write()
        log(progress, "Ready to sing!", 1.0)
        return meta
    finally:
        if not keep_work:
            shutil.rmtree(work, ignore_errors=True)


def analyse(out, meta, vocals, lyr=None, plain_lyrics=None, progress=None):
    log(progress, "Tracing the melody...", 0.7)
    import librosa
    raw, duration = track_pitch(vocals)
    contour = clean_contour(raw)
    # a recording that opens with someone talking (an advert, a radio announcement): song.json
    # "speech_until" (seconds) says where the singing starts, and nothing before it is melody
    if meta.get("speech_until"):
        contour[:int(meta["speech_until"] / HOP_S)] = np.nan
    v = np.isfinite(contour)
    tuning = float(librosa.pitch_tuning(librosa.midi_to_hz(contour[v]), resolution=0.01)) if v.sum() > 50 else 0.0
    notes = segment_notes(contour, tuning)
    tonic, mode = estimate_tonic(notes)
    log(progress, f"Found the key: Sa is {NOTE_NAMES[tonic]}", 0.85)

    log(progress, "Lining the lyrics up with the singer...", 0.88)
    lyric_lines = []
    if lyr:
        lyric_lines = parse_lrc(lyr["lrc"])
        starts = [t for t, s in lyric_lines if s.strip()]
        hand_timed = HAND_TAG in lyr["lrc"]   # already placed where the words were heard
        off = 0.0 if hand_timed else best_offset(starts, voiced_activity(contour))
        ao = None if hand_timed else asr_offset(out.name, lyric_lines)
        if hand_timed and notes:
            # each line starts on the nearest phrase start (a sung note after a pause), within half a
            # second: never on a note in the middle of the previous line's phrase
            on = np.array([n["t0"] for i, n in enumerate(notes) if i == 0 or n["t0"] - notes[i - 1]["t1"] >= 0.12])
            def nearest(t):
                k = int(np.argmin(np.abs(on - t)))
                return float(on[k]) if abs(on[k] - t) <= 0.5 else t
            lyric_lines = [(nearest(t) if s.strip() else t, s) for t, s in lyric_lines]
        if ao is not None and abs(ao - off) > 1.0:
            # the transcript says the lyrics sit elsewhere (e.g. this recording has a longer intro):
            # trust it, then fine-tune on the melody nearby
            off = round(ao + best_offset([t + ao for t in starts], voiced_activity(contour), search=1.0), 2)
            log(progress, f"Lyrics moved by {off:+.2f} s to match the words heard in the song", 0.89)
        meta["lyrics_offset"] = off
        lyric_lines = [(t + off, s) for t, s in lyric_lines]
        meta["lyrics_source"] = lyr["source"]
    elif plain_lyrics:
        lyric_lines = lines_from_plain_text(plain_lyrics, contour)
        meta["lyrics_source"] = "plain-text-auto-timed"
    # lyrics are always shown (and aligned) in Roman script
    lyric_lines = [(t, tidy_text(romanize(s) if has_devanagari(s) else s)) for t, s in lyric_lines]
    lines = None
    logp = labels = None
    meta.pop("alignment", None)
    # lyrics placed by hand at the times the words were heard (an LRC with a "[re:heard-times]" tag):
    # the word aligner is skipped, since in a song of repeated lines it can move one onto the wrong
    # repeat; the transcript snap below still fine-tunes them
    hand = HAND_TAG in ((lyr or {}).get("lrc") or "")
    meta.pop("hand_timed", None)
    if hand:
        meta["hand_timed"] = True   # (the song list grades these on the audit alone, see audit.song_tier)
        print("  hand-timed lyrics: keeping their line times", flush=True)
    if ALIGN["enabled"] and not hand and any(s.strip() for _, s in lyric_lines):
        try:
            log(progress, "Matching every word to the moment it is sung...", 0.9)
            y16, _ = librosa.load(str(vocals), sr=SR_PITCH, mono=True)
            from . import align
            logp, labels = align.emissions(y16)
            lines, meta["alignment"] = align_lines(lyric_lines, y16, contour, notes, duration, logp, labels)
            if ALIGN["regroup"]:
                try:  # an optional refinement: never lose the word alignment over it
                    lines = regroup_collapsed(lines, logp, labels, duration)
                except Exception as e:
                    print(f"  regrouping squeezed lines failed ({e}); kept the alignment as is", flush=True)
            st = meta["alignment"]
            print(f"  aligned {st['aligned_lines']}/{st['lines']} lines (median shift {st['median_shift']:+.2f} s)", flush=True)
            log(progress, "Lyrics lined up.", 0.95)
        except Exception as e:  # model download failed, out of memory, ...: keep the stamp-based timing
            print(f"  word alignment unavailable ({e}); using line stamps only", flush=True)
            log(progress, "Lining the lyrics up line by line...", 0.9)
            lines = None
    st = meta.get("alignment")
    if lines is not None and st and st["aligned_lines"] < 0.3 * st["lines"] and transcript_words(out.name):
        # the word aligner found little here (it can squeeze whole lines into a blink, which are then
        # dropped): the line stamps, re-timed by the transcript below, are the better guide
        print(f"  the word aligner placed only {st['aligned_lines']}/{st['lines']} lines: using the line stamps and the transcript", flush=True)
        st["method"] = "stamps+transcript"
        lines = None
    if lines is None:
        lines = build_lines(lyric_lines, notes, contour, duration)
    lines.sort(key=lambda l: l["t0"])
    for ln in lines:
        if "words" not in ln:
            add_word_timing(ln, notes)
    n = snap_to_transcript(lines, out.name)
    if n:
        print(f"  {n} lines moved to where the words were heard", flush=True)
    n = trim_held_words(lines, np.isfinite(contour), HOP_S)
    if n:
        print(f"  {n} words no longer held over silence", flush=True)
    # add alaap/humming phrases where notes exist but no lyric covers them
    covered = np.zeros(len(contour), bool)
    for ln in lines:
        covered[int(ln["t0"] / HOP_S):int(ln["t1"] / HOP_S)] = True
    orphan = np.where(covered, np.nan, contour)
    for a, b in phrases_from_activity(orphan, min_gap=0.4):
        if b - a > 1.2:
            lines.append({"t0": round(a, 2), "t1": round(b, 2), "text": "aa aa aa", "alaap": True})
    lines.sort(key=lambda l: l["t0"])
    if logp is not None:
        try:
            lines = recover_repeats(lines, logp, labels, duration)
        except Exception as e:
            print(f"  looking for repeated lines failed ({e}); fillers kept", flush=True)
    # a lyric line with (almost) no singing under it is not in this recording (e.g. a
    # repeat the lyric sheet has but this edit does not): showing it would put words
    # on screen over silence
    act = np.isfinite(contour)
    def sung_share(a, b):
        seg = act[int(a / HOP_S):max(int(a / HOP_S) + 1, int(b / HOP_S))]
        return float(seg.mean()) if len(seg) else 0.0
    lines = [ln for ln in lines if ln.get("alaap") or sung_share(ln["t0"], ln["t1"]) >= 0.12]
    # collapsed lines (the aligner squeezed every word into a blink): re-time them over
    # the singing between their neighbours, or drop them if there is no room
    fixed, dropped = [], []
    for k, ln in enumerate(lines):
        ws = ln.get("words") or []
        if ln.get("alaap") or len(ws) < 2 or (ws[-1]["t1"] - ws[0]["t0"]) >= 0.15 * len(ws):
            fixed.append(ln); continue
        lo = fixed[-1]["t1"] if fixed else 0.0
        nxt = next((x for x in lines[k + 1:] if not x.get("alaap")), None)
        hi = nxt["t0"] if nxt else duration
        i0, i1 = int(lo / HOP_S), int(hi / HOP_S)
        vi = np.flatnonzero(act[i0:i1]) + i0
        if len(vi) and (vi[-1] - vi[0]) * HOP_S >= 0.25 * len(ws):
            ln["t0"], ln["t1"] = round(vi[0] * HOP_S, 2), round((vi[-1] + 1) * HOP_S, 2)
            ln.pop("words", None)
            add_word_timing(ln, notes)
            fixed.append(ln)
            print(f"  re-timed collapsed line at {ln['t0']:.2f}s: {ln['text'][:40]}", flush=True)
        else:
            dropped.append({"t0": ln["t0"], "lo": round(lo, 2), "hi": round(hi, 2), "text": ln["text"]})
            print(f"  dropped collapsed line (no room): {ln['text'][:40]}", flush=True)
    lines = fixed
    # filler "aa aa" lines never overlap a real lyric line
    lyr = [(x["t0"], x["t1"]) for x in lines if not x.get("alaap")]
    lines = [x for x in lines if not x.get("alaap") or not any(a < x["t1"] and x["t0"] < b for a, b in lyr)]
    for ln in lines:
        if has_devanagari(ln["text"]):
            ln["text"] = romanize(ln["text"])  # lyrics are always shown in Roman script
        ln["text"] = normalize_case(ln["text"])
        if "words" not in ln:
            add_word_timing(ln, notes)
        for w in ln.get("words", []):  # and every word, so nothing in Hindi script reaches the screen
            if has_devanagari(w["w"]):
                w["w"] = romanize(w["w"])
        if ln.get("words"):  # a line always spans all of its words
            ln["t0"] = min(ln["t0"], ln["words"][0]["t0"])
            ln["t1"] = max(ln["t1"], ln["words"][-1]["t1"])

    # compact contour: 20 ms resolution, null for unvoiced
    c20 = contour[::2]
    meta.update({
        "duration": round(duration, 2),
        "tonic": tonic, "tonic_name": NOTE_NAMES[tonic], "mode": mode, "tuning": round(tuning, 3),
        "range": [int(np.nanmin(contour)) if v.any() else 48, int(np.nanmax(contour)) if v.any() else 72],
        "notes": notes,
        "contour": {"hop": 0.02, "values": [None if not np.isfinite(x) else round(float(x), 2) for x in c20]},
        "lines": lines,
        "dropped_lines": dropped,
        "processed_at": time.strftime("%Y-%m-%d %H:%M"),
    })
    # keep only melody that is a human voice (instruments can leak into the vocal stem)
    log(progress, "Checking that every tracked note is the singer...", 0.97)
    from .voice import keep_voice
    from .vault import plain
    with plain(out, "instrumental") as ip:
        keep_voice(meta, vocals, ip)
    return mark_instrumental(meta)


def mark_instrumental(meta):
    """Song setting "instrumental": [[t0, t1], ...] (seconds), set by hand where the melody
    tracker heard an instrument or a chorus as singing. Inside those stretches the
    "aa aa aa" fillers and any notes outside a lyric line are removed, so the stretch plays
    as an instrumental break. Kept in song.json, so it survives re-analysis."""
    spans = meta.get("instrumental") or []
    if not spans:
        return meta
    inside = lambda a, b: any(min(b, s1) - max(a, s0) > 0.5 * max(b - a, 1e-6) for s0, s1 in spans)
    lines = [l for l in meta.get("lines", []) if not (l.get("alaap") and inside(l["t0"], l["t1"]))]
    lyric = [(l["t0"], l["t1"]) for l in lines if not l.get("alaap")]
    in_lyric = lambda t: any(a <= t <= b for a, b in lyric)
    meta["notes"] = [n for n in meta.get("notes", [])
                     if not (inside(n["t0"], n["t1"]) and not in_lyric((n["t0"] + n["t1"]) / 2))]
    c = meta.get("contour")
    if c:
        for i in range(len(c["values"])):
            t = i * c["hop"]
            if c["values"][i] is not None and any(s0 <= t <= s1 for s0, s1 in spans) and not in_lyric(t):
                c["values"][i] = None
    meta["lines"] = lines
    return meta


def reanalyse(slug, lrc_text=None, progress=None):
    """Re-run pitch + lyrics from the stored vocal stem (no download / separation)."""
    out = LIBRARY / slug
    meta = json.loads((out / "song.json").read_text())
    for k in ("notes", "contour", "lines"):
        meta.pop(k, None)
    lyr = None
    saved = out / "lyrics.lrc"   # lyrics supplied by hand once are kept and reused
    if lrc_text:
        saved.write_text(lrc_text)
    elif saved.exists():
        lrc_text = saved.read_text()
    if lrc_text:
        lyr = {"lrc": lrc_text, "duration": None, "source": "user"}
    elif meta.get("lyrics_source", "").startswith("lrclib"):
        lyr = lrclib_search(meta["title"], meta.get("artist", ""))
        if lyr:
            lyr["source"] = f"lrclib:{lyr['id']}"
    work = Path(tempfile.mkdtemp())
    try:
        from .vault import plain
        with plain(out, "vocals") as vp:
            vw = to_wav(vp, work / "vocals.wav")
        meta = analyse(out, meta, vw, lyr, None, progress)
        (out / "song.json").write_text(json.dumps(meta, ensure_ascii=False))
        from .catalog import write
        write()
        return meta
    finally:
        shutil.rmtree(work, ignore_errors=True)
