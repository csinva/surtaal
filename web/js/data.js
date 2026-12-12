// Loads the song data through <script> tags, so the game also works when Surtaal.html is
// simply double-clicked (pages opened from disk may not fetch files, but may load scripts).
// Every data file is one call: surtaalData("<name>", <value>).

const got = new Map();
const inflight = new Map();
window.surtaalData = (name, value) => { got.set(name, value); };

const fromDisk = location.protocol === "file:";

// fresh: over http, ask past the browser cache (the song list and lyrics can change)
export function loadData(name, src, { fresh = false } = {}) {
  if (inflight.has(name)) return inflight.get(name);
  const p = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = fresh && !fromDisk ? `${src}?t=${Date.now()}` : src;
    s.async = true;
    s.onload = () => {
      s.remove();
      if (got.has(name)) { const v = got.get(name); got.delete(name); resolve(v); }
      else reject(new Error(`${src} did not contain ${name}`));
    };
    s.onerror = () => { s.remove(); reject(new Error(`Could not load ${src}`)); };
    document.head.appendChild(s);
  }).finally(() => inflight.delete(name));
  inflight.set(name, p);
  return p;
}

// base64 text -> bytes
export function unbase64(b64) {
  const bin = atob(b64), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
