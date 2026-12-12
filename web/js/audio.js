// Song playback: instrumental + optional guide-vocal stem, sample-accurately in sync.
import { loadKey, loadTrack } from "./vault.js";
import { shiftBuffer } from "./pitchshift.js";

const STEMS = { music: "data-1", vocals: "data-2" }; // encrypted, see vault.js

// Phones and tablets: a tab has far less memory to spare, and a decoded song is big
// (4 bytes per sample, per channel). Add ?lite=1 or ?lite=0 to the address to force it either way.
const forced = new URLSearchParams(location.search).get("lite");
export const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
export const LITE = forced != null ? forced !== "0" : IS_IOS || /Android/.test(navigator.userAgent);
const LITE_MUSIC_HZ = 32000;         // music keeps everything up to 16 kHz
export const LITE_VOICE_HZ = 24000;  // a single voice: guide vocals, the demo, your own recording

export const bufferBytes = (b) => (b ? b.length * b.numberOfChannels * 4 : 0);

// Decode compressed audio. With rate and/or mono set, the result is smaller than a plain decode:
// it is decoded at that sample rate (playback converts on the fly) and can be folded to one channel.
export async function decodeAudio(ctx, data, { rate = 0, mono = false } = {}) {
  let buf = null;
  if (rate && rate < ctx.sampleRate && window.OfflineAudioContext) {
    try { buf = await new OfflineAudioContext(1, 1, rate).decodeAudioData(data.slice(0)); } catch { buf = null; }
  }
  if (!buf) buf = await ctx.decodeAudioData(data);
  if (!mono || buf.numberOfChannels === 1) return buf;
  const out = ctx.createBuffer(1, buf.length, buf.sampleRate);
  const o = out.getChannelData(0), n = buf.numberOfChannels;
  for (let c = 0; c < n; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < d.length; i++) o[i] += d[i] / n;
  }
  return out;
}

export class Player {
  constructor(ctx) {
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.master.connect(ctx.destination);
    this.instGain = ctx.createGain();
    this.vocGain = ctx.createGain();
    // dips the music (not the guide singer) while you sing; it sits before the master, so the
    // speaker-leak filter, which listens to the master, always knows what is really playing
    this.duckGain = ctx.createGain();
    this.duckLevel = 1;
    this.instGain.connect(this.duckGain);
    this.duckGain.connect(this.master);
    this.vocGain.connect(this.master);
    this.vocTap = ctx.createGain(); // full-volume copy of the vocal stem for Guru demo analysis
    this.sources = [];
    this.playing = false;
    this.offset = 0;
    this.startedAt = 0;
    this.cache = new Map();
  }

  load(slug, onProgress) {
    // two requests for the same song (speaker check, then Start) share one download and decode
    if (this.loading?.slug === slug) return this.loading.promise;
    const promise = this._load(slug, onProgress).finally(() => { if (this.loading?.promise === promise) this.loading = null; });
    this.loading = { slug, promise };
    return promise;
  }

  async _load(slug, onProgress) {
    if (this.cache.has(slug)) { [this.inst, this.voc] = this.cache.get(slug); this.key = 0; return; }
    // let go of the previous song before decoding the next one, so two songs are never held at once
    this.stop(); this.stopPreview();
    this.cache.clear();
    this.inst = this.voc = null;
    // the tracks are stored encrypted (see vault.js): fetch, then decrypt in memory
    const key = await loadKey();
    const fetchStem = (name) => loadTrack(slug, STEMS[name], key);
    onProgress?.(0.1);
    let inst, voc;
    if (LITE) {
      // download together, decode one after the other (lower peak memory)
      const files = [fetchStem("music"), fetchStem("vocals")];
      files[1].catch(() => {});
      inst = await decodeAudio(this.ctx, await files[0], { rate: LITE_MUSIC_HZ });
      onProgress?.(0.6);
      voc = await decodeAudio(this.ctx, await files[1], { rate: LITE_VOICE_HZ, mono: true });
    } else {
      [inst, voc] = await Promise.all([
        fetchStem("music").then((d) => decodeAudio(this.ctx, d)),
        fetchStem("vocals").then((d) => decodeAudio(this.ctx, d)),
      ]);
    }
    onProgress?.(1);
    this.inst = inst; this.voc = voc; this.key = 0;
    this.cache.set(slug, [inst, voc]);
    this.slug = slug;
  }

  // play the loaded song in another key (semitones from the original); the original stays in the cache
  async setKey(semitones) {
    if ((this.key || 0) === semitones || !this.cache.has(this.slug)) return;
    const [inst, voc] = this.cache.get(this.slug);
    this.inst = this.voc = null;   // let the previous shifted copy go first
    if (semitones) { this.inst = await shiftBuffer(inst, semitones); this.voc = await shiftBuffer(voc, semitones); }
    else { this.inst = inst; this.voc = voc; }
    this.key = semitones;
  }

  // decoded size of the loaded song in bytes (for checking memory use)
  get memory() { return bufferBytes(this.inst) + bufferBytes(this.voc); }

  get duration() { return this.inst ? this.inst.duration : 0; }

  // music level while singing: quick to dip, slower to come back so it does not pump between words
  duck(level, now = false) {
    if (level === this.duckLevel && !now) return;
    const t = this.ctx.currentTime, g = this.duckGain.gain;
    g.cancelScheduledValues(t);
    if (now) g.setValueAtTime(level, t);
    else { g.setValueAtTime(g.value, t); g.setTargetAtTime(level, t, level < this.duckLevel ? 0.06 : 0.25); }
    this.duckLevel = level;
  }

  setGuide(v) { this.vocGain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.05); }

  // start so that song time == from at (now + delay). Works for negative from (count-in).
  play(from = this.offset, delay = 0) {
    this.stop(false);
    this.master.gain.cancelScheduledValues(this.ctx.currentTime);
    this.master.gain.setValueAtTime(1, this.ctx.currentTime);
    this.duck(1, true);
    const zeroAt = this.ctx.currentTime + delay - from; // ctx time when song time is 0
    const when = Math.max(this.ctx.currentTime + delay, zeroAt);
    const off = Math.max(0, from);
    for (const [buf, g] of [[this.inst, this.instGain], [this.voc, this.vocGain]]) {
      const s = this.ctx.createBufferSource();
      s.buffer = buf; s.connect(g);
      if (buf === this.voc) s.connect(this.vocTap);
      s.start(when, off);
      this.sources.push(s);
    }
    this.startedAt = zeroAt;
    this.offset = from;
    this.playing = true;
  }

  fadeOut(sec = 1.5) {
    const t = this.ctx.currentTime;
    this.master.gain.cancelScheduledValues(t);
    this.master.gain.setValueAtTime(this.master.gain.value, t);
    this.master.gain.linearRampToValueAtTime(0, t + sec);
  }

  // play a slice of an arbitrary buffer (e.g. your recorded voice) plus optional song stems
  async preview(segments, from, to) {
    this.stopPreview();
    const t = this.ctx.currentTime + 0.05;
    this.previewSrc = segments.map(({ buf, offset, gain }) => {
      const s = this.ctx.createBufferSource(), g = this.ctx.createGain();
      s.buffer = buf; g.gain.value = gain; s.connect(g); g.connect(this.ctx.destination);
      s.start(t, Math.max(0, from + offset), Math.max(0.1, to - from));
      return s;
    });
    return new Promise((r) => { this.previewSrc[0].onended = r; });
  }
  stopPreview() { (this.previewSrc || []).forEach((s) => { try { s.stop(); } catch {} }); this.previewSrc = []; }

  // A short stretch of the loaded song in another key (the chorus preview), without re-pitching the
  // whole song: only what will play is shifted, in pieces, so the first one sounds within a moment
  // and the rest is ready long before it is needed. alive() says whether it is still wanted.
  async playInKey(semitones, from, sec, alive = () => true) {
    const orig = this.cache.get(this.slug);
    if (!orig) return false;
    this.stop(false);
    const pad = 0.12;   // each piece is shifted with a little extra on both sides, then trimmed: no clicks at the joins
    const piece = async (buf, t0, t1) => {
      const sr = buf.sampleRate, C = buf.numberOfChannels;
      const a = Math.max(0, Math.round((t0 - pad) * sr)), b = Math.min(buf.length, Math.round((t1 + pad) * sr));
      const s0 = Math.round(t0 * sr) - a, n = Math.max(1, Math.min(b - a - s0, Math.round((t1 - t0) * sr)));
      if (b - a <= 0) return null;
      const src = this.ctx.createBuffer(C, b - a, sr);
      for (let c = 0; c < C; c++) src.copyToChannel(buf.getChannelData(c).subarray(a, b), c);
      const sh = await shiftBuffer(src, semitones);
      const out = this.ctx.createBuffer(C, n, sr);
      for (let c = 0; c < C; c++) out.copyToChannel(sh.getChannelData(c).subarray(s0, s0 + n), c);
      return out;
    };
    const end = Math.min(from + sec, orig[0].duration);
    const cuts = [from, Math.min(end, from + 1.5), Math.min(end, from + 6), end].filter((t, i, a) => i === 0 || t > a[i - 1]);   // a tiny first piece: sound sooner
    let startAt = null;
    for (let i = 0; i + 1 < cuts.length; i++) {
      const [t0, t1] = [cuts[i], cuts[i + 1]];
      const [inst, voc] = await Promise.all([piece(orig[0], t0, t1), piece(orig[1], t0, t1)]);
      if (!alive()) return false;
      if (startAt == null) {
        startAt = this.ctx.currentTime + 0.03;
        this.startedAt = startAt - from; this.offset = from; this.playing = true;
      }
      const when = Math.max(this.ctx.currentTime, startAt + (t0 - from));
      for (const [buf, g] of [[inst, this.instGain], [voc, this.vocGain]]) {
        if (!buf) continue;
        const s = this.ctx.createBufferSource();
        s.buffer = buf; s.connect(g);
        if (g === this.vocGain) s.connect(this.vocTap);
        s.start(when);
        this.sources.push(s);
      }
    }
    return true;
  }

  // current song time (can be negative during the lead-in delay)
  get time() {
    if (!this.playing) return this.offset;
    return this.ctx.currentTime - this.startedAt;
  }

  pause() {
    if (!this.playing) return;
    this.offset = this.time;
    this.stop(false);
  }

  stop(reset = true) {
    for (const s of this.sources) { try { s.stop(); } catch {} s.disconnect(); }
    this.sources = [];
    this.playing = false;
    if (reset) this.offset = 0;
  }

  // Tanpura-style drone on Sa (with Pa) for the count-in: sets the key in your ear,
  // and gives the speaker-leak filter a known signal to measure before singing starts.
  drone(tonicMidi, seconds) {
    const t0 = this.ctx.currentTime + 0.05;
    let sa = tonicMidi % 12 + 48; // Sa in the 3rd octave
    const hz = (m) => 440 * Math.pow(2, (m - 69) / 12);
    const cycle = [sa - 5, sa + 0, sa + 0, sa - 12]; // Pa(low), Sa, Sa, Sa(low)
    const step = 0.55;
    const out = this.ctx.createGain();
    out.gain.value = 0.22;
    const lp = this.ctx.createBiquadFilter();
    lp.type = "lowpass"; lp.frequency.value = 2400; lp.Q.value = 0.7;
    out.connect(lp); lp.connect(this.master);
    this.stopDrone();
    this.droneOut = lp;   // kept so a skip can silence it
    for (let k = 0, t = t0; t < t0 + seconds - 0.2; k++, t += step) {
      const f = hz(cycle[k % 4]);
      for (const [mult, amp] of [[1, 0.5], [2, 0.3], [3, 0.18], [4, 0.1], [5, 0.06]]) {
        const o = this.ctx.createOscillator(), g = this.ctx.createGain();
        o.type = "sine"; o.frequency.value = f * mult * (1 + (Math.random() - 0.5) * 0.0015);
        const end = Math.min(t0 + seconds, t + step * 4);
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(amp, t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.001, end);
        o.connect(g); g.connect(out); o.start(t); o.stop(end + 0.05);
      }
    }
  }

  stopDrone() {
    if (!this.droneOut) return;
    try { this.droneOut.disconnect(); } catch {}
    this.droneOut = null;
  }

  // applause for the finale, synthesised: many short noise claps that swell and fade
  // (level 0..1: a better score brings a bigger crowd). Goes straight out, past the music fade.
  applause(level = 0.7, sec = 2.2) {
    const ctx = this.ctx, sr = ctx.sampleRate, n = Math.round(sr * sec);
    const buf = ctx.createBuffer(1, n, sr), d = buf.getChannelData(0);
    const rate = 40 + 160 * level;                      // claps per second at the peak
    const swell = (t) => Math.min(1, t / 0.3) * Math.min(1, (sec - t) / 1.1);
    for (let t = Math.random() * 0.02; t < sec - 0.05; t += -Math.log(1 - Math.random()) / rate) {
      if (Math.random() > swell(t)) continue;         // fewer claps as it swells in and dies away
      const i0 = Math.floor(t * sr), len = Math.floor(sr * (0.01 + Math.random() * 0.012));
      const amp = 0.25 + Math.random() * 0.75, tau = len / 4;
      let lp = 0;
      const k = 0.35 + Math.random() * 0.4;            // each hand a slightly different colour
      for (let j = 0; j < len && i0 + j < n; j++) {
        lp += k * (Math.random() * 2 - 1 - lp);
        d[i0 + j] += lp * amp * Math.exp(-j / tau);
      }
    }
    let pk = 0;
    for (let i = 0; i < n; i++) pk = Math.max(pk, Math.abs(d[i]));
    if (pk > 0.9) for (let i = 0; i < n; i++) d[i] *= 0.9 / pk;   // no clipping where claps pile up
    const src = ctx.createBufferSource(), bp = ctx.createBiquadFilter(), g = ctx.createGain();
    src.buffer = buf;
    bp.type = "bandpass"; bp.frequency.value = 1600; bp.Q.value = 0.6;
    g.gain.value = 0.5 + 0.3 * level;
    src.connect(bp); bp.connect(g); g.connect(ctx.destination);
    src.start(ctx.currentTime + 0.05);
    this.applauseSrc = src;
  }

  // a short bell (manjira-like) for feedback moments
  ting(freq = 1320, vol = 0.12) {
    const t = this.ctx.currentTime;
    for (const [f, v, d] of [[freq, vol, 1.2], [freq * 2.76, vol * 0.4, 0.6], [freq * 5.4, vol * 0.15, 0.3]]) {
      const o = this.ctx.createOscillator(), g = this.ctx.createGain();
      o.type = "sine"; o.frequency.value = f;
      g.gain.setValueAtTime(v, t); g.gain.exponentialRampToValueAtTime(0.0001, t + d);
      o.connect(g); g.connect(this.master); o.start(t); o.stop(t + d);
    }
  }
}
