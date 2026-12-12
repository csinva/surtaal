"""The files the game reads, as scripts (so a page opened straight from disk can load them):
library/songs.js, the song list (one summary per song, grouped by how closely the lyrics
follow the singer, see audit.song_tier), and library/<slug>/song.js, a copy of song.json.
Rewritten by the audit, the voice check and processing; `python -m surtaal.catalog` rebuilds
them by hand. song.json stays the source that the Python tools read and write."""
import json

from .pipeline import LIBRARY

SUMMARY_KEYS = ["slug", "title", "artist", "film", "duration", "tonic", "tonic_name", "mode", "range",
                "has_cover", "lyrics_source", "processed_at", "group"]


def build():
    from .audit import song_tier
    songs = []
    for d in sorted(p for p in LIBRARY.iterdir() if p.is_dir()):
        f = d / "song.json"
        if not f.exists():
            continue
        try:
            m = json.loads(f.read_text())
        except Exception:
            continue
        s = {k: m.get(k) for k in SUMMARY_KEYS}
        s["n_lines"] = len(m.get("lines", []))
        s["n_notes"] = len(m.get("notes", []))
        art = d / "album.jpg"  # its modification time doubles as a cache-busting version
        s["has_album"] = int(art.stat().st_mtime) if art.exists() else 0
        s["tier"] = 2  # unchecked songs sit in the middle group
        rep = d / "audit.json"
        if rep.exists():
            try:
                s["tier"] = song_tier(json.loads(rep.read_text()), m)
            except Exception:
                pass
        songs.append(s)
    songs.sort(key=lambda s: (s["tier"], s["title"].lower()))
    return songs


def _put(path, text):
    if not path.exists() or path.read_text() != text:
        path.write_text(text)


def as_script(name, value, indent=None):
    return f"surtaalData({json.dumps(name)}, {json.dumps(value, ensure_ascii=False, indent=indent)});\n"


def is_local(slug):
    """A song kept on this computer only (its folder has a LOCAL marker): listed in songs-local.js."""
    return (LIBRARY / slug / "LOCAL").exists()


def local_group(slug):
    """The marker's text, if any, names the song list section it goes in (e.g. "Rock Band")."""
    f = LIBRARY / slug / "LOCAL"
    return f.read_text().strip() if f.exists() else ""


def write():
    songs = build()
    shared = [s for s in songs if not is_local(s["slug"])]
    local = [dict(s, group=local_group(s["slug"]) or s.get("group")) for s in songs if is_local(s["slug"])]
    _put(LIBRARY / "songs.js", as_script("songs", shared, indent=1))
    if local:
        _put(LIBRARY / "songs-local.js", as_script("songs-local", local, indent=1))
    else:
        (LIBRARY / "songs-local.js").unlink(missing_ok=True)
    for s in songs:
        d = LIBRARY / s["slug"]
        _put(d / "song.js", as_script(f"{s['slug']}/song", json.loads((d / "song.json").read_text())))
    (LIBRARY / "songs.json").unlink(missing_ok=True)  # the older form of the list
    return songs


if __name__ == "__main__":
    print(f"{len(write())} songs in {LIBRARY / 'songs.js'}")
