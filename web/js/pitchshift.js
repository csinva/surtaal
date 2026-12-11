// Change the key of a decoded song: shift an AudioBuffer by a number of semitones, keeping its length.
// Done once, before the song starts: a time stretch by r = 2^(semitones/12) that keeps the pitch
// (WSOLA: overlapping windows, each one placed where it best continues the last), then a resample
// by r back to the original length, which moves the pitch by r. Good for a few semitones either way.

const hann = (n) => { const w = new Float32Array(n); for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n); return w; };

// time-stretch every channel by r (output about r times longer), with one shared set of window positions
export function stretch(chans, sr, r) {
  const L = chans[0].length;
  const N = 1 << Math.round(Math.log2(sr * 0.046));   // ~46 ms windows (2048 samples at 44.1 kHz)
  const Hs = N / 2, Ha = Hs / r;                       // 50% overlap on output: Hann windows sum to 1
  const D = Math.round(sr * 0.012);                     // how far a window may move to fit (12 ms)
  const d = Math.max(1, Math.round(sr / 5500));         // coarse search on a decimated mono guide
  const Lm = Math.floor(L / d), g = new Float32Array(Lm);
  for (let i = 0; i < Lm; i++) { let s = 0; for (const x of chans) for (let j = 0; j < d; j++) s += x[i * d + j] || 0; g[i] = s; }
  const ref = chans.length > 1 ? (i) => chans[0][i] + chans[1][i] : (i) => chans[0][i];
  const outLen = Math.ceil(L * r), win = hann(N);
  const out = chans.map(() => new Float32Array(outLen + N));
  const ovC = Math.floor(Hs / d), Dc = Math.ceil(D / d);
  let prev = 0;
  for (let k = 0; k * Hs < outLen; k++) {
    const nominal = Math.round(k * Ha);
    let pos = Math.min(Math.max(0, nominal), Math.max(0, L - N));
    if (k > 0) {
      const nat = prev + Hs;                            // where the last window would naturally go on
      if (nat + N <= L) {
        const lo = Math.max(0, nominal - D), hi = Math.min(L - N, nominal + D);
        // coarse: best match of the overlap on the decimated guide
        const nc = Math.floor(nat / d);
        let best = -Infinity, bc = Math.floor(pos / d);
        for (let c = Math.floor(lo / d); c <= Math.floor(hi / d); c++) {
          let s = 0;
          for (let j = 0; j < ovC; j++) s += g[nc + j] * g[c + j];
          if (s > best) { best = s; bc = c; }
        }
        // fine: within one decimation step, at the full rate (every other sample)
        let bf = bc * d; best = -Infinity;
        for (let p = Math.max(lo, bc * d - d); p <= Math.min(hi, bc * d + d); p++) {
          let s = 0;
          for (let j = 0; j < Hs; j += 2) s += ref(nat + j) * ref(p + j);
          if (s > best) { best = s; bf = p; }
        }
        pos = bf;
      }
    }
    const o = k * Hs;
    for (let c = 0; c < chans.length; c++) {
      const x = chans[c], y = out[c];
      for (let j = 0; j < N && pos + j < L; j++) y[o + j] += x[pos + j] * win[j];
    }
    prev = pos;
  }
  return out.map((y) => y.subarray(0, outLen));
}

export async function shiftBuffer(buf, semitones) {
  if (!semitones) return buf;
  const r = Math.pow(2, semitones / 12), sr = buf.sampleRate, C = buf.numberOfChannels;
  const chans = Array.from({ length: C }, (_, c) => buf.getChannelData(c));
  const st = stretch(chans, sr, r);
  // resample: play the stretched audio r times faster, rendered offline to the original length
  const off = new OfflineAudioContext(C, buf.length, sr);
  const b = off.createBuffer(C, st[0].length, sr);
  st.forEach((y, c) => b.copyToChannel(y, c));
  const s = off.createBufferSource();
  s.buffer = b; s.playbackRate.value = r;
  s.connect(off.destination); s.start();
  return off.startRendering();
}

// the song's melody in the new key: every pitch moved by k semitones
export function transposeSong(s, k) {
  if (!k) return s;
  return {
    ...s,
    tonic: (((s.tonic + k) % 12) + 12) % 12,
    range: Array.isArray(s.range) ? s.range.map((x) => x + k) : s.range,
    notes: s.notes.map((n) => ({ ...n, p: n.p + k, pf: n.pf + k })),
    contour: { ...s.contour, values: s.contour.values.map((v) => (v == null ? v : v + k)) },
  };
}
