// Microphone capture + real-time pitch detection (McLeod Pitch Method),
// with a speaker-leak filter so the game works without headphones.
//
// Without headphones the mic also hears the music coming out of the speakers.
// We know exactly what is being played (the reference), so:
//   1. we learn how much of the playback reaches the mic, overall and per frequency band,
//      during instrumental gaps (and in an optional 4 s speaker check),
//   2. quiet moments in everyday frames put an upper limit on that estimate, so a bad
//      measurement (humming with the count-in, noise, echo cancellation settling) cannot
//      keep masking the singer,
//   3. when the mic is not far louder than the expected leak, the expected music is taken
//      out of the mic spectrum and the pitch is read from what is left, so a voice at or
//      below the level of the music is still heard,
//   4. what is left must be strong enough and, if it has the pitch the speakers are
//      playing, stronger still.
// With no measurable leak (headphones) none of this runs and the plain detector is used.
import { hzToMidi } from "./util.js";
import { IS_IOS, LITE, LITE_VOICE_HZ, decodeAudio } from "./audio.js";

const W = 1024;      // analysis window after 2x decimation (about 43 ms at 48 kHz)
const FFT = 4096;
const FMIN = 55, FMAX = 1100;
const N2 = FFT / 2;  // samples after decimation
const NB = 400;      // spectrum bins kept (up to about 4.7 kHz)
const NBAND = 20;    // third-octave bands from 50 Hz
const HIST_MS = 450; // how far back the playback is remembered (covers speaker + room delay)

// Tunable thresholds (kept together so they can be adjusted and tested in one place)
export const T = {
  clarity: 0.72,     // a frame counts as a sung note above this...
  clarityHold: 0.55, // ...or above this while a note is already being held at the same pitch
  kMin: 0.005,       // leak ratios below this are treated as "no speakers"
  clear: 4.0,        // mic this many times louder than the expected leak: no filtering needed
  over: 3.2,         // how much of the expected leak is removed per frequency (power)
  cClarity: 0.62,    // clarity needed after the music has been removed
  cLevel: 0.4,       // what is left must be at least this fraction of the expected leak...
  cShare: 0.38,      // ...and this fraction of the mic level
  cEcho: 0.8,        // stricter level when the pitch equals what the speakers are playing
  twice: true,       // after removal, a pitch must repeat on the next frame before it counts
  pct: 0.7,          // percentile of gap measurements used as the leak estimate (overall level)
  pctBand: 0.9,      // same, per frequency band (high: steady moments show the true ratio)
};

function decimate(raw, out) {
  for (let i = 0, n = raw.length >> 1; i < n; i++) out[i] = 0.5 * (raw[2 * i] + raw[2 * i + 1]);
}

// pick the first strong peak of a normalised autocorrelation (McLeod's rule)
function pickPeak(nsdf, tauMin, tauMax, sr) {
  let maxVal = 0, maxPos = -1;
  const peaks = [];
  let tau = tauMin;
  while (tau < tauMax && nsdf[tau] > 0) tau++;
  while (tau < tauMax) {
    while (tau < tauMax && nsdf[tau] <= 0) tau++;
    let lp = -1, lv = -Infinity;
    while (tau < tauMax && nsdf[tau] > 0) { if (nsdf[tau] > lv) { lv = nsdf[tau]; lp = tau; } tau++; }
    if (lp > 0) { peaks.push([lp, lv]); if (lv > maxVal) { maxVal = lv; maxPos = lp; } }
  }
  if (!peaks.length) return { hz: 0, clarity: 0 };
  const chosen = peaks.find((p) => p[1] >= 0.88 * maxVal) || [maxPos, maxVal];
  const t = chosen[0];
  const a = nsdf[t - 1], c = nsdf[t + 1], bb = nsdf[t];
  const denom = a - 2 * bb + c;
  const shift = denom !== 0 ? (0.5 * (a - c)) / denom : 0;
  return { hz: sr / (t + shift), clarity: Math.min(1, chosen[1]) };
}

// McLeod pitch method on an already decimated buffer (N2 samples), with a 43 ms window and
// periods down to 55 Hz (low male voices an octave below the song).
// The autocorrelation is computed through the FFT: the window and the whole buffer go into one
// complex transform (window as the imaginary part), their cross-spectrum comes back through a
// second one. Same numbers as the direct sum over every lag, about 6x less work, which matters
// on a phone where this runs twice per frame (mic and playback).
const aRe = new Float64Array(N2), aIm = new Float64Array(N2), aSq = new Float64Array(N2 + 1);
export function mpm(b, sr, nsdf) {
  const N = b.length;
  const tauMin = Math.floor(sr / FMAX);
  const tauMax = Math.min(N - W - 1, Math.ceil(sr / FMIN));
  const off = Math.max(0, N - W - tauMax - 1);
  aSq[0] = 0;
  for (let i = 0; i < N; i++) {
    const x = b[i];
    aRe[i] = x; aIm[i] = i >= off && i < off + W ? x : 0;
    aSq[i + 1] = aSq[i] + x * x;
  }
  fft(aRe, aIm);
  // Z = X + iY  ->  cross-spectrum conj(Y) X, conjugated so a forward transform inverts it
  for (let k = 0, h = N >> 1; k <= h; k++) {
    const j = (N - k) & (N - 1);
    const a = aRe[k], bb = aIm[k], c = aRe[j], d = aIm[j];
    const re = (a * d + bb * c) / 2, im = (a * a + bb * bb - c * c - d * d) / 4;
    aRe[k] = re; aIm[k] = -im; aRe[j] = re; aIm[j] = im;
  }
  fft(aRe, aIm);
  const e0 = aSq[off + W] - aSq[off];
  nsdf.fill(0);
  for (let tau = tauMin; tau <= tauMax; tau++) {
    const m = e0 + aSq[off + tau + W] - aSq[off + tau];
    nsdf[tau] = m > 0 ? (2 * aRe[tau]) / N / m : 0;
  }
  return pickPeak(nsdf, tauMin, tauMax, sr);
}

function rmsOf(b) {
  let r = 0;
  for (let i = 0; i < b.length; i++) r += b[i] * b[i];
  return Math.sqrt(r / b.length);
}

// ---- small FFT (size N2) for the spectral leak filter
const fRe = new Float64Array(N2), fIm = new Float64Array(N2);
const fCos = new Float64Array(N2 / 2), fSin = new Float64Array(N2 / 2);
const fRev = new Uint16Array(N2);
const hann = new Float64Array(N2), hannAc = new Float64Array(1024);
{
  const bits = Math.log2(N2);
  for (let i = 0; i < N2; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
    fRev[i] = r;
    hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N2);
  }
  for (let i = 0; i < N2 / 2; i++) { fCos[i] = Math.cos((2 * Math.PI * i) / N2); fSin[i] = Math.sin((2 * Math.PI * i) / N2); }
  // how much a windowed signal's autocorrelation shrinks with lag
  for (let tau = 0; tau < 1024; tau++) {
    let s = 0, s0 = 0;
    for (let i = 0; i < N2; i += 4) { s0 += hann[i] * hann[i]; if (i + tau < N2) s += hann[i] * hann[i + tau]; }
    hannAc[tau] = s / s0;
  }
}
function fft(re = fRe, im = fIm) {
  for (let i = 0; i < N2; i++) {
    const j = fRev[i];
    if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let size = 2; size <= N2; size <<= 1) {
    const half = size >> 1, step = N2 / size;
    for (let i = 0; i < N2; i += size) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const c = fCos[k], s = fSin[k];
        const xr = re[i + j + half] * c + im[i + j + half] * s;
        const xi = im[i + j + half] * c - re[i + j + half] * s;
        re[i + j + half] = re[i + j] - xr; im[i + j + half] = im[i + j] - xi;
        re[i + j] += xr; im[i + j] += xi;
      }
    }
  }
}
// power spectrum of a decimated buffer; the bins add up to the mean square of the signal
const P_SCALE = 16 / (3 * N2 * N2);
function spectrum(b, out) {
  for (let i = 0; i < N2; i++) { fRe[i] = b[i] * hann[i]; fIm[i] = 0; }
  fft();
  out[0] = 0;
  for (let k = 1; k < NB; k++) out[k] = (fRe[k] * fRe[k] + fIm[k] * fIm[k]) * P_SCALE;
}
// pitch of a power spectrum (autocorrelation through the inverse transform)
function spectrumPitch(P, sr, nsdf) {
  fRe.fill(0); fIm.fill(0);
  for (let k = 1; k < NB; k++) { fRe[k] = P[k]; fRe[N2 - k] = P[k]; }
  fft();
  const r0 = fRe[0];
  if (!(r0 > 0)) return { hz: 0, clarity: 0 };
  const tauMin = Math.floor(sr / FMAX), tauMax = Math.min(1022, Math.ceil(sr / FMIN));
  nsdf.fill(0);
  for (let tau = tauMin - 1; tau <= tauMax + 1; tau++) nsdf[tau] = fRe[tau] / (r0 * hannAc[tau]);
  return pickPeak(nsdf, tauMin, tauMax, sr);
}

function percentile(arr, n, q, scratch) {
  for (let i = 0; i < n; i++) scratch[i] = arr[i];
  const s = scratch.subarray(0, n).sort();
  return s[Math.min(n - 1, Math.floor(n * q))];
}

function makeAnalyser(ctx) {
  const a = ctx.createAnalyser();
  a.fftSize = FFT;
  a.smoothingTimeConstant = 0;
  return a;
}

// Does the sound go to headphones? Only some browsers say; null means unknown.
const HEADPHONES = /head(phone|set)|ear(phone|bud|pod)|airpods|buds|beats|in-ear/i;
async function outputIsHeadphones(stream) {
  try {
    // a headset microphone means the sound goes to that headset too (phones do not list their outputs)
    if (HEADPHONES.test(stream?.getAudioTracks()[0]?.label || "")) return true;
    const outs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audiooutput" && d.label);
    if (!outs.length) return null;
    const def = outs.find((d) => d.deviceId === "default") || (outs.length === 1 ? outs[0] : null);
    if (!def) return null;
    return HEADPHONES.test(def.label);
  } catch { return null; }
}

const GAP_N = 200, CAP_N = 160;

export class Mic {
  constructor(ctx) {
    this.ctx = ctx;
    this.ready = false;
    this.ambient = 0.0024;   // room noise level (rms)
    this.noiseFloor = 0.006;
    this.buf = new Float32Array(FFT);
    this.refBuf = new Float32Array(FFT);
    this.dec = new Float32Array(N2);
    this.refDec = new Float32Array(N2);
    this.nsdf = new Float32Array(1024);
    this.refNsdf = new Float32Array(1024);
    this.last = { midi: null, clarity: 0, rms: 0 };
    this.lastHeard = { t: -1e9, midi: 0 };
    this.ambHist = []; this.ambT = 0;
    // speaker leak model: one overall ratio (leakK, in rms) plus one power ratio per frequency band
    this.leakK = 0;
    this.gapK = 0;           // learned in gaps / the speaker check
    this.capK = Infinity;    // upper limit seen in everyday frames (the leak can never exceed the mic level)
    this.bandK = new Float32Array(NBAND);
    this.bandGap = new Float32Array(NBAND);
    this.bandCap = new Float32Array(NBAND).fill(Infinity);
    this.gapS = new Float32Array(GAP_N); this.gapN = 0; this.gapI = 0;
    this.gapB = Array.from({ length: NBAND }, () => ({ v: new Float32Array(GAP_N), n: 0, i: 0 }));
    this.capS = new Float32Array(CAP_N); this.capN = 0; this.capI = 0;
    this.capB = Array.from({ length: NBAND }, () => new Float32Array(CAP_N));
    this.scratch = new Float32Array(Math.max(GAP_N, CAP_N));
    this.learnT = 0; this.capT = 0; this.learnCount = 0;
    this.leakCalibrated = false;
    this.refHist = [];       // recent playback {t, rms, midi, P (spectrum), B (band powers)}
    this.refPool = [];
    this.micP = new Float32Array(NB);
    this.micB = new Float32Array(NBAND);
    this.refMaxP = new Float32Array(NB);
    this.refMaxB = new Float32Array(NBAND);
    this.refMinB = new Float32Array(NBAND);
    this.cleanP = new Float32Array(NB);
    this.bandOf = null;
    this.stats = { rejectedLevel: 0, rejectedEcho: 0, accepted: 0, rescued: 0 };
  }

  async start() {
    if (this.micAnalyser) { this.useMic(); return true; }
    // Voice-call processing is tuned for speech and can swallow held sung notes, so it is all off
    // except echo cancellation, which is only kept when the music may be coming out of speakers.
    const open = (ec) => navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: ec, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    let stream = await open(true);
    this.echoCancel = true;
    if ((await outputIsHeadphones(stream)) === true) {
      // headphones: nothing to cancel, so take the untouched microphone
      try {
        const raw = await open(false);
        stream.getTracks().forEach((t) => t.stop());
        stream = raw;
        this.echoCancel = false;
      } catch { /* keep the first stream */ }
    }
    this.stream = stream;
    stream.getAudioTracks()[0]?.addEventListener("ended", () => { if (this.stream === stream) this.onLost?.(); });
    this.status = "silent";
    this.src = this.ctx.createMediaStreamSource(stream);
    this.micAnalyser = makeAnalyser(this.ctx);
    this.src.connect(this.micAnalyser);
    this.analyser = this.micAnalyser;
    this.ready = true;
    return true;
  }

  // false once the system has taken the microphone away (a call, another app, a long time in the background)
  alive() {
    const t = this.stream?.getAudioTracks()[0];
    return !!t && t.readyState === "live";
  }
  // forget a dead microphone so that start() asks for it again
  drop() {
    try { this.stream?.getTracks().forEach((t) => t.stop()); } catch {}
    try { this.src?.disconnect(); } catch {}
    const wasMic = this.analyser === this.micAnalyser;
    this.stream = this.src = this.micAnalyser = null;
    if (wasMic) { this.analyser = null; this.ready = false; }
  }

  // the signal being sent to the speakers, used to recognise leakage
  setReference(node) {
    this.refAnalyser = makeAnalyser(this.ctx);
    node.connect(this.refAnalyser);
  }

  // Demo: analyse an audio node (the original vocal stem) instead of the microphone
  useNode(node) {
    if (!this.demoAnalyser) {
      this.demoAnalyser = makeAnalyser(this.ctx);
      node.connect(this.demoAnalyser);
    }
    this.analyser = this.demoAnalyser;
    this.ready = true;
    this.demo = true;
  }
  useMic() {
    this.demo = false;
    this.analyser = this.micAnalyser || null;
    this.ready = !!this.micAnalyser;
  }

  bands() {
    if (this.bandOf) return this.bandOf;
    const hzPerBin = this.ctx.sampleRate / 2 / N2;
    this.bandOf = new Uint8Array(NB);
    for (let k = 0; k < NB; k++) this.bandOf[k] = Math.max(0, Math.min(NBAND - 1, Math.floor(3 * Math.log2(Math.max(1, k * hzPerBin) / 50))));
    return this.bandOf;
  }

  // ------------------------------------------------------------ reference (playback) tracking
  readRef(needPitch) {
    if (!this.refAnalyser) return;
    this.refAnalyser.getFloatTimeDomainData(this.refBuf);
    const rms = rmsOf(this.refBuf);
    const now = performance.now();
    const H = this.refHist;
    while (H.length && (now - H[0].t > HIST_MS || now < H[0].t)) this.refPool.push(H.shift());
    let midi = null;
    if (rms > 0.004) decimate(this.refBuf, this.refDec);
    if (needPitch && rms > 0.004) {
      const p = mpm(this.refDec, this.ctx.sampleRate / 2, this.refNsdf);
      if (p.clarity > 0.6 && p.hz > FMIN && p.hz < FMAX) midi = hzToMidi(p.hz);
    }
    const lastE = H[H.length - 1];
    if (lastE && now - lastE.t < 10) { // very fast screens: keep the history short
      if (midi != null) lastE.midi = midi;
      if (rms > lastE.rms) lastE.rms = rms;
    } else {
      const e = this.refPool.pop() || { P: new Float32Array(NB), B: new Float32Array(NBAND) };
      e.t = now; e.rms = rms; e.midi = midi;
      if (rms > 0.004) spectrum(this.refDec, e.P); else e.P.fill(0);
      const bo = this.bands();
      e.B.fill(0);
      for (let k = 1; k < NB; k++) e.B[bo[k]] += e.P[k];
      H.push(e);
    }
    // per-frequency maximum (for removing the leak) and per-band minimum (for the upper limit)
    const mx = this.refMaxP, mxB = this.refMaxB, mnB = this.refMinB, bo = this.bands();
    mx.fill(0); mnB.fill(Infinity);
    let rMax = 0, rMin = Infinity;
    for (const h of H) {
      const P = h.P;
      for (let k = 1; k < NB; k++) if (P[k] > mx[k]) mx[k] = P[k];
      for (let b = 0; b < NBAND; b++) if (h.B[b] < mnB[b]) mnB[b] = h.B[b];
      if (h.rms > rMax) rMax = h.rms;
      if (h.rms < rMin) rMin = h.rms;
    }
    mxB.fill(0);
    for (let k = 1; k < NB; k++) mxB[bo[k]] += mx[k];
    this.refMax = rMax; this.refMin = H.length ? rMin : 0;
  }
  refMaxRms() { return this.refMax || 0; }
  refPlays(midi) { return this.refHist.some((h) => h.midi != null && Math.abs(h.midi - midi) < 0.4); }

  // room noise: follows quiet moments downwards, so a noisy soundcheck cannot lock out soft singing
  trackAmbient(rms, now) {
    if (now - this.ambT < 30 && now >= this.ambT) return;
    this.ambT = now;
    this.ambHist.push(rms);
    if (this.ambHist.length < 50) return;
    this.ambHist.sort((a, b) => a - b);
    const quiet = this.ambHist[5];
    this.ambHist.length = 0;
    if (quiet < this.ambient) this.setAmbient(Math.max(quiet, this.ambient * 0.5));
  }
  setAmbient(a) {
    this.ambient = Math.max(0.0004, a);
    this.noiseFloor = Math.min(0.012, Math.max(0.002, this.ambient * 2.5));
  }

  // ------------------------------------------------------------ main read: {midi|null, clarity, rms, status}
  read() {
    if (!this.ready) return this.last;
    const b = this.buf;
    this.analyser.getFloatTimeDomainData(b);
    const rms = rmsOf(b);
    const now = performance.now();
    const res = { midi: null, clarity: 0, rms, leak: 0, status: "silent" };
    this.lastUserLike = false;
    const useLeak = !this.demo && !!this.refAnalyser;
    if (!this.demo) this.trackAmbient(rms, now);
    const sr = this.ctx.sampleRate / 2;
    let p = null;
    if (rms >= this.noiseFloor) {
      decimate(b, this.dec);
      p = mpm(this.dec, sr, this.nsdf);
      res.clarity = p.clarity;
    }
    let midi = p && p.hz > FMIN && p.hz < FMAX ? hzToMidi(p.hz) : null;
    // a note already being held is kept through breathy or wobbly moments
    const holding = midi != null && now - this.lastHeard.t < 150 && now >= this.lastHeard.t && Math.abs(midi - this.lastHeard.midi) < 1.5;
    const voiced = midi != null && p.clarity > (holding ? T.clarityHold : T.clarity);
    this.lastRms = rms;
    if (!useLeak) return this.finish(res, voiced ? midi : null, now);

    this.readRef(true);
    const refMax = this.refMax;
    const leak = this.leakK * refMax;
    const leakOn = this.leakK > T.kMin;
    const loud = rms >= this.noiseFloor;
    this.haveSpec = false;
    if (loud && (leakOn || refMax > 0.008)) {
      spectrum(this.dec, this.micP);
      const bo = this.bands(), mb = this.micB;
      mb.fill(0);
      for (let k = 1; k < NB; k++) mb[bo[k]] += this.micP[k];
      this.haveSpec = true;
    }
    this.trackCap(rms, now);
    const echo = voiced && this.refPlays(midi);
    // sounds like the singer, not the speakers: a clear pitch the music is not playing, well above the known leak
    this.lastUserLike = voiced && !echo && this.leakK > T.kMin && rms > 2.5 * leak;
    if (!leakOn) return this.finish(res, voiced ? midi : null, now);

    res.leak = leak;
    if (!loud) { this.last = res; return res; }
    // far louder than anything the speakers can put into the mic: plain voice
    if (voiced && rms > T.clear * leak) { res.via = "clear"; return this.finish(res, midi, now); }

    // otherwise take the expected music out of the mic spectrum and look at what is left
    const C = this.cleanP, M = this.micP, R = this.refMaxP, K = this.bandK, bo = this.bands();
    let cs = 0, ms = 0;
    for (let k = 1; k < NB; k++) {
      const c = M[k] - T.over * K[bo[k]] * R[k];
      ms += M[k];
      if (c > 0) { C[k] = c; cs += c; } else C[k] = 0;
    }
    const cRms = Math.sqrt(cs), share = Math.sqrt(cs / Math.max(ms, 1e-12));
    res.clean = cRms;
    let ok = false, cm = null;
    if (cRms > this.noiseFloor * 0.7 && cRms > T.cLevel * leak && share > T.cShare) {
      const q = spectrumPitch(C, sr, this.nsdf);
      res.clarity = q.clarity;
      if (q.hz > FMIN && q.hz < FMAX) {
        cm = hzToMidi(q.hz);
        const hold = now - this.lastHeard.t < 150 && Math.abs(cm - this.lastHeard.midi) < 1.5;
        ok = q.clarity > (hold ? T.cClarity - 0.1 : T.cClarity);
        if (ok && this.refPlays(cm) && cRms < T.cEcho * leak) { ok = false; this.stats.rejectedEcho++; }
      }
    }
    // one frame is not enough here: the same pitch has to show up twice in a row
    const prev = this.lastCand;
    this.lastCand = ok ? { t: now, midi: cm } : null;
    if (ok && T.twice && !(prev && now - prev.t < 120 && now >= prev.t && Math.abs(prev.midi - cm) < 1.5)) ok = false;
    if (ok) {
      // the plain reading is finer when it agrees
      if (voiced && Math.abs(midi - cm) < 0.5) cm = midi;
      this.stats.rescued++;
      this.lastUserLike = !this.refPlays(cm);
      return this.finish(res, cm, now);
    }
    if (rms > 2.5 * leak || (voiced && !echo)) { res.status = "masked"; this.stats.rejectedLevel++; }
    this.last = res;
    return res;
  }
  finish(res, midi, now) {
    if (midi != null) {
      res.midi = midi; res.status = "heard";
      this.lastHeard.t = now; this.lastHeard.midi = midi;
      this.stats.accepted++;
    }
    this.last = res;
    return res;
  }

  // The leak can never be louder than the mic itself, so quiet moments in everyday frames
  // (also while singing) put an upper limit on it. This undoes an estimate that was learned
  // too high: humming along with the count-in, echo cancellation still settling, room noise.
  trackCap(rms, now) {
    if (now - this.capT < 50 && now >= this.capT) return;
    this.capT = now;
    if (!(this.refMax > 0.02)) return;
    const i = this.capI;
    this.capS[i] = this.refMin > 1e-4 ? Math.sqrt(Math.max(0, rms * rms - this.ambient * this.ambient)) / this.refMin : 1e6;
    const quiet = this.haveSpec ? -1 : this.noiseFloor * this.noiseFloor; // below the noise floor: no spectrum taken
    for (let b = 0; b < NBAND; b++) this.capB[b][i] = this.refMinB[b] > 1e-10 ? (quiet < 0 ? this.micB[b] : quiet) / this.refMinB[b] : 1e12;
    this.capI = (i + 1) % CAP_N;
    if (this.capN < CAP_N) this.capN++;
    if (this.capN >= 40 && this.capI % 8 === 0) {
      this.capK = percentile(this.capS, this.capN, 0.15, this.scratch);
      for (let b = 0; b < NBAND; b++) this.bandCap[b] = percentile(this.capB[b], this.capN, 0.15, this.scratch);
      this.applyLeak();
    }
  }
  applyLeak() {
    this.leakK = Math.min(0.8, this.gapK, this.capK);
    for (let b = 0; b < NBAND; b++) this.bandK[b] = Math.min(this.bandGap[b], this.bandCap[b]);
  }

  // called by the game during instrumental gaps (no melody note nearby): learn the leak ratio
  learnLeak(force = false) {
    if (this.demo || !this.refAnalyser) return;
    // Skip frames that sound like the user. With no estimate yet everything is learned from:
    // an estimate that comes out too high is pulled back down by trackCap.
    if (this.lastUserLike && !force) return;
    const now = performance.now();
    if (now - this.learnT < 30 && now >= this.learnT) return;
    this.learnT = now;
    const rms = this.lastRms, ref = this.refMax, amb = this.ambient;
    const audible = rms > 2 * amb && rms >= this.noiseFloor && this.haveSpec;
    if (audible && ref > 0.02) {
      this.gapS[this.gapI] = Math.sqrt(Math.max(0, rms * rms - amb * amb)) / ref;
      const tot = this.refMaxB.reduce((a, x) => a + x, 0);
      for (let b = 0; b < NBAND; b++) {
        const r = this.refMaxB[b];
        if (r < 1e-3 * tot || r < 1e-9) continue;   // the music has nothing here right now
        const g = this.gapB[b];
        g.v[g.i] = this.micB[b] / r; g.i = (g.i + 1) % GAP_N; if (g.n < GAP_N) g.n++;
      }
    } else if (!audible && ref > 0.05 && Math.sqrt(this.refMaxB.reduce((a, x, b) => (b >= 8 ? a + x : a), 0)) > 0.04) {
      // music is clearly playing (not just bass, which small speakers drop) and the mic hears nothing: headphones
      this.gapS[this.gapI] = 0;
      for (let b = 0; b < NBAND; b++) { const g = this.gapB[b]; g.v[g.i] = 0; g.i = (g.i + 1) % GAP_N; if (g.n < GAP_N) g.n++; }
    } else return;
    this.gapI = (this.gapI + 1) % GAP_N;
    if (this.gapN < GAP_N) this.gapN++;
    if (this.gapN >= 12 && ++this.learnCount % 4 === 0) {
      this.gapK = percentile(this.gapS, this.gapN, T.pct, this.scratch);
      const known = [];
      for (let b = 0; b < NBAND; b++) {
        const g = this.gapB[b];
        if (g.n >= 8) { this.bandGap[b] = percentile(g.v, g.n, T.pctBand, this.scratch); known.push(this.bandGap[b]); } else this.bandGap[b] = -1;
      }
      known.sort((a, b) => a - b);
      const mid = known.length ? known[known.length >> 1] : this.gapK * this.gapK;
      for (let b = 0; b < NBAND; b++) if (this.bandGap[b] < 0) this.bandGap[b] = mid;
      this.applyLeak();
    }
  }
  resetLeak() {
    // New game: start measuring again (headphones today, speakers tomorrow). The last estimate is kept
    // as a starting point; the upper limit in trackCap pulls it down within seconds if the speakers are gone.
    this.gapN = 0; this.gapI = 0; this.learnCount = 0;
    for (const g of this.gapB) { g.n = 0; g.i = 0; }
    if (this.leakCalibrated && this.gapK === 0) { this.gapK = this.calK; this.bandGap.set(this.calBand); }
    this.applyLeak();
  }

  // ------------------------------------------------------------ recording (to hear yourself back)
  startRecording() {
    this.recChunks = [];
    this.recording = null;
    if (!this.stream || typeof MediaRecorder === "undefined" || this.demo) return false;
    try {
      // iPhone and iPad record MP4 (AAC), which is also what they can play back; elsewhere the browser picks
      const mp4 = IS_IOS && MediaRecorder.isTypeSupported?.("audio/mp4");
      this.recorder = new MediaRecorder(this.stream, mp4 ? { mimeType: "audio/mp4" } : undefined);
      this.recorder.ondataavailable = (e) => e.data.size && this.recChunks.push(e.data);
      // (there in one piece at the end: a single complete file is what decodes most reliably on those devices)
      if (mp4) this.recorder.start(); else this.recorder.start(1000);
      return true;
    } catch { this.recorder = null; return false; }
  }
  async stopRecording() {
    const r = this.recorder;
    if (!r) return null;
    this.recorder = null;
    if (r.state !== "inactive") {
      await new Promise((res) => {
        r.onstop = res; r.onerror = res;
        setTimeout(res, 3000);   // never leave the results screen waiting on a recorder that does not answer
        try { r.stop(); } catch { res(); }
      });
    }
    if (!this.recChunks.length) return null;
    const blob = new Blob(this.recChunks, { type: r.mimeType });
    this.recChunks = [];
    try { return await decodeAudio(this.ctx, await blob.arrayBuffer(), LITE ? { rate: LITE_VOICE_HZ, mono: true } : {}); } catch { return null; }
  }

  // speaker check: play music while the user stays quiet, measure leak ratio
  async calibrateSpeakers(player, from, seconds = 4) {
    this.useMic();
    this.gapN = 0; this.gapI = 0; this.learnCount = 0; this.gapK = 0; this.bandGap.fill(0);
    for (const g of this.gapB) { g.n = 0; g.i = 0; }
    this.capN = 0; this.capI = 0; this.capK = Infinity; this.bandCap.fill(Infinity);
    this.applyLeak();
    player.setGuide(0.3);
    player.play(from, 0.1);
    const t0 = performance.now();
    await new Promise((resolve) => {
      const step = () => {
        this.read();
        if (performance.now() - t0 > 400) this.learnLeak(true);
        if (performance.now() - t0 < seconds * 1000) requestAnimationFrame(step); else resolve();
      };
      step();
    });
    player.stop();
    this.calK = Math.min(0.8, this.gapK);
    this.calBand = Float32Array.from(this.bandGap);
    this.leakCalibrated = true;
    this.applyLeak();
    return this.calK;
  }

  // sample the room for ~0.7 s to set the level below which the mic counts as silent
  async calibrate() {
    if (!this.micAnalyser) return;
    const vals = [];
    const t0 = performance.now();
    await new Promise((resolve) => {
      const step = () => {
        this.micAnalyser.getFloatTimeDomainData(this.buf);
        vals.push(rmsOf(this.buf));
        if (performance.now() - t0 < 700) requestAnimationFrame(step); else resolve();
      };
      step();
    });
    // the quiet end of what was heard: talking or a bump during the check must not raise the bar
    vals.sort((x, y) => x - y);
    this.setAmbient(vals[Math.floor(vals.length * 0.2)] || 0.001);
  }
}
