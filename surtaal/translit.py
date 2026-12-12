"""Small Devanagari -> Roman transliterator tuned for Bollywood lyric readability.

Not scholarly (no diacritics); it aims for the spelling people use in
lyric sheets: "mujhko itna bataaye koi" style. Includes a simple
schwa-deletion heuristic (word-final and V C a C V medial).
"""

import re
import unicodedata

VOWELS = {
    "अ": "a", "आ": "aa", "इ": "i", "ई": "ee", "उ": "u", "ऊ": "oo", "ऋ": "ri",
    "ए": "e", "ऐ": "ai", "ओ": "o", "औ": "au", "ऑ": "o", "ऍ": "e",
}
MATRAS = {
    "ा": "aa", "ि": "i", "ी": "ee", "ु": "u", "ू": "oo", "ृ": "ri",
    "े": "e", "ै": "ai", "ो": "o", "ौ": "au", "ॉ": "o", "ॅ": "e",
}
CONSONANTS = {
    "क": "k", "ख": "kh", "ग": "g", "घ": "gh", "ङ": "n",
    "च": "ch", "छ": "chh", "ज": "j", "झ": "jh", "ञ": "n",
    "ट": "t", "ठ": "th", "ड": "d", "ढ": "dh", "ण": "n",
    "त": "t", "थ": "th", "द": "d", "ध": "dh", "न": "n",
    "प": "p", "फ": "ph", "ब": "b", "भ": "bh", "म": "m",
    "य": "y", "र": "r", "ल": "l", "व": "v", "श": "sh", "ष": "sh",
    "स": "s", "ह": "h", "ळ": "l",
    "क़": "q", "ख़": "kh", "ग़": "gh", "ज़": "z", "ड़": "d", "ढ़": "rh", "फ़": "f", "य़": "y",
}
NUKTA_FORMS = {"क": "q", "ख": "kh", "ग": "gh", "ज": "z", "ड": "d", "ढ": "rh", "फ": "f"}
VIRAMA = "्"
NUKTA = "़"
ANUSVARA = "ं"
CHANDRABINDU = "ँ"
VISARGA = "ः"
DIGITS = {chr(0x966 + i): str(i) for i in range(10)}


def _word_units(word):
    """Split a Devanagari word into units: (kind, roman, vowel) tuples.

    kind is 'C' for consonant clusters (vowel is the matra roman, 'a' for
    inherent schwa, '' for virama), 'V' for independent vowels, 'X' other.
    """
    units = []
    i = 0
    n = len(word)
    while i < n:
        ch = word[i]
        if ch in CONSONANTS:
            rom = CONSONANTS[ch]
            i += 1
            if i < n and word[i] == NUKTA:
                rom = NUKTA_FORMS.get(ch, rom)
                i += 1
            vowel = "a"
            if i < n and word[i] in MATRAS:
                vowel = MATRAS[word[i]]
                i += 1
            elif i < n and word[i] == VIRAMA:
                vowel = ""
                i += 1
            nasal = ""
            while i < n and word[i] in (ANUSVARA, CHANDRABINDU, VISARGA):
                nasal += "n" if word[i] != VISARGA else "h"
                i += 1
            units.append(["C", rom, vowel, nasal])
        elif ch in VOWELS:
            i += 1
            nasal = ""
            while i < n and word[i] in (ANUSVARA, CHANDRABINDU, VISARGA):
                nasal += "n" if word[i] != VISARGA else "h"
                i += 1
            units.append(["V", "", VOWELS[ch], nasal])
        elif ch in (ANUSVARA, CHANDRABINDU):
            units.append(["X", "", "n", ""])
            i += 1
        elif ch in DIGITS:
            units.append(["X", "", DIGITS[ch], ""])
            i += 1
        else:
            units.append(["X", "", ch, ""])
            i += 1
    return units


def _delete_schwas(units):
    cons_idx = [k for k, u in enumerate(units) if u[0] in "CV"]
    if not cons_idx:
        return units
    # word-final schwa deletion (keep for single-akshara words like "na")
    last = cons_idx[-1]
    if units[last][0] == "C" and units[last][2] == "a" and not units[last][3] and len(cons_idx) > 1:
        units[last][2] = ""
    # medial: V C(a) C V  ->  delete the schwa, scanning right to left
    for pos in range(len(cons_idx) - 2, 0, -1):
        k = cons_idx[pos]
        u = units[k]
        if u[0] != "C" or u[2] != "a" or u[3]:
            continue
        prev = units[cons_idx[pos - 1]]
        nxt = units[cons_idx[pos + 1]]
        prev_has_vowel = prev[2] != ""
        next_has_vowel = nxt[0] == "C" and nxt[2] != ""
        if prev_has_vowel and next_has_vowel and pos + 1 != len(cons_idx) - 1 or (
            prev_has_vowel and next_has_vowel and nxt[2] != "a"
        ):
            u[2] = ""
    return units


EXCEPTIONS = {"केसरिया": "kesariya", "है": "hai", "हैं": "hain", "मैं": "main", "में": "mein"}


def _romanize_word(word):
    if not re.search(r"[ऀ-ॿ]", word):
        return word
    units = _delete_schwas(_word_units(word))
    out = ""
    for kind, cons, vowel, nasal in units:
        out += cons + vowel + nasal
    # readability tweaks common in Bollywood romanisation
    out = re.sub(r"aa$", "a", out)
    out = re.sub(r"ee$", "i", out)
    out = re.sub(r"oon$", "un", out)
    out = re.sub(r"oo(n?)$", r"u\1", out)
    return EXCEPTIONS.get(word, out)


def gurmukhi_to_devanagari(text):
    """Punjabi (Gurmukhi) letters sit at the same Unicode offsets as their Devanagari
    counterparts, 0x100 higher, so most map directly; a few marks need care."""
    out = []
    for i, c in enumerate(text):
        o = ord(c)
        if c == "\u0A70":            # tippi: nasal, like anusvara
            out.append("\u0902")
        elif c == "\u0A71":          # addak: doubles the next consonant
            nxt = text[i + 1] if i + 1 < len(text) else ""
            if "\u0A15" <= nxt <= "\u0A39":
                out.append(chr(ord(nxt) - 0x100) + "\u094D")
        elif c == "\u0A72":          # iri: vowel carrier for i/e sounds
            out.append("\u0907")
        elif c == "\u0A73":          # ura: vowel carrier for u/o sounds
            out.append("\u0909")
        elif c == "\u0A74":
            out.append("")
        elif 0x0A00 <= o <= 0x0A6F:
            out.append(chr(o - 0x100))
        else:
            out.append(c)
    s = "".join(out)
    # a carrier followed by a vowel sign is just that vowel
    for carrier, pairs in (("\u0907", {"\u093F": "\u0907", "\u0940": "\u0908", "\u0947": "\u090F", "\u0948": "\u0910"}),
                           ("\u0909", {"\u0941": "\u0909", "\u0942": "\u090A", "\u094B": "\u0913", "\u094C": "\u0914"})):
        for m, v in pairs.items():
            s = s.replace(carrier + m, v)
    return s


# Japanese kana (a Hindi film song may sing a Japanese word, e.g. "sayonara"): Hepburn romaji
_KANA = dict(zip(
    "あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん"
    "がぎぐげござじずぜぞだぢづでどばびぶべぼぱぴぷぺぽぁぃぅぇぉ",
    "a i u e o ka ki ku ke ko sa shi su se so ta chi tsu te to na ni nu ne no ha hi fu he ho "
    "ma mi mu me mo ya yu yo ra ri ru re ro wa o n ga gi gu ge go za ji zu ze zo da ji zu de do "
    "ba bi bu be bo pa pi pu pe po a i u e o".split()))
_YOON = {"ゃ": "ya", "ゅ": "yu", "ょ": "yo"}


def kana_to_roman(text):
    # each run of kana on its own, with long vowels written the everyday way (sayounara -> sayonara)
    return re.sub(r"[\u3040-\u30FF]+", lambda m: re.sub(r"o[ou]|uu", lambda v: v.group(0)[0], _kana_run(m.group(0))), text)


def _kana_run(text):
    # katakana is hiragana shifted by 0x60
    text = "".join(chr(ord(c) - 0x60) if "\u30A1" <= c <= "\u30F6" else c for c in text)
    out, i = [], 0
    while i < len(text):
        c, nxt = text[i], text[i + 1] if i + 1 < len(text) else ""
        if c in _KANA and nxt in _YOON:   # kya, sho, chu ...
            base = _KANA[c]
            out.append((base[:-1] if base in ("shi", "chi", "ji") else base[:-1] + "y") + _YOON[nxt][1:] if base in ("shi", "chi", "ji") else base[:-1] + _YOON[nxt])
            i += 2
            continue
        if c == "っ" and nxt in _KANA:   # small tsu doubles the next consonant
            out.append(_KANA[nxt][0])
        elif c == "ー" and out:          # long vowel mark repeats the vowel
            out.append(out[-1][-1])
        elif c in _KANA:
            out.append(_KANA[c])
        elif c == "\u3001":
            out.append(",")
        elif c == "\u3002":
            out.append(".")
        else:
            out.append(c)
        i += 1
    return "".join(out)


def romanize(text):
    if re.search(r"[\u3040-\u30FF]", text or ""):
        text = kana_to_roman(text)
    if re.search(r"[\u0A00-\u0A7F]", text or ""):
        text = gurmukhi_to_devanagari(text)
    # precomposed nukta letters (U+0958 to U+095F, e.g. the single character for "z") are
    # split into consonant + nukta, which is the form the tables below understand
    text = unicodedata.normalize("NFD", text)
    parts = re.split(r"(\s+|[,.!?;:\"'()\-…।॥]+)", text)
    res = []
    for p in parts:
        if not p:
            continue
        if p in ("।", "॥"):
            res.append(".")
        else:
            res.append(_romanize_word(p))
    s = "".join(res)
    # last resort: a vowel sign with no consonant before it (e.g. after a hyphen) becomes
    # its vowel, and any other leftover Hindi character is dropped, never shown
    s = "".join(MATRAS.get(c, VOWELS.get(c, c)) for c in s)
    s = re.sub(r"[\u0900-\u097F]", "", s)
    return s[:1].upper() + s[1:] if s else s


def has_devanagari(text):
    """True for any script we transliterate (Devanagari, Gurmukhi, or Japanese kana)."""
    return bool(re.search(r"[\u0900-\u097F\u0A00-\u0A7F\u3040-\u30FF]", text or ""))


if __name__ == "__main__":
    for t in ["मुझको इतना बताए कोई", "कैसे तुझसे दिल ना लगाए कोई",
              "केसरिया तेरा इश्क़ है पिया", "रंग जाऊँ जो मैं हाथ लगाऊँ",
              "तुम ही हो", "चन्ना मेरेया", "अपना बना ले पिया"]:
        print(t, "->", romanize(t))
