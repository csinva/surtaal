"""Audio at rest is encrypted: a copy of the library folder is just noise without the key.

Each song's two audio tracks are stored as library/<slug>/data-1.bin (instrumental) and
data-2.bin (vocals): a short header, a random nonce, then the audio XORed with a keystream
from keyed BLAKE2b in counter mode (a standard hash-based stream cipher; Python stdlib only).
Raw bytes, so the files are no bigger than the MP3s (the older form, a base64 script
data-N.js, was a third larger; it is still read, and `python -m surtaal.vault` converts it).

The 256-bit key is the file audio-key.js at the top of the Surtaal folder, written as
surtaalData("key", "<64 hex characters>"). It is in .gitignore, so it never goes to GitHub:
copy it by hand to each computer that plays the songs. Losing it means losing the audio:
`python -m surtaal.vault --show-key` prints it, and `--set-key HEX` writes the file back.

The game decrypts in the browser (web/js/vault.js, same cipher); analysis tools use
`plain(song_dir, name)` to get a temporary decrypted file in a private folder, deleted afterwards.
"""
import argparse
import base64
import contextlib
import hashlib
import os
import re
import secrets
import shutil
import sys
import tempfile
from pathlib import Path

import numpy as np

MAGIC = b"SRTL1"
NONCE = 16
TRACKS = {"instrumental": "data-1", "vocals": "data-2"}  # file stems: <stem>.bin
KEY_FILE = Path(__file__).resolve().parent.parent / "audio-key.js"
HEX64 = re.compile(r"\b[0-9a-f]{64}\b")
_KEY = {}


# ----------------------------------------------------------------- key
def _store(hexkey):
    KEY_FILE.write_text(f'surtaalData("key", "{hexkey}");\n')
    KEY_FILE.chmod(0o600)


def key(create=False):
    if "k" in _KEY:
        return _KEY["k"]
    if KEY_FILE.exists():
        m = HEX64.search(KEY_FILE.read_text())
        if not m:
            raise RuntimeError(f"{KEY_FILE} does not contain a key")
        hexkey = m.group(0)
    elif create:
        hexkey = secrets.token_hex(32)
        _store(hexkey)
    else:
        raise RuntimeError(f"the audio key is missing: put audio-key.js in {KEY_FILE.parent} "
                           "(or run `python -m surtaal.vault --set-key HEX`)")
    _KEY["k"] = bytes.fromhex(hexkey)
    return _KEY["k"]


# ----------------------------------------------------------------- cipher
def _keystream(k, nonce, n):
    blocks = (n + 63) // 64
    out = bytearray(blocks * 64)
    for i in range(blocks):
        out[i * 64:(i + 1) * 64] = hashlib.blake2b(nonce + i.to_bytes(8, "little"), key=k, digest_size=64).digest()
    return np.frombuffer(bytes(out[:n]), np.uint8)


def _xor(data, k, nonce):
    a = np.frombuffer(data, np.uint8)
    return (a ^ _keystream(k, nonce, len(a))).tobytes()


def encrypt_bytes(data):
    nonce = secrets.token_bytes(NONCE)
    return MAGIC + nonce + _xor(data, key(create=True), nonce)


def decrypt_bytes(blob):
    if not blob.startswith(MAGIC):
        raise ValueError("not an encrypted Surtaal track")
    nonce = blob[len(MAGIC):len(MAGIC) + NONCE]
    return _xor(blob[len(MAGIC) + NONCE:], key(), nonce)


# ----------------------------------------------------------------- tracks
def track_path(song_dir, name):
    """The encrypted file for 'vocals' or 'instrumental' in a song folder."""
    return Path(song_dir) / f"{TRACKS[name]}.bin"


def legacy_path(song_dir, name):
    """The older script form of the same track (base64 inside surtaalData(...))."""
    return Path(song_dir) / f"{TRACKS[name]}.js"


def wrap(song_dir, name, blob):
    """The (older) script form of an encrypted track."""
    return f'surtaalData("{Path(song_dir).name}/{TRACKS[name]}", "{base64.b64encode(blob).decode()}");\n'


def unwrap(text):
    a = text.index('", "') + 4
    return base64.b64decode(text[a:text.rindex('"')])


def read_track(song_dir, name):
    """Decrypted MP3 bytes of a track."""
    p = track_path(song_dir, name)
    if p.exists():
        return decrypt_bytes(p.read_bytes())
    return decrypt_bytes(unwrap(legacy_path(song_dir, name).read_text()))


def write_track(song_dir, name, mp3_path):
    """Encrypt an MP3 into the song folder and remove the plain file."""
    mp3_path = Path(mp3_path)
    track_path(song_dir, name).write_bytes(encrypt_bytes(mp3_path.read_bytes()))
    legacy_path(song_dir, name).unlink(missing_ok=True)
    mp3_path.unlink()


@contextlib.contextmanager
def plain(song_dir, name):
    """A temporary decrypted copy of a track, for tools that need a file path. It lives in a
    private (mode 700) folder and is deleted when the block ends."""
    d = tempfile.mkdtemp(prefix="srtl-")
    os.chmod(d, 0o700)
    try:
        p = Path(d) / f"{name}.mp3"
        p.write_bytes(read_track(song_dir, name))
        yield p
    finally:
        shutil.rmtree(d, ignore_errors=True)


def encrypt_library(library):
    """Encrypt every plain vocals.mp3 / instrumental.mp3 left in the library, and unwrap
    tracks still in the older data-N.js script form (same encrypted bytes, lossless). Each
    result is checked to decrypt back to the original before the old file is deleted.
    Returns the files done."""
    n = 0
    for d in sorted(p for p in Path(library).iterdir() if p.is_dir()):
        for name, stem in TRACKS.items():
            mp3, old = d / f"{name}.mp3", legacy_path(d, name)
            if mp3.exists():
                raw = mp3.read_bytes()
                blob = encrypt_bytes(raw)
                src = mp3
            elif old.exists():
                blob = unwrap(old.read_text())
                raw = decrypt_bytes(blob)
                src = old
            else:
                continue
            track_path(d, name).write_bytes(blob)
            assert read_track(d, name) == raw
            src.unlink()
            n += 1
    return n


def main():
    from .pipeline import LIBRARY
    ap = argparse.ArgumentParser(description="Encrypt the song library's audio at rest.")
    ap.add_argument("--show-key", action="store_true", help="print the key (keep a copy somewhere safe)")
    ap.add_argument("--set-key", metavar="HEX", help="restore the key, e.g. on a new computer")
    a = ap.parse_args()
    if a.set_key:
        if len(bytes.fromhex(a.set_key)) != 32:
            sys.exit("the key is 64 hex characters")
        _store(a.set_key.lower())
        print(f"key written to {KEY_FILE}")
        return
    if a.show_key:
        print(key(create=True).hex())
        return
    print(f"encrypted {encrypt_library(LIBRARY)} audio files")
    from .catalog import write
    write()


if __name__ == "__main__":
    main()
