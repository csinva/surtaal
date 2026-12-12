// Song audio is stored encrypted (see surtaal/vault.py): data-1 is the instrumental and
// data-2 the vocals, each "SRTL1" + a 16-byte nonce + the MP3 XORed with a keystream of
// keyed BLAKE2b-512 blocks over (nonce || 8-byte little-endian counter). The key is the hex
// file audio-key.js at the top of the Surtaal folder (not in git); the page loads it once.
// Each track is a binary file, library/<slug>/data-1.bin, fetched as raw bytes. (Pages opened
// straight from disk cannot fetch: there the older script form, data-1.js with base64 inside,
// is tried instead, if a song still has it.)
import { loadData, unbase64 } from "./data.js";

const IV = new Uint32Array([ // BLAKE2b IV as (low, high) 32-bit pairs
  0xF3BCC908, 0x6A09E667, 0x84CAA73B, 0xBB67AE85, 0xFE94F82B, 0x3C6EF372, 0x5F1D36F1, 0xA54FF53A,
  0xADE682D1, 0x510E527F, 0x2B3E6C1F, 0x9B05688C, 0xFB41BD6B, 0x1F83D9AB, 0x137E2179, 0x5BE0CD19]);
const SIGMA = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3,
  11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4, 7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8,
  9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13, 2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9,
  12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11, 13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10,
  6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5, 10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0,
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3,
].map((x) => x * 2);

const v = new Uint32Array(32);
const m = new Uint32Array(32);

function add(a, b) { // v[a] += v[b] (64-bit)
  const o0 = v[a] + v[b];
  v[a + 1] = v[a + 1] + v[b + 1] + (o0 >= 0x100000000 ? 1 : 0);
  v[a] = o0;
}
function addm(a, i) { // v[a] += m[i] (64-bit)
  const o0 = v[a] + m[i];
  v[a + 1] = v[a + 1] + m[i + 1] + (o0 >= 0x100000000 ? 1 : 0);
  v[a] = o0;
}
function G(a, b, c, d, ix, iy) {
  let x0, x1;
  add(a, b); addm(a, ix);
  x0 = v[d] ^ v[a]; x1 = v[d + 1] ^ v[a + 1]; v[d] = x1; v[d + 1] = x0; // >>> 32
  add(c, d);
  x0 = v[b] ^ v[c]; x1 = v[b + 1] ^ v[c + 1]; v[b] = (x0 >>> 24) ^ (x1 << 8); v[b + 1] = (x1 >>> 24) ^ (x0 << 8);
  add(a, b); addm(a, iy);
  x0 = v[d] ^ v[a]; x1 = v[d + 1] ^ v[a + 1]; v[d] = (x0 >>> 16) ^ (x1 << 16); v[d + 1] = (x1 >>> 16) ^ (x0 << 16);
  add(c, d);
  x0 = v[b] ^ v[c]; x1 = v[b + 1] ^ v[c + 1]; v[b] = (x1 >>> 31) ^ (x0 << 1); v[b + 1] = (x0 >>> 31) ^ (x1 << 1);
}

// one BLAKE2b compression of the 128-byte block already in m, into h (16 words), t bytes so far
function compress(h, t, last) {
  for (let i = 0; i < 16; i++) { v[i] = h[i]; v[i + 16] = IV[i]; }
  v[24] ^= t;
  if (last) { v[28] = ~v[28]; v[29] = ~v[29]; }
  for (let r = 0; r < 12; r++) {
    const s = r * 16;
    G(0, 8, 16, 24, SIGMA[s], SIGMA[s + 1]); G(2, 10, 18, 26, SIGMA[s + 2], SIGMA[s + 3]);
    G(4, 12, 20, 28, SIGMA[s + 4], SIGMA[s + 5]); G(6, 14, 22, 30, SIGMA[s + 6], SIGMA[s + 7]);
    G(0, 10, 20, 30, SIGMA[s + 8], SIGMA[s + 9]); G(2, 12, 22, 24, SIGMA[s + 10], SIGMA[s + 11]);
    G(4, 14, 16, 26, SIGMA[s + 12], SIGMA[s + 13]); G(6, 8, 18, 28, SIGMA[s + 14], SIGMA[s + 15]);
  }
  for (let i = 0; i < 16; i++) h[i] ^= v[i] ^ v[i + 16];
}

const le32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

// keyed BLAKE2b-512 of a message shorter than 128 bytes (enough for nonce + counter)
export function blake2bKeyed(key, msg) {
  const h = IV.slice();
  h[0] ^= 0x01010000 ^ (key.length << 8) ^ 64;
  m.fill(0);
  for (let i = 0; i < key.length; i += 4) m[i >> 2] = le32(Uint8Array.from({ length: 4 }, (_, j) => key[i + j] || 0), 0);
  compress(h, 128, msg.length === 0); // with no message the key block is the last block
  if (msg.length) {
    m.fill(0);
    const pad = new Uint8Array(128); pad.set(msg);
    for (let i = 0; i < 32; i++) m[i] = le32(pad, i * 4);
    compress(h, 128 + msg.length, true);
  }
  const out = new Uint8Array(64);
  for (let i = 0; i < 16; i++) for (let j = 0; j < 4; j++) out[i * 4 + j] = (h[i] >>> (8 * j)) & 255;
  return out;
}

const MAGIC = "SRTL1", NONCE = 16;

// decrypt one track: returns the MP3 bytes as an ArrayBuffer
export function decryptTrack(buf, key) {
  const b = new Uint8Array(buf);
  if (String.fromCharCode(...b.subarray(0, 5)) !== MAGIC) throw new Error("not a Surtaal track");
  const nonce = b.subarray(5, 5 + NONCE), body = b.subarray(5 + NONCE), n = body.length;
  // the state after the key block is the same for every counter: compute it once
  const h0 = IV.slice();
  h0[0] ^= 0x01010000 ^ (key.length << 8) ^ 64;
  m.fill(0);
  const kb = new Uint8Array(128); kb.set(key);
  for (let i = 0; i < 32; i++) m[i] = le32(kb, i * 4);
  compress(h0, 128, false);
  const head = new Uint32Array(4);
  for (let i = 0; i < 4; i++) head[i] = le32(nonce, i * 4);
  const out = new Uint8Array(Math.ceil(n / 64) * 64);
  out.set(body);
  const w = new Uint32Array(out.buffer), h = new Uint32Array(16);
  for (let c = 0, blocks = out.length / 64; c < blocks; c++) {
    m.fill(0);
    m[0] = head[0]; m[1] = head[1]; m[2] = head[2]; m[3] = head[3]; m[4] = c; // counter (high word 0)
    h.set(h0);
    compress(h, 128 + NONCE + 8, true);
    const o = c * 16;
    for (let i = 0; i < 16; i++) w[o + i] ^= h[i];
  }
  return out.buffer.slice(0, n);
}

let keyPromise = null;
const KEY_MISSING = "The audio key is missing: put audio-key.js in the Surtaal folder.";
// the key file sits at the top of the Surtaal folder, next to library/
export function loadKey() {
  keyPromise ??= loadData("key", "../audio-key.js").catch(() => { throw new Error(KEY_MISSING); }).then((hex) => {
    hex = String(hex).trim();
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error("audio-key.js is not a valid key.");
    return Uint8Array.from(hex.match(/../g), (x) => parseInt(x, 16));
  }).catch((e) => { keyPromise = null; throw e; });
  return keyPromise;
}

// load and decrypt one track file: returns the MP3 bytes as an ArrayBuffer
export async function loadTrack(slug, file, key) {
  const name = `${slug}/${file}`;
  // a brief network or deploy hiccup should not stop the song: try again (past the cache) before giving up
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(`../library/${name}.bin`, attempt ? { cache: "reload" } : {});
      if (r.ok) return decryptTrack(await r.arrayBuffer(), key);
      if (r.status === 404 && attempt) break;
    } catch { if (location.protocol === "file:") break; }   // opened from disk: the script form below
    await new Promise((res) => setTimeout(res, 400 * (attempt + 1)));
  }
  const b64 = await loadData(name, `../library/${name}.js`);
  return decryptTrack(unbase64(b64).buffer, key);
}
