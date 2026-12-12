"""Surtaal web server: a plain static file server for the game and the song library
(the site itself is static; any file server at the top of the folder works too).

Run:  uv run surtaal            (then open http://localhost:8765)
      uv run surtaal --lan      (https for phones on the same Wi-Fi; see NOTES.md)
"""

import re
import shutil
import sys
import time

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from .pipeline import LIBRARY, ROOT

WEB = ROOT / "web"
LIBRARY.mkdir(exist_ok=True)

app = FastAPI(title="Surtaal")


@app.middleware("http")
async def no_stale_app(request, call_next):
    """Always revalidate the app's own files, so an update is picked up on reload."""
    resp = await call_next(request)
    if not request.url.path.startswith("/library"):
        resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.get("/audio-key.js")
def audio_key():
    """The audio key sits at the top of the folder, next to library/ (see vault.py)."""
    f = ROOT / "audio-key.js"
    if not f.exists():
        raise HTTPException(404)
    return FileResponse(f, media_type="text/javascript", headers={"Cache-Control": "no-store"})


app.mount("/library", StaticFiles(directory=LIBRARY), name="library")
app.mount("/", StaticFiles(directory=WEB, html=True), name="web")


CERTS = ROOT / ".certs"


def _lan_names():
    """Addresses a phone on the same Wi-Fi can use to reach this computer: (ip, bonjour name)."""
    import socket
    import subprocess
    ip = None
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))  # no packet is sent: this only picks the outgoing interface
            ip = s.getsockname()[0]
    except OSError:
        pass
    if not ip or ip.startswith("127."):
        ip = None
    name = None
    try:
        name = subprocess.run(["scutil", "--get", "LocalHostName"], capture_output=True, text=True, timeout=3).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    if not name:
        host = socket.gethostname().split(".")[0]
        name = host if re.fullmatch(r"[A-Za-z0-9-]+", host or "") else None
    return ip, (f"{name}.local" if name else None)


def _ensure_cert(ip, local_name):
    """Self-signed certificate for LAN use, made once with openssl and kept in .certs/ (not committed)."""
    import subprocess
    CERTS.mkdir(exist_ok=True)
    cert, key, stamp = CERTS / "cert.pem", CERTS / "key.pem", CERTS / "names.txt"
    sans = ["DNS:localhost", "IP:127.0.0.1"] + ([f"IP:{ip}"] if ip else []) + ([f"DNS:{local_name}"] if local_name else [])
    want = ",".join(sans)
    fresh = cert.exists() and key.exists() and time.time() - cert.stat().st_mtime < 300 * 86400
    if fresh and stamp.exists() and stamp.read_text().strip() == want:
        return cert, key
    if not shutil.which("openssl"):
        raise SystemExit("  --lan needs the openssl command to make a certificate. Install it (brew install openssl) and try again.")
    conf = CERTS / "openssl.cnf"
    conf.write_text(
        "[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n"
        "[dn]\nCN=Surtaal on this computer\n"
        f"[ext]\nsubjectAltName={want}\nbasicConstraints=critical,CA:FALSE\n"
        "keyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n"
    )
    subprocess.run(
        ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "365",
         "-keyout", str(key), "-out", str(cert), "-config", str(conf)],
        check=True, capture_output=True,
    )
    key.chmod(0o600)
    stamp.write_text(want)
    return cert, key


def _print_qr(url):
    try:
        import segno
        segno.make(url, error="m").terminal(compact=True, border=2)
    except Exception:
        pass  # the QR code is a convenience; the address above is enough


def main():
    import argparse
    import uvicorn
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--lan", action="store_true",
                    help="serve over https to phones and tablets on the same Wi-Fi (self-signed certificate)")
    a = ap.parse_args()
    from .catalog import write
    write()  # refresh library/songs.js and each song.js
    if not a.lan:
        print(f"\n  Surtaal is running: open http://localhost:{a.port}\n")
        uvicorn.run(app, host=a.host, port=a.port, log_level="warning")
        return
    ip, local_name = _lan_names()
    cert, key = _ensure_cert(ip, local_name)
    print(f"\n  Surtaal is running for devices on this Wi-Fi.\n  On this computer:  https://localhost:{a.port}")
    if ip:
        print(f"  On your phone:     https://{ip}:{a.port}")
    if local_name:
        print(f"  or:                https://{local_name}:{a.port}")
    if not ip and not local_name:
        print("  Could not find this computer's Wi-Fi address. Check that Wi-Fi is on.")
    print("\n  The first time, the phone warns that the connection is not private. That is expected for a\n"
          "  certificate made on this computer: choose Show Details, then visit this website.\n")
    if ip or local_name:
        _print_qr(f"https://{ip or local_name}:{a.port}")
    host = "0.0.0.0" if a.host == "127.0.0.1" else a.host
    sys.stdout.flush()
    uvicorn.run(app, host=host, port=a.port, log_level="warning", ssl_certfile=str(cert), ssl_keyfile=str(key))


if __name__ == "__main__":
    main()
