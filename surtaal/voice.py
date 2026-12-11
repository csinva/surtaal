"""Keep only melody that is actually sung.

Source separation is not perfect: a flute, violin or synth line can leak into the vocal stem,
where it looks exactly like a voice to the pitch tracker. That melody then becomes "aa aa aa"
filler lines and stray notes that the player is scored against (Gerua opens with one).

The whole song is checked here. Wordless filler lines and notes outside any line are judged
on the classifier alone. Inside lyric lines the words are already timed to the singer, which
is stronger evidence than the classifier (it can miss a voice under dense music), so a note
there goes only when its piece is not a voice and the note falls between words:

1. A small pretrained audio classifier (AST, trained on AudioSet) listens to that stretch of
   the vocal stem and says whether it hears singing, humming, chanting or speech, or only
   instruments. This is the main check.
2. If the classifier is not installed, a signal check stands in: leaked instruments are much
   quieter than the singer, and their notes are stronger in the instrumental stem than in the
   vocal stem.

Stretches that are not voice are removed from the lines, the notes and the drawn contour.

Run on songs already in the library:  uv run python -m surtaal.voice [slug ...]
"""

import json
import sys
from pathlib import Path

import numpy as np

AST_MODEL = "MIT/ast-finetuned-audioset-10-10-0.4593"
# AudioSet classes that mean "a person is making this sound"
VOICE_LABELS = {
    "Singing", "Male singing", "Female singing", "Child singing", "Choir", "A capella", "Vocal music",
    "Humming", "Yodeling", "Chant", "Mantra", "Rapping", "Speech", "Male speech, man speaking",
    "Female speech, woman speaking", "Child speech, kid speaking", "Lullaby", "Opera",
}
# words in AudioSet class names for specific instruments ("Music" itself says nothing either way)
INSTRUMENT_WORDS = ("instrument", "Flute", "Violin", "Clarinet", "Saxophone", "Whistl", "Sitar", "Guitar",
                    "Piano", "Keyboard", "Harmonica", "Accordion", "Trumpet", "Organ", "Synthesizer",
                    "String", "Bowed", "Harp", "Cello", "Bagpipes", "Shofar", "Brass", "Oboe", "Mandolin")
VOICE_MIN = 0.10      # classifier: the strongest voice class must reach this...
VOICE_TOP3 = 0.18     # ...or its three strongest voice classes together this (heard as part singing, part chant)
PIECE_S = 8.0         # the classifier hears about 10 s: longer stretches are judged piece by piece
KARAOKE_MIN_DB = 3.0  # with a karaoke version: wordless melody must be this much louder in the original's vocals
ORPHAN_MIN_S = 0.8    # notes outside every line, shorter than this in total, are not worth scoring
# Wordless melody (filler lines, stray notes) is held to a stricter standard, because a leaked
# flute or violin is exactly what ends up there. Measured on the library (Dec 2026): real lyric
# singing is almost never more than 8 dB quieter than the song's typical singing (2 of 183 pieces),
# while 55 of 185 wordless pieces were; and the classifier ranked an instrument above every voice
# class in 23 wordless pieces but only 3 lyric ones. The classifier's voice score alone does not
# separate them (median 0.16 on real lyric singing).
WORDLESS_QUIET_DB = 8.0   # quieter than the song's singing by more than this: not the singer
WORDLESS_MIN_S = 1.2      # a filler line with less voice than this left in it is removed
SR = 16000

_model = None


def _classifier():
    """(feature extractor, model, voice class ids), or None when transformers is not installed."""
    global _model
    if _model is None:
        try:
            import torch  # noqa: F401
            from transformers import ASTFeatureExtractor, ASTForAudioClassification
            fe = ASTFeatureExtractor.from_pretrained(AST_MODEL)
            m = ASTForAudioClassification.from_pretrained(AST_MODEL).eval()
            ids = [i for i, name in m.config.id2label.items() if name in VOICE_LABELS]
            inst = [i for i, name in m.config.id2label.items() if any(w in name for w in INSTRUMENT_WORDS)]
            _model = (fe, m, ids, inst)
        except Exception as e:  # missing package or no network for the first download
            print("[surtaal] voice classifier unavailable, using the signal check:", e, flush=True)
            _model = False
    return _model or None


def voice_scores(y):
    """Classifier scores for a clip of the vocal stem (16 kHz mono): (best voice class,
    three best voice classes together, best instrument class)."""
    import torch
    fe, m, ids, inst = _classifier()
    x = fe(y, sampling_rate=SR, return_tensors="pt")
    with torch.no_grad():
        p = torch.sigmoid(m(**x).logits)[0].numpy()
    v = np.sort(p[ids])[::-1]
    return float(v[0]), float(v[:3].sum()), float(p[inst].max())


def hears_voice(y, strict=False):
    """Does the classifier hear a person in this clip of the vocal stem (16 kHz mono)?
    strict (wordless melody): an instrument that scores at least as high as any voice also says no."""
    vmax, vtop3, imax = voice_scores(y)
    if imax >= 0.20 and imax >= 2 * vmax:   # clearly a flute, violin, whistle...
        return False
    if strict and imax >= vmax:
        return False
    return vmax >= VOICE_MIN or vtop3 >= VOICE_TOP3


def loudness_db(y, hop=512):
    """Loudness of the loud part of a clip (75th percentile of frame level, in dB), so the short
    gaps inside a phrase do not make it look quiet."""
    if len(y) < hop:
        return -120.0
    n = len(y) // hop
    fr = y[: n * hop].reshape(n, hop)
    db = 20 * np.log10(np.sqrt((fr ** 2).mean(axis=1)) + 1e-9)
    return float(np.percentile(db, 75))


class SignalCheck:
    """Fallback without the classifier: loudness and vocal-vs-instrumental strength at the melody."""

    def __init__(self, voc, ins, meta):
        import librosa
        self.hop = 512
        n = min(len(voc), len(ins))
        self.Sv = np.abs(librosa.stft(voc[:n], n_fft=2048, hop_length=self.hop))
        self.Si = np.abs(librosa.stft(ins[:n], n_fft=2048, hop_length=self.hop))
        self.freqs = librosa.fft_frequencies(sr=SR, n_fft=2048)
        rms = librosa.feature.rms(y=voc[:n], frame_length=2048, hop_length=self.hop)[0]
        self.db = 20 * np.log10(rms + 1e-9)
        self.notes = meta["notes"]
        ref = [self.stats(L["t0"], L["t1"]) for L in meta["lines"] if not L.get("alaap")]
        ref = [r for r in ref if r]
        self.ref = (float(np.median([r[0] for r in ref])), float(np.median([r[1] for r in ref]))) if ref else None

    def stats(self, t0, t1, notes=None):
        import librosa
        frames, f0s = [], []
        for x in notes if notes is not None else self.notes:
            if x["t1"] <= t0 or x["t0"] >= t1:
                continue
            for t in np.arange(max(x["t0"], t0), min(x["t1"], t1), self.hop / SR):
                fr = int(t * SR / self.hop)
                if fr < self.Sv.shape[1]:
                    frames.append(fr); f0s.append(librosa.midi_to_hz(x["p"]))
        if not frames:
            return None
        hv = hi = 0.0
        for fr, f0 in zip(frames, f0s):
            for h in range(1, 7):
                k = int(np.argmin(np.abs(self.freqs - f0 * h)))
                hv += self.Sv[max(0, k - 1):k + 2, fr].max()
                hi += self.Si[max(0, k - 1):k + 2, fr].max()
        return float(np.percentile(self.db[frames], 75)), 20 * np.log10((hi + 1e-9) / (hv + 1e-9))

    def is_voice(self, t0, t1, notes):
        s = self.stats(t0, t1, notes)
        if not s or not self.ref:
            return True
        loud, leak = s[0] - self.ref[0], s[1] - self.ref[1]
        return loud > -9 and leak < 10


def keep_voice(meta, vocals_path, instrumental_path=None, verbose=True):
    """Drop wordless lines and stray notes that are not a human voice. Returns meta (changed in place)."""
    import librosa
    lines, notes = meta.get("lines", []), meta.get("notes", [])
    if not notes:
        return meta
    voc, _ = librosa.load(str(vocals_path), sr=SR, mono=True)
    clf = _classifier()
    sig = None
    if clf is None and instrumental_path and Path(instrumental_path).exists():
        ins, _ = librosa.load(str(instrumental_path), sr=SR, mono=True)
        sig = SignalCheck(voc, ins, meta)

    # how loud the singer is in this song: the lyric lines, measured the same way as wordless pieces
    clip = lambda a, b: voc[max(0, int((a - 0.15) * SR)):min(len(voc), int((b + 0.15) * SR))]
    sung = [loudness_db(clip(L["t0"], L["t1"])) for L in lines if not L.get("alaap") and L.get("words")]
    sung_db = float(np.median(sung)) if sung else None

    # a karaoke version, if the song was built with one (pipeline.karaoke_evidence): how much louder the
    # original's vocals are than the karaoke's at each moment. Near zero means an instrument, not the singer.
    kx = None
    from .pipeline import LIBRARY
    kf = LIBRARY / str(meta.get("slug")) / "karaoke.json"
    if kf.exists():
        k = json.loads(kf.read_text())
        kx = (np.asarray(k["excess_db"], float), float(k["hop"]))

    def karaoke_says_sung(a, b, ns):
        if kx is None:
            return True
        ex, hop = kx
        spans = [(max(a, n["t0"]), min(b, n["t1"])) for n in ns if n["t1"] > a and n["t0"] < b] or [(a, b)]
        vals = np.concatenate([ex[int(s / hop):max(int(s / hop) + 1, int(e / hop))] for s, e in spans])
        return vals.size == 0 or float(np.mean(vals)) >= KARAOKE_MIN_DB

    def not_voice(t0, t1, ns, strict=False):
        """the parts of t0..t1 that are not a voice, as (start, end) spans.
        strict: wordless melody, which also has to be about as loud as the singing and not more instrument than voice"""
        k = max(1, int(np.ceil((t1 - t0) / PIECE_S)))
        edges = np.linspace(t0, t1, k + 1)
        out = []
        for a, b in zip(edges[:-1], edges[1:]):
            if clf is not None:
                y = clip(a, b)
                ok = hears_voice(y, strict)
                if ok and strict and sung_db is not None and loudness_db(y) < sung_db - WORDLESS_QUIET_DB:
                    ok = False
            else:
                ok = sig.is_voice(a, b, ns) if sig else True
            if ok and strict and not karaoke_says_sung(a, b, ns):
                ok = False
            if not ok:
                out.append((float(a), float(b)))
        return out

    mid = lambda n: (n["t0"] + n["t1"]) / 2
    inside = lambda n, spans: any(a <= mid(n) <= b for a, b in spans)

    # 1. wordless filler lines: removed when no part of them is a voice, trimmed of the parts that are not
    dropped_spans, kept = [], []
    for L in lines:
        if L.get("alaap"):
            ns = [n for n in notes if n["t1"] > L["t0"] and n["t0"] < L["t1"]]
            bad = not_voice(L["t0"], L["t1"], ns, strict=True)
            left = (L["t1"] - L["t0"]) - sum(b - a for a, b in bad)
            if left < WORDLESS_MIN_S:
                dropped_spans.append((L["t0"], L["t1"]))
                if verbose:
                    print(f"  not a voice, removed: wordless line {L['t0']:.1f}-{L['t1']:.1f} s", flush=True)
                continue
            dropped_spans += bad
            if bad and verbose:
                print(f"  wordless line {L['t0']:.1f}-{L['t1']:.1f} s: kept the sung part only", flush=True)
        kept.append(L)
    lines = kept
    covered = lambda n: any(n["t1"] > L["t0"] - 0.4 and n["t0"] < L["t1"] + 0.4 for L in lines)
    lyric = [L for L in lines if not L.get("alaap")]
    in_lyric = lambda n: any(n["t1"] > L["t0"] and n["t0"] < L["t1"] for L in lyric)
    # notes in the parts that are not a voice go (never a lyric line's own notes)
    drop = {id(n) for n in notes if not in_lyric(n) and inside(n, dropped_spans)}

    # 2. the other notes outside every remaining line, grouped into stretches
    orphans = [n for n in notes if not covered(n) and id(n) not in drop]
    groups = []
    for n in sorted(orphans, key=lambda n: n["t0"]):
        if groups and n["t0"] - groups[-1][-1]["t1"] < 1.0:
            groups[-1].append(n)
        else:
            groups.append([n])
    for g in groups:
        t0, t1 = g[0]["t0"], max(n["t1"] for n in g)
        total = sum(n["t1"] - n["t0"] for n in g)
        if total < ORPHAN_MIN_S:
            bad = [(t0, t1)]
        else:
            bad = not_voice(t0, t1, g, strict=True)
        dropped_spans += bad
        drop.update(id(n) for n in g if inside(n, bad))
    if verbose and groups:
        print(f"  stray notes outside any line: {sum(id(n) in drop for n in orphans)} of {len(orphans)} were not a voice", flush=True)
    notes = [n for n in notes if id(n) not in drop]

    # 3. lyric lines: classified too, in pieces of up to 5 s; only notes between words can go
    if clf is not None:
        between = []
        for L in lines:
            if L.get("alaap") or not L.get("words"):
                continue
            k = max(1, int(np.ceil((L["t1"] - L["t0"]) / 5.0)))
            edges = np.linspace(L["t0"], L["t1"], k + 1)
            loose = [n for n in notes if L["t0"] <= mid(n) < L["t1"]
                     and not any(n["t1"] > w["t0"] - 0.15 and n["t0"] < w["t1"] + 0.15 for w in L["words"])]
            for a, b in zip(edges[:-1], edges[1:]):
                ns = [n for n in loose if a <= mid(n) < b]
                if ns and not_voice(a, b, ns):
                    between += ns
        if between:
            gone = {id(n) for n in between}
            notes = [n for n in notes if id(n) not in gone]
            dropped_spans += [(n["t0"], n["t1"]) for n in between]
            if verbose:
                print(f"  inside lyric lines: {len(between)} notes between words were not a voice", flush=True)

    # 4. the drawn melody follows: blank the contour where nothing is left to sing
    c = meta.get("contour")
    if c and dropped_spans:
        hop, vals = c["hop"], c["values"]
        for a, b in dropped_spans:
            for k in range(max(0, int((a - 0.1) / hop)), min(len(vals), int((b + 0.1) / hop) + 1)):
                t = k * hop
                if not any(n["t0"] - 0.1 <= t <= n["t1"] + 0.1 for n in notes):
                    vals[k] = None

    meta["lines"], meta["notes"] = lines, notes
    if notes:
        meta["range"] = [int(min(n["p"] for n in notes)), int(max(n["p"] for n in notes)) + 1]
    meta["voice_checked"] = "classifier" if clf is not None else ("signal" if sig else "none")
    return meta


def main():
    from .pipeline import LIBRARY
    slugs = sys.argv[1:] or sorted(p.name for p in LIBRARY.iterdir() if (p / "song.json").exists())
    for slug in slugs:
        d = LIBRARY / slug
        meta = json.loads((d / "song.json").read_text())
        n0, l0 = len(meta.get("notes", [])), len(meta.get("lines", []))
        print(f"{slug}:", flush=True)
        from .vault import plain
        with plain(d, "vocals") as vp, plain(d, "instrumental") as ip:
            keep_voice(meta, vp, ip)
        (d / "song.json").write_text(json.dumps(meta, ensure_ascii=False))
        print(f"  {n0 - len(meta['notes'])} notes and {l0 - len(meta['lines'])} lines removed", flush=True)
    from .catalog import write
    write()


if __name__ == "__main__":
    main()
