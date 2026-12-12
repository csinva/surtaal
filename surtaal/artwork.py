"""Album artwork for library songs, from the iTunes Search API (no key needed).

    uv run python -m surtaal.artwork            # every song without album.jpg
    uv run python -m surtaal.artwork kabira     # one song (refetch)

Saves library/<slug>/album.jpg (600 x 600). The match must agree on the song title,
and on the film/album or the singer, so a wrong cover is unlikely; songs without a
confident match keep the generated cover.
"""

import json
import re
import sys
import time
from difflib import SequenceMatcher

import requests

from .pipeline import LIBRARY

API = "https://itunes.apple.com/search"
UA = {"User-Agent": "surtaal-karaoke/0.1 (https://github.com/csinva/surtaal)"}


def _norm(s):
    s = re.sub(r"\(.*?\)|\[.*?\]", " ", (s or "").lower())
    s = re.sub(r"from\s+\"?[^\"]*\"?", " ", s)
    s = re.sub(r"[^a-z0-9]+", " ", s).strip()
    # romanized Hindi is spelled many ways: "jaa"/"ja", "dil"/"deel", "wo"/"vo"
    for x, y in (("aa", "a"), ("ee", "i"), ("oo", "u"), ("w", "v"), ("z", "j")):
        s = s.replace(x, y)
    return s


def _sim(a, b):
    a, b = _norm(a), _norm(b)
    if not a or not b:
        return 0.0
    if a in b or b in a:
        return 1.0
    return SequenceMatcher(None, a, b).ratio()


def find_art(title, artist="", film=""):
    """URL of a 600 px cover for the best confident match, or None."""
    base = re.sub(r"\s*\((female|male)\)\s*", " ", title, flags=re.I).strip()
    best, best_score = None, 0.0
    for term in (f"{base} {film}", f"{base} {artist.split(',')[0]}", base):
        try:
            r = requests.get(API, params={"term": term.strip(), "entity": "song", "limit": 15, "country": "IN"},
                             headers=UA, timeout=20)
            results = r.json().get("results", []) if r.ok else []
        except (requests.RequestException, ValueError):
            results = []
        for x in results:
            t = _sim(base, x.get("trackName", ""))
            if t < 0.8:
                continue
            coll = x.get("collectionName", "")
            if re.search(r"\b(remix|mix|rave|lofi|lo-fi|cover|best of|hits|collection|jukebox|unplugged|tribute|musical|live|stage|reprise|karaoke)\b", coll, re.I):
                continue  # compilations and remixes do not carry the film's artwork
            # with a known film, the album must be that film; the singer alone is not enough
            ctx = (_sim(film, coll) if film else
                   max((_sim(a, x.get("artistName", "")) for a in artist.split(",") if a.strip()), default=0.0))
            # prefer the singer's own recording and the original soundtrack over
            # later albums that merely share the film's name
            singer = max((_sim(a, x.get("artistName", "")) for a in artist.split(",") if a.strip()), default=0.0)
            score = t + ctx + 0.6 * singer + (0.2 if "soundtrack" in coll.lower() else 0.0)
            if ctx >= 0.75 and score > best_score:
                best, best_score = x, score
        if best_score >= 2.5:
            break
        time.sleep(1.0)
    if not best or not best.get("artworkUrl100"):
        return None
    return best["artworkUrl100"].replace("100x100bb", "600x600bb")


def fetch(slug, force=False):
    out = LIBRARY / slug / "album.jpg"
    if out.exists() and not force:
        return True
    meta = json.loads((LIBRARY / slug / "song.json").read_text())
    url = find_art(meta.get("title", slug), meta.get("artist", ""), meta.get("film", ""))
    if not url:
        return False
    r = requests.get(url, headers=UA, timeout=30)
    if not r.ok or not r.content.startswith(b"\xff\xd8"):
        return False
    out.write_bytes(r.content)
    return True


def main(argv=None):
    slugs = (argv if argv is not None else sys.argv[1:]) or sorted(p.parent.name for p in LIBRARY.glob("*/song.json"))
    force = bool(argv if argv is not None else sys.argv[1:])
    for s in slugs:
        ok = fetch(s, force=force)
        print(("art  " if ok else "none ") + s, flush=True)
        time.sleep(2.5)  # stay well inside the API's rate limit


if __name__ == "__main__":
    main()
