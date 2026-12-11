// Checks the FFT-based pitch detector (web/js/pitch.js) against the direct autocorrelation
// it replaced, on synthetic voices, and times both.
// Run:  deno run --allow-read tests/test_pitch.js
globalThis.location = { search: "", protocol: "http:" };
globalThis.window = globalThis;
const { mpm } = await import("../web/js/pitch.js");

const SR = 24000, N = 2048, W = 1024, FMIN = 55, FMAX = 1100;

// the original detector: direct sum over every lag
function nsdfDirect(b, sr, nsdf) {
  const tauMin = Math.floor(sr / FMAX);
  const tauMax = Math.min(N - W - 1, Math.ceil(sr / FMIN));
  const off = Math.max(0, N - W - tauMax - 1);
  nsdf.fill(0);
  for (let tau = tauMin; tau <= tauMax; tau++) {
    let acf = 0, m = 0;
    for (let i = 0; i < W; i++) {
      const x = b[off + i], y = b[off + i + tau];
      acf += x * y; m += x * x + y * y;
    }
    nsdf[tau] = m > 0 ? (2 * acf) / m : 0;
  }
}

let seed = 1;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
function voice(hz, noise, amp = 0.2) {
  const b = new Float32Array(N), ph = rnd() * 6.28;
  for (let i = 0; i < N; i++) {
    const t = i / SR, vib = 0.01 * Math.sin(2 * Math.PI * 5.5 * t);
    let s = 0;
    for (let h = 1; h <= 6; h++) s += Math.sin(2 * Math.PI * hz * h * t * (1 + vib) + ph * h) / h;
    b[i] = amp * s + noise * (rnd() * 2 - 1);
  }
  return b;
}

const cases = [];
for (const hz of [62, 98, 147, 220, 330, 440, 660, 880, 1040]) for (const noise of [0, 0.02, 0.1, 0.4]) cases.push(voice(hz, noise));
cases.push(new Float32Array(N));                                   // silence
cases.push(Float32Array.from({ length: N }, () => rnd() * 2 - 1)); // pure noise

const a = new Float32Array(1024), b = new Float32Array(1024);
let worstNsdf = 0, worstCents = 0, bad = 0;
for (const buf of cases) {
  nsdfDirect(buf, SR, a);
  const p = mpm(buf, SR, b);
  for (let i = 0; i < 1024; i++) worstNsdf = Math.max(worstNsdf, Math.abs(a[i] - b[i]));
  // same peak picking on the direct values
  const ref = pickFromDirect(buf, a);
  if (ref.hz > 0 || p.hz > 0) {
    const c = Math.abs(1200 * Math.log2(p.hz / ref.hz));
    if (!(c < 0.5) || Math.abs(p.clarity - ref.clarity) > 1e-4) bad++;
    if (isFinite(c)) worstCents = Math.max(worstCents, c);
  }
}
function pickFromDirect(buf, nsdf) {
  // McLeod's peak pick, exactly as pitch.js does it
  const tauMin = Math.floor(SR / FMAX), tauMax = Math.min(N - W - 1, Math.ceil(SR / FMIN));
  let maxVal = 0, maxPos = -1; const peaks = []; let tau = tauMin;
  while (tau < tauMax && nsdf[tau] > 0) tau++;
  while (tau < tauMax) {
    while (tau < tauMax && nsdf[tau] <= 0) tau++;
    let lp = -1, lv = -Infinity;
    while (tau < tauMax && nsdf[tau] > 0) { if (nsdf[tau] > lv) { lv = nsdf[tau]; lp = tau; } tau++; }
    if (lp > 0) { peaks.push([lp, lv]); if (lv > maxVal) { maxVal = lv; maxPos = lp; } }
  }
  if (!peaks.length) return { hz: 0, clarity: 0 };
  const ch = peaks.find((p) => p[1] >= 0.88 * maxVal) || [maxPos, maxVal];
  const t = ch[0], x = nsdf[t - 1], y = nsdf[t], z = nsdf[t + 1], den = x - 2 * y + z;
  return { hz: SR / (t + (den !== 0 ? (0.5 * (x - z)) / den : 0)), clarity: Math.min(1, ch[1]) };
}

console.log(`${cases.length} cases: largest NSDF difference ${worstNsdf.toExponential(2)}, largest pitch difference ${worstCents.toFixed(4)} cents, mismatches ${bad}`);

const time = (f) => { const t0 = performance.now(); for (let r = 0; r < 300; r++) for (const c of cases) f(c); return (performance.now() - t0) / (300 * cases.length); };
time((c) => mpm(c, SR, b)); time((c) => nsdfDirect(c, SR, a));   // warm up
const tFast = time((c) => mpm(c, SR, b)), tDirect = time((c) => nsdfDirect(c, SR, a));
console.log(`per call: FFT ${(tFast * 1000).toFixed(0)} us, direct ${(tDirect * 1000).toFixed(0)} us (${(tDirect / tFast).toFixed(1)}x)`);

if (worstNsdf > 1e-5 || bad) { console.error("FAIL"); Deno.exit(1); }
console.log("PASS");
