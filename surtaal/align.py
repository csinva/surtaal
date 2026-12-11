"""Word-level lyric alignment by CTC forced alignment.

The acoustic model is torchaudio's MMS_FA bundle: a wav2vec2 CTC model trained on
romanized (uroman) text for 1100+ languages, so it scores plain a-z characters and
our romanized Hindi lyrics can be fed to it directly (no Devanagari, no phoneme
dictionary). We run it once over the isolated vocal stem to get a per-20 ms
character posteriorgram, then run a single Viterbi pass over the WHOLE song:

  * the state sequence is every lyric character in order (standard CTC topology
    with blanks), with a wildcard "star" token between lines that soaks up
    alaaps, ad-libs and backing vocals that are not in the lyric sheet;
  * every line is confined to a time band around its (globally offset) LRC stamp,
    so a bad stretch cannot derail the rest of the song, and lines can never
    overlap or reorder because the path is monotonic by construction.

Word starts are then nudged onto the nearest acoustic onset of the stem (a few
tens of ms at most), because CTC spikes are only 20 ms-quantised and tend to sit
slightly inside the phone.
"""

import re

import numpy as np

FRAME_S = 0.02  # wav2vec2 output stride (320 samples at 16 kHz)
SR = 16000
STAR_LP = -0.05  # log-score of the wildcard token per frame
_MODEL = {}


def norm_word(w):
    """Lyric word -> characters the acoustic model knows (a-z and apostrophe)."""
    w = w.lower().replace("’", "'")
    w = re.sub(r"[^a-z']", "", w)
    return w.strip("'")


def _load_model():
    # CPU on purpose: on Apple MPS (torch 2.2) this wav2vec2 model silently returns
    # all-blank posteriors, and CPU is already about 25x faster than real time.
    if "m" not in _MODEL:
        import torchaudio
        bundle = torchaudio.pipelines.MMS_FA
        _MODEL.update(m=bundle.get_model(with_star=False).eval(), labels=bundle.get_labels(star=None))
    return _MODEL["m"], _MODEL["labels"]


def emissions(y, chunk_s=20.0, ctx_s=2.0):
    """Character log-posteriors for 16 kHz mono audio y. Returns (logp [T, C], labels).

    Processed in fixed-size chunks with context on both sides so memory stays flat
    and the frames of neighbouring chunks line up exactly on the 20 ms grid.
    """
    import torch
    model, labels = _load_model()
    stride = 320
    core, ctx = int(chunk_s * SR) // stride * stride, int(ctx_s * SR) // stride * stride
    n_frames = int(np.ceil(len(y) / stride))
    ypad = np.concatenate([np.zeros(ctx, np.float32), y.astype(np.float32),
                           np.zeros(core + ctx + stride, np.float32)])
    out = []
    for s in range(0, n_frames * stride, core):
        seg = ypad[s: s + core + 2 * ctx + 80]  # +80 so the conv stack yields a full frame count
        with torch.inference_mode():
            em, _ = model(torch.from_numpy(seg)[None])
        out.append(em[0].float().numpy()[ctx // stride: ctx // stride + core // stride])
    logp = np.concatenate(out)[:n_frames]
    return logp, labels


def ctc_viterbi(logp, tokens, lo, hi, star_lp=STAR_LP, blank=0):
    """Best monotonic CTC path for `tokens` (ids, -1 = wildcard) through logp [T, C].

    lo/hi give, per token, the first and last frame it may occupy. Returns
    (first_frame, last_frame_exclusive, mean_logp) arrays per token, or None if the
    constraints cannot be met.
    """
    T, C = logp.shape
    L = len(tokens)
    tokens = np.asarray(tokens)
    S = 2 * L + 1
    aug = np.concatenate([logp, np.full((T, 1), star_lp, np.float32)], axis=1)
    ext = np.full(S, blank)
    ext[1::2] = np.where(tokens < 0, C, tokens)
    can_skip = np.zeros(S, bool)
    can_skip[3::2] = tokens[1:] != tokens[:-1]
    s_lo = np.zeros(S, int)
    s_hi = np.full(S, T - 1)
    s_lo[1::2], s_hi[1::2] = lo, hi
    s_lo[2::2] = lo            # blank after token k may start with token k
    s_hi[2:-1:2] = hi[1:]      # ... and last until token k+1 must have started
    NEG = np.float32(-1e30)
    alpha = np.full(S, NEG, np.float32)
    alpha[0] = aug[0, blank]
    alpha[1] = aug[0, ext[1]]
    alpha[(s_lo > 0)] = NEG
    bp = np.zeros((T, S), np.uint8)
    step = np.empty(S, np.float32)
    skip = np.empty(S, np.float32)
    for t in range(1, T):
        step[0] = NEG
        step[1:] = alpha[:-1]
        skip[:2] = NEG
        skip[2:] = alpha[:-2]
        skip[~can_skip] = NEG
        b = np.zeros(S, np.uint8)
        best = alpha.copy()
        m = step > best
        best[m] = step[m]
        b[m] = 1
        m = skip > best
        best[m] = skip[m]
        b[m] = 2
        alpha = best + aug[t, ext]
        alpha[(t < s_lo) | (t > s_hi)] = NEG
        bp[t] = b
    s = S - 1 if alpha[S - 1] >= alpha[S - 2] else S - 2
    if alpha[s] < -1e29:
        return None
    first = np.full(L, -1)
    last = np.full(L, -1)
    score = np.zeros(L)
    for t in range(T - 1, -1, -1):
        if s % 2 == 1:
            k = s // 2
            if last[k] < 0:
                last[k] = t + 1
            first[k] = t
            score[k] += aug[t, ext[s]]
        s -= bp[t, s]
    return first, last, score / np.maximum(1, last - first)


def align_lyrics(logp, labels, lines, pad=1.0):
    """See _align_lyrics. When every line is confined to a short stretch of the song,
    only that stretch (plus `pad` seconds) is searched: frames outside it can only be
    taken by the wildcards, so the result is the same, and a few-second window costs a
    few hundred steps instead of the whole song."""
    T = logp.shape[0]
    if lines:
        a = max(0.0, min(t for _, t, _ in lines) - pad)
        b = max(t for _, _, t in lines) + pad
        f0, f1 = int(a / FRAME_S), min(T, int(np.ceil(b / FRAME_S)) + 1)
        if f1 - f0 < 0.6 * T and f1 > f0 + 2:
            off = f0 * FRAME_S
            r = _align_lyrics(logp[f0:f1], labels, [(x, lo - off, hi - off) for x, lo, hi in lines])
            if r is None:
                return None
            return [None if w is None else [[x[0], None if x[1] is None else x[1] + off,
                                              None if x[2] is None else x[2] + off, x[3]] for x in w] for w in r]
    return _align_lyrics(logp, labels, lines)


def _align_lyrics(logp, labels, lines):
    """One Viterbi pass. lines: list of (text, t_lo, t_hi): the line's characters may
    only occupy [t_lo, t_hi] seconds. Returns one entry per line: None if the line has
    no alignable characters, else a list of [word, t_start, t_end, confidence]
    (confidence = geometric-mean character probability; words without letters get
    None times). Returns None if the bands are infeasible.
    """
    T = logp.shape[0]
    idx = {c: i for i, c in enumerate(labels)}
    tokens, lo, hi, owner = [-1], [0], [T - 1], [None]
    for li, (text, t_lo, t_hi) in enumerate(lines):
        f_lo = int(np.clip(t_lo / FRAME_S, 0, T - 1))
        f_hi = int(np.clip(t_hi / FRAME_S, f_lo, T - 1))
        n0 = len(tokens)
        for wi, w in enumerate(text.split()):
            for ch in norm_word(w):
                if ch in idx:
                    tokens.append(idx[ch]); lo.append(f_lo); hi.append(f_hi); owner.append((li, wi))
        if len(tokens) > n0:
            # wildcard after the line: absorbs anything sung before the next line starts
            tokens.append(-1); lo.append(f_lo); hi.append(T - 1); owner.append(None)
    res = ctc_viterbi(logp, np.array(tokens), np.array(lo), np.array(hi))
    if res is None:
        return None
    first, last, score = res
    out = [[[w, None, None, 0.0] for w in text.split()] for text, _, _ in lines]
    acc = {}
    for k, o in enumerate(owner):
        if o is None:
            continue
        a = acc.setdefault(o, [first[k], last[k], []])
        a[1] = last[k]
        a[2].append(score[k])
    for (li, wi), (f0, f1, sc) in acc.items():
        out[li][wi][1:] = [f0 * FRAME_S, f1 * FRAME_S, float(np.exp(np.mean(sc)))]
    return [w if any(x[1] is not None for x in w) else None for w in out]


def line_conf(words):
    c = [w[3] for w in words if w[1] is not None]
    return float(np.mean(c)) if c else 0.0


def align_song(logp, labels, lines, duration, free=60.0, margin=1.2, anchor_conf=0.3, sung_until=None):
    """Two-pass alignment of (stamp, next_stamp, text) lines.

    Pass 1 lets every line roam +/- `free` seconds around its stamp. Lines the model is
    sure about become anchors, which tell us how far the lyric sheet is off locally
    (LRC files drift, and are sometimes made for a different edit of the song).
    Pass 2 re-aligns everything inside a tight band around the anchor-corrected
    stamps, which keeps unclear lines (chorus, heavy reverb, melisma) from wandering.
    Returns (per-line word lists as in align_lyrics, per-line local offset, anchors mask).
    """
    n = len(lines)
    # lines: (stamp, next stamp, text) or (stamp, next stamp, text, stamp of the next line with words)
    nxt_sung = [ln[3] if len(ln) > 3 else ln[1] for ln in lines]
    lines = [ln[:3] for ln in lines]
    r1 = align_lyrics(logp, labels, [(txt, t - free, nxt + free) for t, nxt, txt in lines])
    if r1 is None:
        return None, np.zeros(n), np.zeros(n, bool)
    d = np.array([(r[0][1] if r[0][1] is not None else np.nan) - lines[i][0] if r else np.nan
                  for i, r in enumerate(r1)])
    conf = np.array([line_conf(r) if r else 0.0 for r in r1])
    cand = [i for i in range(n) if conf[i] >= anchor_conf and np.isfinite(d[i])]
    # an anchor must agree with a neighbouring anchor: a lone outlier is usually a
    # repeated chorus line that latched onto the wrong repetition
    anchors = [i for k, i in enumerate(cand)
               if any(abs(d[i] - d[cand[j]]) < 1.0 for j in (k - 1, k + 1) if 0 <= j < len(cand))]
    is_anchor = np.zeros(n, bool)
    is_anchor[anchors] = True
    if not anchors:
        return r1, np.zeros(n), is_anchor
    spec, local = [], np.zeros(n)
    for i, (t, nxt, txt) in enumerate(lines):
        prev = [a for a in anchors if a <= i]
        post = [a for a in anchors if a >= i]
        ds = [d[prev[-1]] if prev else d[post[0]], d[post[0]] if post else d[prev[-1]]]
        local[i] = d[i] if is_anchor[i] else float(np.mean(ds))
        hi = max(nxt, t + 1.0) + max(ds) + margin
        if sung_until is not None and nxt_sung[i] > nxt + 0.5:
            # the next stamp is a blank one: if the voice carries on through it, so may the line,
            # up to the next line that has words
            m = float(np.mean(ds))
            hi = max(hi, min(sung_until(nxt + m, nxt_sung[i] + m), nxt_sung[i] + max(ds)) + 0.3)
        spec.append((txt, t + min(ds) - margin, hi))
    r2 = align_lyrics(logp, labels, spec)
    if r2 is None:
        return r1, local, is_anchor
    # Pass 3 (rare): a line torn in two, with a few words stranded 5+ s away from the
    # rest. That happens when the singer repeats a line the lyric sheet lists once, and
    # the first words latch onto the extra repetition. Re-band the line around its
    # larger part and align once more.
    torn = False
    for i, r in enumerate(r2):
        ts = [w[1] for w in (r or []) if w[1] is not None]
        gaps = np.diff(ts)
        if len(gaps) == 0 or gaps.max() < 5.0:
            continue
        k = int(np.argmax(gaps)) + 1  # words [0, k) and [k, n) are the two parts
        txt, lo_t, hi_t = spec[i]
        if k <= len(ts) - k:
            spec[i] = (txt, max(lo_t, ts[k] - 2.5), hi_t)
        else:
            spec[i] = (txt, lo_t, min(hi_t, ts[k - 1] + 2.5))
        torn = True
    if torn:
        r3 = align_lyrics(logp, labels, spec)
        if r3 is not None:
            r2 = r3
    return r2, local, is_anchor


# ----------------------------------------------------------------- acoustic onsets
def acoustic_onsets(y, contour, hop_s=0.01):
    """Sung-syllable onset candidates on the vocal stem, independent of the CTC model.

    Two sources: spectral-flux peaks (consonant bursts, vowel attacks, re-articulations)
    and voicing onsets (pitch appears after at least 80 ms without pitch).
    Returns (flux_onsets, voicing_onsets) in seconds.
    """
    import librosa
    hop = int(SR * hop_s)
    env = librosa.onset.onset_strength(y=y, sr=SR, hop_length=hop, n_fft=1024, n_mels=64, fmax=8000)
    pk = librosa.onset.onset_detect(onset_envelope=env, sr=SR, hop_length=hop, backtrack=False,
                                    pre_max=3, post_max=3, pre_avg=10, post_avg=10, delta=0.12, wait=5)
    rms = librosa.feature.rms(y=y, frame_length=1024, hop_length=hop)[0]
    db = 20 * np.log10(rms + 1e-9)
    gate = np.percentile(db, 95) - 38
    flux = np.array([p * hop_s for p in pk if db[min(len(db) - 1, p + 3)] > gate])
    v = np.isfinite(contour)
    voi = []
    for i in np.flatnonzero(v[1:] & ~v[:-1]) + 1:
        if not v[max(0, i - 8):i].any():
            voi.append(i * hop_s)
    return flux, np.array(voi)


def snap(t, onsets, back=0.05, fwd=0.05):
    """Nearest onset to t within [t - back, t + fwd], else t."""
    if len(onsets) == 0:
        return t
    i = np.searchsorted(onsets, t)
    best, bd = t, 1e9
    for j in (i - 1, i):
        if 0 <= j < len(onsets):
            d = onsets[j] - t
            if -back <= d <= fwd and abs(d) < bd:
                best, bd = float(onsets[j]), abs(d)
    return best


def energy_db(y, hop_s=0.01):
    """Short-time level of the stem in dB (20 ms frames) and the level below which we
    call it silence."""
    import librosa
    hop = int(SR * hop_s)
    rms = librosa.feature.rms(y=y, frame_length=2 * hop, hop_length=hop, center=True)[0]
    db = 20 * np.log10(rms + 1e-9)
    return db, float(np.percentile(db, 95) - 32)


def attack_time(t, db, gate, hop_s=0.01, back=0.25, fwd=0.15):
    """If the voice comes in from silence close to t, return the moment it does (the
    rising edge of the level), else None. CTC spikes sit a few tens of ms inside the
    first phone, so for a word sung after a pause the level's rising edge is the more
    exact start."""
    i = int(round(t / hop_s))
    n = len(db)
    if i >= n:
        return None
    if db[i] < gate:  # the spike fell just before the sound: look ahead for the attack
        for j in range(i, min(n, i + int(fwd / hop_s) + 1)):
            if db[j] >= gate:
                return j * hop_s
        return None
    for j in range(i, max(0, i - int(back / hop_s)) - 1, -1):
        if db[j] < gate:
            # require real silence, not a one-frame dip inside a stop consonant
            if j >= 3 and np.all(db[j - 3:j + 1] < gate + 3):
                return (j + 1) * hop_s
            return None
    return None


def entry_with_letter(t, word, logp, labels, db, gate, hop_s=0.01, back=1.2, not_before=0.0, p_min=0.5):
    """A line that opens on a long, soft syllable ("Moh...", "Aankhon...") can have its first
    letters placed well inside the syllable. If the voice came in up to `back` seconds before t,
    kept sounding until t, and the acoustic model heard the word's first letter right where
    the voice came in, that moment is the start of the word. Returns it, else None.
    (A wordless lead-in hum has no such letter, so it is left alone.)"""
    ch = norm_word(word)[:1]
    if not ch or ch not in labels:
        return None
    c = list(labels).index(ch)
    i, n = int(round(t / hop_s)), len(db)
    if i >= n or db[i] < gate:
        return None
    j = i
    lo = max(0, int(max(t - back, not_before) / hop_s))
    while j > lo and db[j - 1] >= gate:
        j -= 1
    if j == lo or i - j < int(0.15 / hop_s):   # no entry in reach, or too close to matter
        return None
    if j < 8 or not np.all(db[j - 8:j] < gate + 3):   # the voice must come in from real silence
        return None
    e = j * hop_s
    f0, f1 = int(max(0, e - 0.04) / FRAME_S), int((e + 0.30) / FRAME_S)
    seg = logp[f0:f1 + 1, c]
    return e if len(seg) and float(seg.max()) >= np.log(p_min) else None
