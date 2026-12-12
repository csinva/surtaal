"""Build the optional English translations of the lyrics into files the game can load.

Each song may have library/<slug>/translation.json with two parts, both keyed by the exact lyric line text:

  "lines": {"<lyric line>": "<English>"}             a free translation of the whole line (fallback)
  "words": {"<lyric line>": ["<en>", "<en>", ...]}   a word-by-word gloss: exactly one entry per sung
                                                       word of that line (song.json "words"), in the
                                                       Hindi order. "" means "covered by the entry
                                                       before" (two Hindi words sharing one English
                                                       phrase). Joined, the entries read as a sentence.

The game shows each "words" entry under its Hindi word and highlights it while that word is sung;
a line without a valid "words" entry falls back to its "lines" translation.

This writes library/<slug>/translation.js next to it (a surtaalData() call, like every other data
file) and reports lyric lines with no translation and word glosses that do not fit their line.

The game shows them only when "Show English translation" is switched on in the song list.

Usage: uv run python -m scripts.build_translations [--strict] [slug ...]
  --strict   exit 1 if any song has a word gloss problem (for checking new glosses)
"""
import json
import re
import sys

from surtaal.pipeline import LIBRARY


def is_english(en, text):
    """A line that is already English needs no translation (its translation repeats it)."""
    norm = lambda s: re.sub(r"[^a-z]", "", s.lower())
    return norm(en) == norm(text)


def line_words(meta):
    """{line text: [sung words]} for every lyric line that has word timing."""
    out = {}
    for l in meta["lines"]:
        if l.get("alaap") or not l.get("text") or not l.get("words"):
            continue
        out.setdefault(l["text"], [w["w"] for w in l["words"]])
    return out


def check_words(words, gloss):
    """Problems with one line's word gloss, or [] if it fits."""
    if not isinstance(gloss, list) or not all(isinstance(g, str) for g in gloss):
        return ["not a list of strings"]
    probs = []
    if len(gloss) != len(words):
        probs.append(f"{len(gloss)} entries for {len(words)} words")
    elif not gloss[0].strip():
        probs.append("first entry is empty")
    return probs


def build(slug):
    d = LIBRARY / slug
    src = d / "translation.json"
    if not src.exists():
        return None
    data = json.loads(src.read_text())
    tr, gl = data.get("lines", {}), data.get("words", {})
    meta = json.loads((d / "song.json").read_text())
    texts = {l["text"] for l in meta["lines"] if not l.get("alaap") and l.get("text")}
    missing = sorted(t for t in texts if not (tr.get(t) or "").strip())
    lines = {k: v.strip() for k, v in tr.items() if k in texts and v.strip()}
    lw = line_words(meta)
    words, bad = {}, []
    for text, g in gl.items():
        if text not in lw:
            bad.append((text, "no such sung line"))
            continue
        probs = check_words(lw[text], g)
        if probs:
            bad.append((text, "; ".join(probs)))
        else:
            words[text] = [x.strip() for x in g]
    # sung lines that need a gloss (not already English) but have none
    unglossed = sorted(t for t in lw if t in lines and not is_english(lines[t], t) and t not in words)
    payload = {"lines": lines}
    if words:
        payload["words"] = words
    (d / "translation.js").write_text(f'surtaalData("{slug}/translation", {json.dumps(payload, ensure_ascii=False)});\n')
    return len(lines), missing, len(words), unglossed, bad


def main():
    args = sys.argv[1:]
    strict = "--strict" in args
    slugs = [a for a in args if not a.startswith("--")] or sorted(p.name for p in LIBRARY.iterdir() if (p / "song.json").exists())
    failed = False
    for slug in slugs:
        r = build(slug)
        if r is None:
            print(f"{slug}: no translation.json")
            continue
        n, missing, nw, unglossed, bad = r
        msg = f"{slug}: {n} lines, {nw} word glosses"
        if missing:
            msg += f", {len(missing)} without a translation: {missing[:3]}"
        if unglossed:
            msg += f", {len(unglossed)} sung non-English lines without a word gloss"
        print(msg)
        for text, why in bad:
            failed = True
            print(f"   BAD GLOSS {text!r}: {why}")
    if strict and failed:
        sys.exit(1)


if __name__ == "__main__":
    main()
