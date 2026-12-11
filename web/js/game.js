// Gameplay: scoring engine + canvas lane renderer (notes, your voice, scrolling lyrics).
// Also runs Practice mode (listen to a line, then loop it yourself).
import { SARGAM, SHUDDH, DIFFICULTY, clamp, foldTo, fmtInt, fmtTime, pctColor } from "./util.js";
import { LITE } from "./audio.js";

export const RATINGS = [
  { min: 0.9, text: "Perfect!", hi: "kya baat hai", color: "#8ff0e4", bonus: 300 },
  { min: 0.75, text: "Great!", hi: "wah wah", color: "#4cc38a", bonus: 150 },
  { min: 0.55, text: "Good", hi: "bahut accha", color: "#4a9d97", bonus: 60 },
  { min: 0.35, text: "OK", hi: "theek hai", color: "#ffb627", bonus: 0 },
  { min: -1, text: "Try again", hi: "phir se", color: "#ff6b5a", bonus: 0 },
];
export const ratingFor = (s) => RATINGS.find((r) => s >= r.min);

const ORNAMENT = { easy: 0.16, medium: 0.11, expert: 0 }; // notes shorter than this merge into a neighbour
const LYRIC_PX = [28, 34, 40];
const GRID_FONT = "600 14px Poppins, sans-serif", GRID_FONT_SA = "700 14px Poppins, sans-serif";
// while you sing, the music dips by this much (about 4.5 dB): you hear yourself, the song stays there
const DUCK_LEVEL = 0.6;
const DUCK_HOLD = 0.35;   // seconds of silence before the music comes back up
const MAX_PARTICLES = LITE ? 60 : 220;   // phones: fewer sparks to draw every frame
const SPARK_CHANCE = LITE ? 0.2 : 0.5;   // per frame of in-tune singing
const TRAIL = Array.from({ length: 10 }, (_, k) => `rgba(255,255,255,${k / 10})`);   // voice trail fade steps

export class Game {
  constructor({ song, opts, player, mic, els, onEnd, onFail, onSpeakers, onPracticeResult }) {
    Object.assign(this, { song, opts, player, mic, els, onEnd, onFail, onSpeakers, onPracticeResult });
    this.diff = DIFFICULTY[opts.difficulty];
    this.canvas = els.canvas;
    this.cx = this.canvas.getContext("2d");
    this.particles = [];
    this.initCrowd();
    this.running = false;
    this.practice = opts.practiceLine != null;
    this.t0 = opts.from || 0;   // where the song (or the 1-minute snippet) starts
    this.setup();
  }

  // ------------------------------------------------------------------ data prep
  setup() {
    const s = this.song;
    this.tonic = s.tonic;
    this.tuning = s.tuning || 0;
    this.contour = s.contour.values;
    this.cHop = s.contour.hop;
    this.notes = mergeOrnaments(s.notes, ORNAMENT[this.opts.difficulty] || 0)
      .map((n, i) => ({ ...n, i, w: 0, c: 0, vw: 0, vc: 0, voiced: 0, errs: [], track: [], done: false, score: null, line: -1 }));
    this.lines = s.lines.map((l, i) => ({ ...l, i, notes: [], score: null, done: false, words: l.words?.map((w) => ({ ...w })) }));
    // English translation per line, when this song has one (a line already in English gets none)
    const tr = s.translation || {};
    const same = (a, b) => a.toLowerCase().replace(/[^a-z]/g, "") === b.toLowerCase().replace(/[^a-z]/g, "");
    const allLines = this.lines;
    for (const L of allLines) { const en = !L.alaap && tr[L.text]; L.en = en && !same(en, L.text) ? en : null; }
    // a word-by-word gloss (one English entry per sung word, "" = covered by the entry before) lets
    // the English move with the Hindi: each phrase sits under its word and lights up as it is sung
    const tw = s.translationWords || {};
    for (const L of allLines) {
      const g = L.en && tw[L.text];
      L.enChunks = null;
      if (!g || g.length !== L.words?.length || !g[0]) continue;
      L.enChunks = [];
      g.forEach((txt, k) => {
        if (txt) L.enChunks.push({ text: txt, k0: k, k1: k });
        else L.enChunks[L.enChunks.length - 1].k1 = k;
      });
    }
    this.hasTranslation = allLines.some((L) => L.en);
    // assign notes to the line that overlaps them most
    for (const n of this.notes) {
      let best = -1, bestOv = -1;
      for (let k = 0; k < this.lines.length; k++) {
        const L = this.lines[k];
        if (L.t0 > n.t1 + 1.5) break;
        const ov = Math.min(n.t1, L.t1 + 0.3) - Math.max(n.t0, L.t0 - 0.3);
        if (ov > bestOv) { bestOv = ov; best = k; }
      }
      if (best >= 0 && bestOv > -0.8) { n.line = best; this.lines[best].notes.push(n); }
    }
    Object.assign(this, this.buildRibbon(this.notes, this.contour, this.lines));
    this.lastSungT = this.lines.reduce((m, L) => Math.max(m, L.notes.length ? L.notes[L.notes.length - 1].t1 : 0), 0);

    this.score = 0;
    this.accW = 0; this.accC = 0;   // running accuracy: seconds of melody scored, and in-tune credit for them
    this.streak = 0; this.maxStreak = 0;
    this.combo = 0; this.maxCombo = 0;
    this.mehfil = 0.55; this.mehfilHist = [];
    this.trace = [];
    this.ni = 0; this.li = 0;
    this.lastEval = null;
    this.freezeUntil = -Infinity;
    this.silentFor = 0;
    this.lastRead = [];
    this.current = { credit: 0, user: null, target: null };
    this.failed = false;
    this.finished = false;
    this.hintState = { msg: "", since: 0 };
    this.micState = { status: "", since: 0 };
    this.speakersHandled = false;
    if (this.practice) this.setPracticeLine(this.opts.practiceLine);
  }

  // ------------------------------------------------------------------ timing helpers
  get latency() { return (this.opts.latency || 0) / 1000; }
  // scoring clock: when the sound you are singing now left the speakers (mic delay compensated)
  evalTime() { return this.player.time - this.latency; }
  // display clock: what you are hearing right now
  viewTime() {
    const c = this.player.ctx;
    const out = clamp((c.outputLatency || 0) + (c.baseLatency || 0), 0, 0.3);
    return this.player.time - out;
  }
  // the key changed mid-song (from the pause menu): every target pitch moves by d semitones;
  // what was already sung and scored stays as it is
  retune(d) {
    if (!d) return;
    const k = (v) => (v == null ? v : v + d);
    this.song = { ...this.song, tonic: (((this.song.tonic + d) % 12) + 12) % 12,
      range: Array.isArray(this.song.range) ? this.song.range.map(k) : this.song.range };
    this.tonic = this.song.tonic;
    for (const n of this.notes) { n.p += d; n.pf += d; }
    this.contour = this.contour.map(k);
    Object.assign(this, this.buildRibbon(this.notes, this.contour, this.lines));
    this.tlo = k(this.tlo); this.thi = k(this.thi); this.vlo = k(this.vlo); this.vhi = k(this.vhi);
    this.lastRef = k(this.lastRef);
    if (this.current) this.current.target = k(this.current.target);
  }

  targetAt(t) {
    const v = this.contour[Math.round(t / this.cHop)];
    return v == null ? null : v;
  }

  // ------------------------------------------------------------------ lifecycle
  start(lead = 3) {
    this.resize();
    this.running = true;
    this.mic.resetLeak();
    if (this.practice) this.startPracticeLoop();
    else {
      this.player.play(this.t0 - lead, 0);   // (a snippet starts part-way into the song)
      this.player.drone(this.tonic, lead);
      this.countdown(lead);
      this.recording = this.mic.startRecording();
      this.recSongT0 = this.player.time;
    }
    this.loop();
  }

  countdown(sec) {
    const el = this.els.countdown;
    const words = Array.from({ length: sec }, (_, k) => sec - k);
    let i = 0;
    const tick = () => {
      if (i >= words.length || !this.running) { el.innerHTML = ""; return; }
      el.innerHTML = `<div class="cd">${words[i]}</div>`;
      i++;
      this._cd = setTimeout(tick, 1000);
    };
    clearTimeout(this._cd);
    tick();
  }

  pause() {
    if (!this.running) return;
    this.running = false;
    this.player.pause();
    this.player.duck(1);
    cancelAnimationFrame(this.raf);
    clearTimeout(this._cd); this.els.countdown.innerHTML = "";
    clearTimeout(this._loopT);
  }

  resume() {
    if (this.running || this.finished) return;
    this.running = true;
    if (this.practice) this.startPracticeLoop();
    else {
      const off = this.player.offset;
      if (off < this.t0) this.player.play(off, 0.2);  // paused during the count-in
      else {
        // replay the last 2 s so you can find your place; scoring resumes where you paused
        this.freezeUntil = off;
        this.player.play(Math.max(0, off - 2), 0.15);
      }
    }
    this.loop();
  }

  destroy() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    clearTimeout(this._cd); clearTimeout(this._loopT);
    this.player.stop();
    this.player.duck(1);
    this.mic.stopRecording();
    this.els.countdown.innerHTML = "";
  }

  // skip an instrumental stretch: jump to 2 s before the next sung note
  skipGap() {
    const g = this.gapInfo;
    if (!g || this.practice || !this.running) return;
    const target = g.next - 2;
    // skipped during the count-in: the countdown and the drone stop too
    clearTimeout(this._cd); this.els.countdown.innerHTML = "";
    this.player.stopDrone();
    for (const n of this.notes) if (!n.done && n.t1 <= target) { n.done = true; n.score = null; n.w = 0; n.skipped = true; }
    this.lastEval = null;
    this.player.play(target, 0.05);
  }

  // ------------------------------------------------------------------ main loop
  loop = () => {
    if (!this.running) return;
    const tEval = this.evalTime();
    const r = this.mic.read();
    this.lastRead.push(r.midi);
    if (this.lastRead.length > 3) this.lastRead.shift();
    const vals = this.lastRead.filter((x) => x != null);
    let user = null;
    if (r.midi != null && vals.length >= 2) { vals.sort((a, b) => a - b); user = vals[Math.floor(vals.length / 2)]; }
    this.step(tEval, user);
    this.duckTick(user);
    if (this.practice) this.practiceTick(tEval);
    this.updateMicPill(tEval, r);
    const tView = this.viewTime();
    this.render(tView, tView - tEval);
    this.updateHud(tView);
    if (!this.practice && !this.finished) {
      if (tEval > this.player.duration - 0.05) { this.finish(); return; }
      // the last line is sung: wrap up shortly after (the outro is not scored)
      if (this.lastSungT > 0 && tEval > this.lastSungT + 1.2 && this.li >= this.lines.length) { this.finish(true); return; }
    }
    this.raf = requestAnimationFrame(this.loop);
  };

  step(t, user) {
    let dt = this.lastEval == null ? 0 : t - this.lastEval;
    if (dt < 0 || dt > 0.1) dt = 0;
    this.lastEval = t;
    const frozen = t < this.freezeUntil;          // replaying after a pause
    if (frozen) dt = 0;
    if (t > this.t0 - 0.5 && !frozen) this.trace.push({ t, m: user });
    if (this.trace.length > 90000) this.trace.splice(0, 10000);

    // speaker leak: learn during the count-in drone and instrumental gaps
    if (t < this.t0 - 0.4 && !this.practice) this.mic.learnLeak();
    // (the count-in can be too soft or too bassy for small speakers, so keep checking after it)
    if (!this.speakersHandled && t > this.t0 && !this.practice && !this.opts.demo) {
      if (this.mic.leakK <= 0.05) this.speakersSince = null;
      else if (this.speakersSince == null) this.speakersSince = t;
      else if (t - this.speakersSince > 1.5 || t < this.speakersSince) {   // steady, not a blip
        this.speakersHandled = true;
        this.onSpeakers?.(this.mic.leakK);
      }
    }

    while (this.ni < this.notes.length && this.notes[this.ni].t1 <= t) {
      this.finalizeNote(this.notes[this.ni]);
      this.ni++;
    }
    const n = this.ni < this.notes.length && this.notes[this.ni].t0 <= t ? this.notes[this.ni] : null;
    const nx = this.notes[this.ni], pv = this.notes[this.ni - 1];
    if (!n && t > 0.3 && (!nx || nx.t0 - t > 0.6) && (!pv || t - pv.t1 > 0.6)) this.mic.learnLeak();
    // (also during the count-in: a song that opens with a long instrumental can be skipped straight away)
    this.gapInfo = !n && nx && nx.t0 - t > 6 ? { next: nx.t0, left: nx.t0 - t } : null;

    this.current = { credit: 0, user, target: null, note: n };
    if (n && !n.done && !frozen && (!this.practice || (n.line === this.prLine && !this.prListen))) {
      const tc = this.targetAt(t);
      const target = tc != null ? tc : n.pf;
      this.current.target = target;
      let credit = 0, signed = null;
      if (user != null) {
        const e1 = foldTo(user, target) - target;
        const e2 = foldTo(user, n.pf) - n.pf;
        const e = Math.min(Math.abs(e1), Math.abs(e2));
        signed = Math.abs(e1) <= Math.abs(e2) ? e1 : e2;
        const { full, zero } = this.diff;
        credit = e <= full ? 1 : e >= zero ? 0 : 1 - (e - full) / (zero - full);
      }
      const inGrace = t - n.t0 < this.diff.grace;
      if (!(inGrace && credit < 0.5)) { n.w += dt; n.c += credit * dt; }
      if (user != null) {
        n.voiced += dt;
        if (!inGrace) { n.vw += dt; n.vc += credit * dt; }
        if (Math.abs(signed) < 1.5) n.errs.push(signed);
        n.track.push([t, user]);
      }
      this.current.credit = credit;
      this.current.signed = signed;
      if (!this.practice) this.score += credit * dt * 120;
      if (credit > 0.75 && Math.random() < SPARK_CHANCE) this.spark(credit);
      this.silentFor = user == null ? this.silentFor + dt : 0;
      this.hint(t, n, user, signed, credit);
    } else {
      this.silentFor = 0;
      this.hint(t, null);
      if (n) this.current.target = this.targetAt(t) ?? n.pf;
    }
    while (this.li < this.lines.length) {
      const L = this.lines[this.li];
      const last = L.notes.length ? L.notes[L.notes.length - 1].t1 : L.t1;
      if (t > Math.max(L.t1, last) + 0.05) {
        if (!this.practice) this.finalizeLine(L);
        this.li++;
      } else break;
    }
  }

  // hints change at most every 450 ms so they can actually be read
  hint(t, n, user, signed, credit) {
    let msg = "", col = "";
    if (this.diff.hints && n && t - n.t0 > 0.15) {
      if (user == null && this.silentFor > 0.4) { msg = "Keep singing"; col = "#b8ccc8"; }
    }
    const h = this.hintState, now = performance.now();
    if (msg === h.msg || now - h.since < 450) return;
    h.msg = msg; h.since = now;
    const el = this.els.hint;
    if (msg) { el.textContent = msg; el.style.color = col; el.classList.add("show"); }
    else el.classList.remove("show");
  }

  updateMicPill(t, r) {
    if (this.opts.demo) return;
    let st = r.status === "heard" ? "heard" : r.status === "masked" ? "masked" : "silent";
    const m = this.micState, now = performance.now();
    if (st === m.status || now - m.since < 350) return;
    m.status = st; m.since = now;
    const el = this.els.micPill;
    el.dataset.s = st;
    el.textContent = st === "heard" ? "Hearing you" : st === "masked" ? "Sing louder than the music" : "Listening";
  }

  // Running accuracy: of all the melody so far, the share sung in tune (time weighted, the same
  // credit that scores each note and line). Wordless (alaap) lines are a bonus: they count only if you sang them.
  countsForAccuracy(n) { return n.w > 0.01 && !(this.lines[n.line]?.alaap && n.voiced <= 0); }
  accuracy() {
    let w = this.accW, c = this.accC;
    const n = this.current.note;
    if (n && !n.done && this.countsForAccuracy(n)) { w += n.w; c += n.c; }
    return w >= 0.5 ? c / w : null;   // half a second of melody before showing a number
  }

  // Music dips a little while you sing, and comes back up after a short silence.
  duckTick(user) {
    if (!this.opts.duck || this.opts.demo) return;
    const now = this.player.ctx.currentTime;
    if (user != null && !(this.practice && this.prListen)) this.voiceAt = now;
    this.player.duck(now - (this.voiceAt ?? -1e9) < DUCK_HOLD ? DUCK_LEVEL : 1);
  }

  noteScore(n) {
    if (n.w <= 0.01) return n.t1 - n.t0 < 0.2 ? null : 0;
    let s = n.c / n.w;
    if (n.t1 - n.t0 < 0.15) s = Math.min(1, s * 1.4);
    return s;
  }

  finalizeNote(n) {
    if (n.done) return;
    n.done = true;
    n.score = this.noteScore(n);
    if (this.practice || n.score == null) return;
    if (this.countsForAccuracy(n)) { this.accW += n.w; this.accC += n.c; }
    if (n.score >= 0.7) {
      this.combo++; this.maxCombo = Math.max(this.maxCombo, this.combo);
      if (n.t1 - n.t0 > 0.25) this.burst(this.nowX(), this.y(n.p + this.tuning), 8, ["#d9fbf6", "#5fd6c9"], 0.5);
    } else if (n.t1 - n.t0 > 0.2) this.combo = 0;
  }

  lineScore(L) {
    let w = 0, s = 0;
    for (const n of L.notes) {
      const sc = n.score ?? (n.skipped ? null : this.noteScore(n));
      if (sc == null) continue;
      const d = n.t1 - n.t0;
      w += d; s += sc * d;
    }
    return w > 0 ? s / w : null;
  }

  finalizeLine(L) {
    if (L.done) return;
    L.done = true;
    L.notes.forEach((n) => this.finalizeNote(n));
    const s = this.lineScore(L);
    L.score = s;
    if (s == null) return;
    const R = ratingFor(s);
    if (L.alaap) {
      // wordless lines are a bonus: reward a good one, never punish skipping it
      if (s >= 0.55) { this.score += R.bonus; this.popRating(R); }
      return;
    }
    this.score += R.bonus;
    this.recent = this.recent == null ? s : this.recent + (s - this.recent) * 0.35;   // the last few lines, for the crowd's mood
    if (s >= 0.6) this.streak++;
    else if (s < 0.4) this.streak = 0;
    this.maxStreak = Math.max(this.maxStreak, this.streak);
    this.mehfil = clamp(this.mehfil + (s - 0.3) * 0.45, 0, 1);
    this.mehfilHist.push({ t: L.t1, m: this.mehfil });
    this.popRating(R);
    if (s >= 0.5) this.cheerAt = performance.now();   // the crowd jumps for a good line
    if (s >= 0.9) this.burst(this.nowX(), this.laneBottom() * 0.35, 40, ["#5fd6c9", "#3fc1b5", "#1f8f86", "#8ff0e4"]);
    if (s >= 0.75) this.player.ting(s >= 0.9 ? 1568 : 1320, 0.08);
    const canFail = this.diff.fail && !this.opts.nofail;
    if (canFail && this.mehfil <= 0.001 && !this.failed) {
      this.failed = true;
      this.pause();
      this.onFail?.();
    }
  }

  popRating(R) {
    const el = this.els.rating;
    el.innerHTML = R.text;
    el.style.color = R.color;
    el.style.left = `${this.nowX() + 40}px`;
    el.classList.remove("show"); void el.offsetWidth; el.classList.add("show");
  }

  async finish(fade = false) {
    if (this.finished) return;
    this.finished = true;
    const reached = this.lastEval ?? 0;
    this.endedEarly = reached < this.lastSungT - 1;
    for (; this.ni < this.notes.length; this.ni++) {
      const n = this.notes[this.ni];
      if (n.t0 < reached) this.finalizeNote(n); else { n.done = true; n.score = null; n.w = 0; }
    }
    for (; this.li < this.lines.length; this.li++) {
      const L = this.lines[this.li];
      // a line you were cut off in the middle of is not judged: only lines you got to the end of count
      const end = L.notes.length ? Math.max(L.t1, L.notes[L.notes.length - 1].t1) : L.t1;
      if (end <= reached + 0.3) this.finalizeLine(L); else { L.done = true; L.score = null; }
    }
    this.running = false;
    cancelAnimationFrame(this.raf);
    if (fade) this.player.fadeOut(1.4);
    // a short finale: the lane dims and the Overall score pops up while the music fades
    const stage = this.els.countdown.parentElement, acc = this.accuracy();
    if (!this.endedEarly && acc != null) {
      this.els.countdown.innerHTML = `<div class="cd fin" style="color:${pctColor(acc)}"><small>Overall score</small>${Math.round(acc * 100)}</div>`;
      stage.classList.add("ending");
      this.player.applause(clamp((acc - 0.4) / 0.55, 0.15, 1));
    }
    this.recordingBuf = await this.mic.stopRecording();
    setTimeout(() => {
      this.player.stop();
      this.els.countdown.innerHTML = ""; stage.classList.remove("ending");
      this.onEnd?.(this);
    }, fade ? 1600 : this.endedEarly || acc == null ? 600 : 1300);
  }

  // ------------------------------------------------------------------ Practice mode
  setPracticeLine(i) {
    i = clamp(i, 0, this.lines.length - 1);
    this.prLine = i;
    this.prLoops = 0;
    this.prBest = null;
    this.prListen = true; // first pass: just listen to the original
    const L = this.lines[i];
    this.prFrom = Math.max(0, L.t0 - 2.2);
    this.prTo = Math.min(this.player.duration || 1e9, Math.max(L.t1, L.notes.length ? L.notes[L.notes.length - 1].t1 : 0) + 0.7);
    this.els.prLineNo.textContent = `Line ${i + 1} of ${this.lines.length}`;
    this.els.prLast.textContent = "";
  }

  resetLineState(L) {
    for (const n of L.notes) Object.assign(n, { w: 0, c: 0, vw: 0, vc: 0, voiced: 0, errs: [], done: false, score: null, track: [] });
    L.done = false; L.score = null;
  }

  startPracticeLoop() {
    const L = this.lines[this.prLine];
    this.resetLineState(L);
    this.ni = this.notes.findIndex((n) => n.t1 > this.prFrom);
    if (this.ni < 0) this.ni = this.notes.length;
    this.li = this.prLine;
    this.lastEval = null;
    this.trace = [];
    this.player.setGuide(this.prListen ? 1 : this.opts.practiceGuide ?? 0.35);
    this.els.prMode.textContent = this.prListen ? "Listen first" : "Your turn";
    this.els.prMode.dataset.mode = this.prListen ? "listen" : "sing";
    // a big cue at the start of each pass, so it is obvious when to listen and when to sing
    if (this.prLoops === 0) this.els.countdown.innerHTML = `<div class="cd cue" data-mode="${this.prListen ? "listen" : "sing"}">${this.prListen ? "Listen" : "Your turn"}<small>${this.prListen ? "suno" : "ab aap"}</small></div>`;
    else this.els.countdown.innerHTML = "";
    this.player.play(this.prFrom, 0.6);
    this.prChecking = true;
  }

  practiceTick(t) {
    if (!this.prChecking || t < this.prTo) return;
    this.prChecking = false;
    const L = this.lines[this.prLine];
    if (this.prListen) {
      this.prListen = false;
    } else {
      L.notes.forEach((n) => this.finalizeNote(n));
      const s = this.lineScore(L);
      this.prLoops++;
      if (s != null) {
        this.prBest = Math.max(this.prBest ?? 0, s);
        this.popRating(ratingFor(s), false);
        this.els.prLast.textContent = `Last ${Math.round(s * 100)}  ·  Best ${Math.round(this.prBest * 100)}  ·  Try ${this.prLoops}`;
        if (s >= 0.75) this.player.ting(1320, 0.08);
        this.onPracticeResult?.(this.prLine, s);
      }
    }
    this.player.pause();
    this._loopT = setTimeout(() => { if (this.running) this.startPracticeLoop(); }, 900);
  }

  // ------------------------------------------------------------------ layout
  resize() {
    const r = this.canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.W = r.width; this.H = r.height;
    this.canvas.width = Math.round(r.width * dpr);
    this.canvas.height = Math.round(r.height * dpr);
    this.cx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.lyricPx = LYRIC_PX[this.opts.lyricSize ?? 1] * (this.W < 600 || this.H < 360 ? 0.8 : 1);   // phones, upright or sideways
    this.els.stage.style.setProperty("--lane-bottom", `${this.laneBottom()}px`);   // lets the page place controls around the lyric band
    this.layoutLyrics();
  }
  lyricFont(bold, scale = 1) { return `${bold ? 700 : 600} ${Math.round(this.lyricPx * scale)}px Poppins, sans-serif`; }
  // the lyric band sits right under the lane, about two thirds of the way down, with
  // open space below it (lyrics at eye level rather than at the bottom edge)
  bandH() { return Math.round(this.lyricPx * 2.3) + (this.showEn() ? Math.round(this.enPx() * 1.7) : 0); }
  // the translation row: off by default, only when the song has a translation
  showEn() { return !!this.opts.translate && this.hasTranslation; }
  enPx() { return Math.max(13, Math.round(this.lyricPx * 0.5)); }
  setLyricsOnly(on) {
    this.opts.lyricsOnly = on;
    if (!this.running) this.render(this.viewTime(), this.viewTime() - this.evalTime());
  }
  setTranslate(on) {
    this.opts.translate = on;
    this.resize();
    if (!this.running) this.render(this.viewTime(), this.viewTime() - this.evalTime());   // paused: show the change now
  }
  // (a phone has no height to waste, upright or sideways: there the lane gets more of it)
  laneBottom() {
    // (a phone held upright: the notes get about 60% of the height, so the whole melody is easy to take in)
    const share = this.H > this.W * 1.2 ? 0.6 : this.H < 360 ? 0.8 : 0.66;
    return Math.round(Math.max(this.H * 0.45, Math.min(this.H * share, this.H - this.bandH() - 12)));
  }
  nowX() { return Math.max(70, this.W * 0.22); }
  y(m) {
    // practice mode keeps a strip free above the lyrics for its controls
    // (on a phone held sideways those controls run along the top instead)
    const side = this.practice && this.H < 360 && this.W >= 560;
    const top = side ? 60 : 24, bot = this.laneBottom() - (this.practice && !side ? 72 : 14);
    return bot - ((m - this.vlo) / (this.vhi - this.vlo)) * (bot - top);
  }
  x(t, now) { return this.nowX() + (t - now) * this.pps; }

  // Every word is pinned to the moment it is sung (its left edge crosses the singing line
  // exactly at its start time). Dense lines get a slightly smaller font instead of
  // shifting words; pushing is only a last resort and never accumulates across lines.
  layoutLyrics() {
    this.pps = 200 * clamp(this.W / 1200, 0.7, 1.2);
    this.layoutTrack(this.lines);
  }
  layoutTrack(lines) {
    const cx = this.cx;
    let lineEnd = -Infinity;   // right edge of the previous line's last word, so lines never overlap
    // a line whose words are all timed within a blink (faster than anyone can sing) has no usable
    // timing: leave it out of the band rather than smear it across its neighbours
    for (const L of lines) {
      const n = L.words?.length || 0;
      L.hidden = n >= 3 && (L.words[n - 1].t0 - L.words[0].t0) / (n - 1) < 0.09;
    }
    const withWords = lines.filter((L) => L.words?.length && !L.hidden);
    for (let li = 0; li < withWords.length; li++) {
      const L = withWords[li];
      const nextT0 = withWords[li + 1]?.words[0].t0 ?? Infinity;
      let scale = 1;
      for (let attempt = 0; attempt < 6; attempt++) {
        cx.font = this.lyricFont(false, scale);
        const space = cx.measureText(" ").width * 0.8;
        let fits = true;
        for (let k = 0; k < L.words.length - 1; k++) {
          const avail = (L.words[k + 1].t0 - L.words[k].t0) * this.pps;
          if (cx.measureText(L.words[k].w).width + space > avail) { fits = false; break; }
        }
        if (fits || scale <= 0.76) break;
        scale -= 0.05;
      }
      const place = (sc) => {
        L.fontScale = sc;
        cx.font = this.lyricFont(false, sc);
        const space = cx.measureText(" ").width * 0.8;
        let prevEnd = lineEnd;
        for (let k = 0; k < L.words.length; k++) {
          const w = L.words[k];
          const natural = cx.measureText(w.w).width;
          w.px = Math.max(w.t0 * this.pps, prevEnd + space);
          // a word that is a little too wide for its slot is squeezed (up to 30%) so the next
          // word can still start exactly on time; anything tighter than that falls back to pushing
          const room = ((L.words[k + 1]?.t0 ?? nextT0) * this.pps) - space - w.px;
          w.width = room < natural && room >= natural * 0.7 ? room : natural;
          w.squeeze = w.width < natural;
          prevEnd = w.px + w.width;
        }
        return prevEnd;
      };
      let end = place(scale);
      // a crowded line must not spill into the next line's time: shrink it once more if it would
      const limit = nextT0 * this.pps - 2, first = L.words[0].px;
      if (end > limit && limit > first) end = place(Math.max(0.55, scale * ((limit - first) / (end - first)) * 0.97));
      lineEnd = end;
      // its translation starts with the line and may run until the next line starts
      L.enMax = Math.max(60, nextT0 * this.pps - first - 16);
    }
    this.layoutGloss(withWords);
  }

  // Word-by-word English: each phrase starts right under the first Hindi word it translates.
  // A phrase wider than its slot is squeezed (up to 25%) so the next one still starts under its
  // own word; only when that is not enough does it push the next phrase along (never past a line).
  layoutGloss(lines) {
    const cx = this.cx;
    cx.font = this.enFont(false);
    const space = cx.measureText(" ").width;
    let prevEnd = -Infinity;
    for (const L of lines) {
      if (!L.enChunks) continue;
      const ch = L.enChunks;
      for (let k = 0; k < ch.length; k++) {
        const c = ch[k], w0 = L.words[c.k0], w1 = L.words[c.k1];
        c.t0 = w0.t0; c.t1 = w1.t1;
        const natural = cx.measureText(c.text).width;
        c.px = Math.max(w0.px, prevEnd + space);
        const nextPx = ch[k + 1] ? L.words[ch[k + 1].k0].px : Infinity;
        const room = nextPx - space - c.px;
        c.width = room < natural && room >= natural * 0.75 ? room : natural;
        prevEnd = c.px + c.width;
      }
    }
  }
  enFont(bold) { return `italic ${bold ? 700 : 500} ${this.enPx()}px Poppins, sans-serif`; }

  // vertical zoom that follows the melody, re-targeted only when the line changes
  updateView(now) {
    let li = this.lines.findIndex((L) => L.t1 > now - 0.3);
    if (this.practice) li = this.prLine;
    if (li !== this._viewLine || this.tlo == null) {
      this._viewLine = li;
      const range = (a, b) => {
        let lo = Infinity, hi = -Infinity;
        for (let k = a; k <= b; k++) for (const n of this.lines[k]?.notes || []) { lo = Math.min(lo, n.p + this.tuning); hi = Math.max(hi, n.p + this.tuning); }
        return [lo, hi];
      };
      // The view holds still while the coming notes fit it; only when they do not is it re-framed,
      // around the next few lines at once, so it settles instead of zooming with every line.
      const [lo, hi] = range(li, li + 1);
      const fits = this.tlo != null && isFinite(lo) && lo >= this.tlo + 1 && hi <= this.thi - 1;
      const [lo4, hi4] = fits ? [lo, hi] : range(li, li + 3);
      if (fits) { /* keep the view */ }
      else if (isFinite(lo4)) {
        const span = Math.max(14, hi4 - lo4 + 6), mid = (lo4 + hi4) / 2;
        this.tlo = mid - span / 2; this.thi = mid + span / 2;
      } else if (this.tlo == null) {
        const ps = this.notes.map((n) => n.p);
        const mid = ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : 62;
        this.tlo = mid - 7; this.thi = mid + 7;
      }
      if (this.vlo == null) { this.vlo = this.tlo; this.vhi = this.thi; }
    }
    this.vlo += (this.tlo - this.vlo) * 0.035;   // and glides there slowly
    this.vhi += (this.thi - this.vhi) * 0.035;
  }

  // ------------------------------------------------------------------ rendering
  render(now, voiceShift = 0) {
    if (this.opts.lyricsOnly) {
      // lyrics only, like a classic karaoke screen: no pitch lane (singing is still heard and scored)
      this.cx.clearRect(0, 0, this.W, this.H);
      this.drawKaraoke(now + (this.opts.lyricShift || 0));
      this.drawCrowd();
      this.drawParticles();
      return;
    }
    this.updateView(now);
    const cx = this.cx, W = this.W, H = this.H;
    cx.clearRect(0, 0, W, H);
    const nowX = this.nowX();
    const LB = this.laneBottom();
    const semi = Math.abs(this.y(1) - this.y(0));

    // sargam grid
    cx.textBaseline = "middle";
    let gridFont = "";   // setting the canvas font is slow on phones: only when it changes
    for (let m = Math.ceil(this.vlo); m <= Math.floor(this.vhi); m++) {
      const deg = (((m - this.tonic) % 12) + 12) % 12;
      const yy = this.y(m);
      const isSa = deg === 0, isPa = deg === 7, shuddh = SHUDDH.includes(deg);
      cx.strokeStyle = isSa ? "rgba(63,193,181,.45)" : isPa ? "rgba(143,227,216,.18)" : shuddh ? "rgba(232,246,243,.08)" : "rgba(232,246,243,.03)";
      cx.lineWidth = isSa ? 1.5 : 1;
      cx.beginPath(); cx.moveTo(52, yy); cx.lineTo(W, yy); cx.stroke();
      // in a tight lane, names one step apart (Ga and Ma, Ni and Sa) would sit on top of each other
      if (shuddh && semi > 9 && !(semi < 14 && (deg === 5 || deg === 11))) {
        const f = isSa ? GRID_FONT_SA : GRID_FONT;
        if (f !== gridFont) cx.font = gridFont = f;
        cx.fillStyle = isSa ? "#3fc1b5" : isPa ? "rgba(143,227,216,.9)" : "rgba(232,246,243,.62)";
        cx.fillText(SARGAM[deg], 12, yy);
      }
    }

    const tL = now - nowX / this.pps - 0.5, tR = now + (W - nowX) / this.pps + 0.5;
    this.drawRibbon(now, tL, tR, clamp(semi * 0.8, 10, 22));

    // now line
    cx.fillStyle = "rgba(95,214,201,.85)"; cx.fillRect(nowX - 1, 0, 2, LB);

    // your voice: trail + glowing dot (folded to the octave of the melody)
    let ref = this.current.target ?? this.lastRef ?? (this.vlo + this.vhi) / 2;
    if (this.current.target != null) this.lastRef = this.current.target;
    cx.lineWidth = 3.5; cx.lineCap = "round"; cx.lineJoin = "round";
    // The trail fades with age, so pieces of equal fade sit next to each other: it is drawn as a
    // few strokes (one per fade step) rather than one per frame of singing, which a phone feels.
    let px = 0, py = 0, have = false, joined = false, runA = -1;
    cx.beginPath();
    for (let i = this.trace.length - 1; i >= 0; i--) {
      const p = this.trace[i];
      if (p.t + voiceShift < now - nowX / this.pps) break;
      if (p.m == null) { have = joined = false; continue; }
      const tgt = this.targetAt(p.t) ?? ref;
      // (not clamped: when the view moves on to the next line, the old trail scrolls off instead of piling up on the edge)
      const xx = this.x(p.t + voiceShift, now), yy = this.y(foldTo(p.m, tgt));
      if (have) {
        const a = Math.round(clamp(0.9 - (now - p.t) * 0.5, 0.05, 0.9) * 10);
        if (a !== runA) {
          if (runA >= 0) { cx.strokeStyle = TRAIL[runA]; cx.stroke(); cx.beginPath(); }
          runA = a; joined = false;
        }
        if (!joined) cx.moveTo(px, py);
        cx.lineTo(xx, yy); joined = true;
      }
      px = xx; py = yy; have = true;
    }
    if (runA >= 0) { cx.strokeStyle = TRAIL[runA]; cx.stroke(); }
    if (this.current.user != null) {
      const m = foldTo(this.current.user, ref);
      const yy = this.y(clamp(m, this.vlo, this.vhi));
      const col = this.current.target != null ? pctColor(this.current.credit) : "#ecf8f5";
      cx.save();
      cx.fillStyle = col; cx.beginPath(); cx.arc(nowX, yy, 9, 0, Math.PI * 2); cx.fill();
      cx.fillStyle = "#fff"; cx.beginPath(); cx.arc(nowX, yy, 4, 0, Math.PI * 2); cx.fill();
      cx.restore();
    } else {
      cx.strokeStyle = "rgba(232,246,243,.4)"; cx.lineWidth = 2;
      cx.beginPath(); cx.arc(nowX, this.y(clamp(ref, this.vlo, this.vhi)), 8, 0, Math.PI * 2); cx.stroke();
    }

    this.drawLyrics(now + (this.opts.lyricShift || 0));
    this.drawCrowd();

    this.drawParticles();
  }

  drawParticles() {
    const cx = this.cx;
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.x += p.vx; p.y += p.vy; p.vy += p.g; p.life -= 1;
      if (p.life <= 0) { this.particles.splice(i, 1); continue; }
      cx.globalAlpha = clamp(p.life / p.max, 0, 1);
      cx.fillStyle = p.c;
      if (p.petal) {
        cx.save(); cx.translate(p.x, p.y); cx.rotate(p.life * 0.1);
        cx.beginPath(); cx.ellipse(0, 0, p.r * 1.6, p.r * 0.8, 0, 0, Math.PI * 2); cx.fill(); cx.restore();
      } else { cx.beginPath(); cx.arc(p.x, p.y, p.r, 0, Math.PI * 2); cx.fill(); }
    }
    cx.globalAlpha = 1;
  }

  // The melody as one continuous ribbon: flat on held notes, following the singer's
  // glides between them, bridging consonant breaks, broken only at real silences.
  buildRibbon(notes, v, lines) {
    const hop = this.cHop, K = v.length;
    const noteAt = new Int32Array(K).fill(-1);
    notes.forEach((n, i) => {
      for (let k = Math.ceil(n.t0 / hop); k <= Math.floor(n.t1 / hop) && k < K; k++) noteAt[k] = i;
    });
    const m = new Array(K);
    for (let k = 0; k < K; k++) m[k] = noteAt[k] >= 0 ? notes[noteAt[k]].p + this.tuning : v[k];
    // bridge short unvoiced gaps (consonants) by interpolation
    const maxGap = Math.round(0.25 / hop);
    for (let k = 0; k < K; k++) {
      if (m[k] != null) continue;
      let j = k;
      while (j < K && m[j] == null) j++;
      if (k > 0 && j < K && j - k <= maxGap) for (let q = k; q < j; q++) m[q] = m[k - 1] + (m[j] - m[k - 1]) * (q - k + 1) / (j - k + 1);
      k = j;
    }
    const segs = [];
    let cur = null;
    for (let k = 0; k < K; k++) {
      if (m[k] == null) { if (cur) { segs.push(cur); cur = null; } continue; }
      if (!cur) cur = [];
      // nearest note for colouring (the one covering this point, else the previous one)
      let ni = noteAt[k];
      if (ni < 0 && cur.length) ni = cur[cur.length - 1].n;
      cur.push({ t: k * hop, m: m[k], n: ni });
    }
    if (cur) segs.push(cur);
    // small breaks where a new word starts, unless one held note carries straight through it
    const wordCuts = [];
    for (const L of lines) {
      const ws = L.words || [];
      // (k starts at 0: the first word of a line also gets its gap when the melody runs on from the line before)
      for (let k = 0; k < ws.length; k++) {
        const t = ws[k].t0;
        const n = notes.find((n) => n.t0 < t - 0.08 && n.t1 > t + 0.08);
        if (!n) wordCuts.push(t);
        // the word's own note began a touch before the word: break at the note's start instead
        else if (t - n.t0 <= 0.22 && t - n.t0 < 0.4 * (n.t1 - n.t0)) wordCuts.push(n.t0);
        // otherwise one held note carries straight through the word boundary: no gap
      }
    }
    wordCuts.sort((a, b) => a - b);
    // soften corners a little, drop crumbs
    const ribbon = segs.filter((sg) => sg.length * hop >= 0.1).map((sg) => sg.map((p, i) => {
      const a = sg[Math.max(0, i - 1)], c = sg[Math.min(sg.length - 1, i + 1)];
      return { ...p, m: (a.m + 2 * p.m + c.m) / 4 };
    }));
    return { ribbon, wordCuts };
  }

  drawRibbon(now, tL, tR, th) {
    const cx = this.cx, nowX = this.nowX();
    cx.lineCap = "round"; cx.lineJoin = "round";
    cx.lineWidth = th;
    const upcoming = "rgba(226,240,237,.9)";
    const colorOf = (p) => {
      const n = this.notes[p.n];
      if (p.t <= now) {
        if (!n) return "rgba(232,246,243,.16)";
        // practice: only the line being practised is scored, so the lead-in never shows as "missed"
        if (this.practice && (n.line !== this.prLine || this.prListen)) return "rgba(232,246,243,.16)";
        const sc = n.done ? n.score : n.w > 0.02 ? n.c / n.w : null;
        return sc == null ? "rgba(232,246,243,.16)" : hexA(pctColor(sc), n.done ? 0.62 : 0.95);
      }
      if (this.practice && n && n.line !== this.prLine) return "rgba(222,236,233,.22)";
      return upcoming;
    };
    this.strokeRibbon(this.ribbon, this.wordCuts, now, tL, tR, th, colorOf);
    // glow on the part being sung right now
    const n = this.current.note;
    if (n && n.w > 0.02 && !n.done) {
      const sc = n.c / n.w, yy = this.y(n.p + this.tuning);
      cx.save(); cx.strokeStyle = pctColor(sc);
      cx.beginPath(); cx.moveTo(Math.max(this.x(n.t0, now), nowX - 0.35 * this.pps), yy); cx.lineTo(nowX, yy); cx.stroke();
      cx.restore();
    }
  }

  strokeRibbon(ribbon, wordCuts, now, tL, tR, th, colorOf) {
    const cx = this.cx;
    for (const sg of ribbon) {
      if (sg[sg.length - 1].t < tL || sg[0].t > tR) continue;
      let i0 = 0;
      while (i0 < sg.length - 1 && sg[i0 + 1].t < tL) i0++;
      let runCol = null;
      // half-width of a word gap in seconds: visible space plus room for the round caps
      const half = (th + 7) / 2 / this.pps;
      let ci = 0;
      cx.beginPath();
      for (let i = i0; i < sg.length; i++) {
        const p = sg[i];
        if (p.t > tR) break;
        // the gap sits just before the word, so the bar resumes right where the word begins
        while (ci < wordCuts.length && wordCuts[ci] < p.t) ci++;
        if (ci < wordCuts.length && wordCuts[ci] - p.t <= 2 * half) {
          // inside a word gap: finish the current stroke and leave a space
          if (runCol) { cx.strokeStyle = runCol; cx.stroke(); cx.beginPath(); runCol = null; }
          continue;
        }
        const col = colorOf(p), xx = this.x(p.t, now), yy = this.y(p.m);
        if (col !== runCol) {
          if (runCol) { cx.lineTo(xx, yy); cx.strokeStyle = runCol; cx.stroke(); cx.beginPath(); }
          runCol = col;
          cx.moveTo(xx, yy);
        } else cx.lineTo(xx, yy);
      }
      if (runCol) { cx.strokeStyle = runCol; cx.stroke(); }
    }
  }

  // ------------------------------------------------------------------ lyrics only (classic karaoke)
  // The line being sung, large and centred, with a highlight sweeping through each word as it is
  // sung; the next line waits under it, smaller and dimmer. Everything above the crowd is used.
  karaokeLayout(L, maxW, px) {
    const key = `${maxW}|${px}`;
    if (L.kar?.key === key) return L.kar;
    const cx = this.cx;
    let rows, size = px;
    // biggest size at which the line fits in at most two rows
    for (const sc of [1, 0.9, 0.8, 0.7, 0.62, 0.55]) {
      size = Math.round(px * sc);
      cx.font = `700 ${size}px Poppins, sans-serif`;
      const space = cx.measureText(" ").width;
      rows = [[]]; let x = 0;
      for (const w of L.words) {
        const width = cx.measureText(w.w).width;
        if (x > 0 && x + space + width > maxW) { rows.push([]); x = 0; }
        if (x > 0) x += space;
        rows[rows.length - 1].push({ w, x, width });
        x += width;
      }
      if (rows.length <= 2) break;
    }
    for (const r of rows) {
      const last = r[r.length - 1], width = last.x + last.width;
      r.width = width;
      for (const it of r) it.x -= width / 2;   // centred
    }
    return (L.kar = { key, rows, size, font: `700 ${size}px Poppins, sans-serif` });
  }

  drawKaraoke(now) {
    const cx = this.cx, W = this.W, H = this.laneBottom() + this.bandH();
    const lines = this.lines;
    const ok = (L) => L && L.words?.length && !L.hidden;
    // the line being sung, or the next one coming
    let ci = -1;
    if (this.practice) ci = this.prLine;
    else for (let k = 0; k < lines.length; k++) if (ok(lines[k]) && lines[k].t1 + 0.4 > now) { ci = k; break; }
    if (ci < 0 || !ok(lines[ci])) return;
    let ni = ci + 1;
    while (ni < lines.length && !ok(lines[ni])) ni++;
    const maxW = W * 0.9, px = Math.round(this.lyricPx * 1.45);
    const cur = this.karaokeLayout(lines[ci], maxW, px);
    const nxt = ni < lines.length && !this.practice ? this.karaokeLayout(lines[ni], maxW, Math.round(px * 0.72)) : null;
    const lh = (lay) => lay.size * 1.35;
    const en = this.showEn() && lines[ci].en ? lines[ci].en : null, enPx = this.enPx();
    const curH = cur.rows.length * lh(cur) + (en ? enPx * 1.8 : 0);
    const blockH = curH + (nxt ? 18 + nxt.rows.length * lh(nxt) : 0);
    let y = Math.max(16, (H - blockH) / 2) + cur.size;
    const hot = "#5fd6c9", plain = "#f2fbf9", L = lines[ci];
    cx.textBaseline = "alphabetic";
    cx.font = cur.font;
    for (const r of cur.rows) {
      for (const it of r) {
        const w = it.w, x = W / 2 + it.x;
        if (L.alaap) { cx.fillStyle = "rgba(232,246,243,.6)"; cx.fillText(w.w, x, y); continue; }
        if (now >= w.t1) { cx.fillStyle = hot; cx.fillText(w.w, x, y); continue; }
        cx.fillStyle = plain; cx.fillText(w.w, x, y);
        if (now > w.t0) {   // the word being sung: the colour sweeps through it
          const p = clamp((now - w.t0) / Math.max(0.05, w.t1 - w.t0), 0, 1);
          cx.save();
          cx.beginPath(); cx.rect(x, y - cur.size * 1.1, it.width * p, cur.size * 1.5); cx.clip();
          cx.fillStyle = hot; cx.fillText(w.w, x, y);
          cx.restore();
        }
      }
      y += lh(cur);
    }
    if (en) {
      cx.font = this.enFont(false); cx.fillStyle = "rgba(232,246,243,.62)"; cx.textAlign = "center";
      cx.fillText(en, W / 2, y - lh(cur) + enPx * 1.9, maxW);
      cx.textAlign = "left";
      y += enPx * 1.8;
    }
    if (nxt) {
      y += 18 - lh(cur) + nxt.size * 1.1;
      cx.font = nxt.font; cx.fillStyle = "rgba(232,246,243,.42)";
      for (const r of nxt.rows) { for (const it of r) cx.fillText(it.w.w, W / 2 + it.x, y); y += lh(nxt); }
    }
  }

  // the only place lyrics appear: a band under the lane that scrolls with the notes
  drawLyrics(now) {
    this.drawBand(this.lines, this.laneBottom(), now);
  }

  drawBand(lines, LB, now) {
    const cx = this.cx, W = this.W;
    const nowX = this.nowX();
    const BH = this.bandH();
    cx.fillStyle = "#0f1615";
    cx.fillRect(0, LB, W, BH);
    cx.fillStyle = "rgba(143,227,216,.12)";
    cx.fillRect(0, LB, W, 1);
    cx.fillRect(0, LB + BH - 1, W, 1);
    const baseH = Math.round(this.lyricPx * 2.3);   // the lyric row keeps its place; a translation row goes under it
    const base = LB + baseH / 2 + this.lyricPx * 0.35;
    const shift = nowX - now * this.pps;
    const hot = "#5fd6c9";   // the word being sung, and those already sung
    cx.textBaseline = "alphabetic";
    let font = "";   // setting the canvas font is slow on phones: only do it when it changes
    for (const L of lines) {
      if (!L.words?.length || L.hidden) continue;
      const first = L.words[0], last = L.words[L.words.length - 1];
      if (last.px + last.width + shift < -50 || first.px + shift > W + 50) continue;
      for (const w of L.words) {
        const xx = w.px + shift;
        if (xx > W || xx + w.width < 0) continue;
        const cur = now >= w.t0 && now < w.t1, sung = now >= w.t1;
        const f = this.lyricFont(cur, L.fontScale || 1);
        if (f !== font) cx.font = font = f;
        let a = 1;
        if (xx + w.width < nowX) a = clamp(1 - (nowX - (xx + w.width)) / (nowX * 0.9), 0.15, 0.75);
        cx.globalAlpha = a;
        cx.fillStyle = L.alaap ? "rgba(232,246,243,.6)" : cur || sung ? hot : "#f2fbf9";
        // every word is drawn in exactly its laid-out width, so the bold "now" word never spills into the next
        cx.fillText(w.w, xx, base, w.width);
        if (cur) { cx.fillRect(xx, base + 7, w.width, 3); }
      }
      cx.globalAlpha = 1;
    }
    if (this.showEn()) this.drawTranslations(now, shift, LB + baseH + this.enPx() * 0.55, lines);
  }

  // English under each line, smaller and quieter than the lyrics, moving with them
  drawTranslations(now, shift, y, lines = this.lines) {
    const cx = this.cx, W = this.W, nowX = this.nowX();
    cx.font = this.enFont(false);
    cx.fillStyle = "#b8ccc8";
    const px = this.enPx();
    for (const L of lines) {
      if (!L.en || !L.words?.length || L.hidden) continue;
      const first = L.words[0].px + shift, lw = L.words[L.words.length - 1], end = lw.px + lw.width + shift;
      if (first > W || end < 0) continue;
      if (L.enChunks) { this.drawGloss(L, now, shift, y); continue; }
      cx.font = this.enFont(false);
      cx.fillStyle = "#b8ccc8";
      if (L.enWpx !== px) { L.enW = cx.measureText(L.en).width; L.enWpx = px; }
      const w = Math.min(L.enW, L.enMax);
      // a long line's start scrolls off the left while it is still being sung: the translation
      // stays at the left edge until the line's last word carries it away
      const x = Math.max(first, Math.min(12, end - w));
      const lastEnd = L.words[L.words.length - 1].t1;
      // lines already sung fade like their words; the one being sung is brightest
      cx.globalAlpha = now > lastEnd ? clamp(1 - (now - lastEnd) * 0.6, 0.15, 0.6) : now >= L.words[0].t0 ? 0.95 : 0.7;
      cx.fillText(L.en, x, y, L.enMax);
    }
    cx.globalAlpha = 1;
  }

  // one line's word-by-word English: each phrase under its Hindi word, coloured like the lyrics
  // (amber while its words are sung, then fading), so the eye can follow both rows together
  drawGloss(L, now, shift, y) {
    const cx = this.cx, W = this.W, nowX = this.nowX();
    let font = "";
    for (const c of L.enChunks) {
      const xx = c.px + shift;
      if (xx > W || xx + c.width < 0) continue;
      const cur = now >= c.t0 && now < c.t1, sung = now >= c.t1;
      const f = this.enFont(cur);
      if (f !== font) cx.font = font = f;
      let a = cur ? 1 : sung ? 0.75 : 0.8;
      if (xx + c.width < nowX) a = Math.min(a, clamp(1 - (nowX - (xx + c.width)) / (nowX * 0.9), 0.15, 0.65));
      cx.globalAlpha = a;
      cx.fillStyle = cur ? "#5fd6c9" : sung ? "#3fa89d" : "#b8ccc8";
      cx.fillText(c.text, xx, y, c.width);
    }
    cx.globalAlpha = 1;
  }

  // ------------------------------------------------------------------ the crowd
  // A row of silhouettes in the strip under the lyrics that cheers along. Its mood has two parts:
  // the level (the Overall score) and the momentum (the last few lines going better than your
  // average, i.e. you are improving). Both show mostly as light rather than motion: a sea green
  // stage glow behind the crowd that brightens, and small glints drifting up from it; the
  // figures only sway, and the excited ones raise their arms. Every change eases in over
  // seconds. Cheap on a phone: one gradient fill, one path per crowd layer, a few dozen glints.
  initCrowd(W = 1000) {
    // about one figure per 55 px of width (fewer on a phone), so a narrow screen is not a jumble
    const n = clamp(Math.round(W / (LITE ? 60 : 52)), 7, LITE ? 16 : 26);
    this.crowdN = n;
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    this.crowd = [0, 1].map((row) => {
      const m = row ? n : Math.round(n * 0.8);
      return Array.from({ length: m }, (_, i) => ({
      x: (i + 0.5 + (rnd() - 0.5) * 0.7) / m, s: (row ? 1 : 0.78) * (0.85 + rnd() * 0.3),
      ph: rnd() * 6.283, sp: 0.75 + rnd() * 0.5, wave: rnd(), light: rnd() < 0.35,
      }));
    });
    this.hype = 0.35;
    this.mom = 0;
    this.cheerAt = -1e9;
    this.glints = [];
  }
  drawCrowd() {
    if (this.practice) return;
    const cx = this.cx, W = this.W;
    const top = this.laneBottom() + this.bandH(), h = this.H - top;
    if (h < 34) return;   // no room under the lyrics (a phone held sideways)
    const want = clamp(Math.round(W / (LITE ? 60 : 52)), 7, LITE ? 16 : 26);
    if (want !== this.crowdN) { const hy = this.hype, ch = this.cheerAt; this.initCrowd(W); this.hype = hy; this.cheerAt = ch; }
    const now = performance.now(), t = now / 1000;
    const dt = clamp((now - (this._crowdT ?? now)) / 1000, 0, 0.1);
    this._crowdT = now;
    const ease = (tau) => 1 - Math.exp(-dt / tau);
    const acc = this.accuracy();
    // 50 is already good singing and 75 excellent, but there is always more to give: the crowd warms
    // up from 25 and keeps building all the way to 100 (about 0.41 at 50, 0.72 at 75, 1 at 100)
    const level = acc == null ? 0.35 : Math.pow(clamp((acc - 0.25) / 0.75, 0, 1), 0.8);
    // improving: recent lines beat the overall score (by 15 points = full momentum)
    const mo = acc == null || this.recent == null ? 0 : clamp((this.recent - acc) / 0.15, 0, 1);
    this.hype += (level - this.hype) * ease(3);
    this.mom += (mo - this.mom) * ease(this.mom < mo ? 1.5 : 4);   // rises quickly, settles slowly
    const cheer = Math.exp(-(now - this.cheerAt) / 900);
    const e = this.hype;
    const energy = clamp(0.7 * e + 0.5 * this.mom + 0.2 * cheer, 0, 1);
    const base = this.H + 2, unit = Math.min(h * 0.9, 80);
    const lights = [];
    // stage glow: a soft sea green light rising behind the crowd, brighter with the mood
    if (this._glowKey !== `${W}|${top}`) {
      const gr = cx.createRadialGradient(W / 2, this.H + h * 0.4, 0, W / 2, this.H + h * 0.4, Math.max(W * 0.65, h * 2));
      gr.addColorStop(0, "rgba(95,214,201,1)"); gr.addColorStop(0.45, "rgba(63,193,181,.45)"); gr.addColorStop(1, "rgba(63,193,181,0)");
      this._glow = gr; this._glowKey = `${W}|${top}`;
    }
    cx.globalAlpha = 0.03 + 0.37 * energy;
    cx.fillStyle = this._glow; cx.fillRect(0, top, W, h);
    cx.globalAlpha = 1;
    this.drawGlints(dt, energy, top, h, unit, base);
    // Every motion runs at a fixed, slow speed; the mood only changes how big it is (a speed that
    // followed the score would jump the motion around whenever the score moved)
    this.crowd.forEach((row, ri) => {
      const back = ri === 0;
      // warmer and brighter as they get excited; the back row a shade darker
      const k = 0.3 + 0.7 * energy;
      cx.fillStyle = back ? `rgba(${34 + 20 * k | 0},${62 + 50 * k | 0},${60 + 46 * k | 0},.9)` : `rgba(${44 + 30 * k | 0},${88 + 66 * k | 0},${84 + 60 * k | 0},.95)`;
      cx.strokeStyle = cx.fillStyle;
      cx.lineWidth = Math.max(2.5, unit * 0.07); cx.lineCap = "round";
      const arms = new Path2D();
      cx.beginPath();
      for (const p of row) {
        const sz = unit * p.s;
        // gentle sway for everyone, a little wider when the mood is good
        const x = p.x * W + Math.sin(t * 0.9 * p.sp + p.ph) * (1.5 + 2.5 * e);
        // the excited ones (more of them the better you sing) raise their arms and now and then
        // hop softly; a great line gives everyone a small jump
        const up = p.wave < Math.min(0.95, e * 1.15 - 0.05 + this.mom * 0.25);   // about 40% of arms up at 50, 75% at 70, nearly all at 100
        const hopWave = Math.max(0, Math.sin(t * 2.4 * p.sp + p.ph));
        const hop = hopWave * hopWave * sz * ((up ? 0.07 * e : 0) + 0.06 * cheer);
        const bw = sz * 0.34, bh = sz * 0.5, hr = sz * 0.14;
        const y = base - hop, shoulder = y - bh + bw * 0.25;
        // body (rounded top) and head
        cx.moveTo(x - bw / 2, y); cx.lineTo(x - bw / 2, y - bh + bw / 2);
        cx.arc(x, y - bh + bw / 2, bw / 2, Math.PI, 0); cx.lineTo(x + bw / 2, y); cx.closePath();
        const hy = y - bh - hr * 1.1;
        cx.moveTo(x + hr, hy); cx.arc(x, hy, hr, 0, Math.PI * 2);
        if (up) {
          const sw = Math.sin(t * 1.1 * p.sp + p.ph) * 0.18;   // arms sway slowly overhead
          const len = sz * 0.42;
          for (const side of [-1, 1]) {
            const sx = x + side * bw * 0.42, a = -Math.PI / 2 + side * 0.45 + sw;
            const ex = sx + Math.cos(a) * len, ey = shoulder + Math.sin(a) * len;
            arms.moveTo(sx, shoulder); arms.lineTo(ex, ey);
            if (p.light && e > 0.65 && side === 1) lights.push(ex, ey);
          }
        }
      }
      cx.fill();
      cx.stroke(arms);
    });
    // phone torches held up when the crowd is really into it
    if (lights.length) {
      cx.fillStyle = `rgba(214,255,248,${0.4 + 0.5 * clamp((e - 0.65) / 0.25, 0, 1)})`;   // steady, brighter as the mood rises
      cx.beginPath();
      for (let i = 0; i < lights.length; i += 2) { cx.moveTo(lights[i] + 2.5, lights[i + 1]); cx.arc(lights[i], lights[i + 1], 2.5, 0, Math.PI * 2); }
      cx.fill();
    }
  }

  // small glints drifting up from the crowd once things go well, more while you are improving
  drawGlints(dt, energy, top, h, unit, base) {
    const cx = this.cx, W = this.W, G = this.glints;
    const cap = LITE ? 14 : 32;
    // sparks: a shower while you are improving, and a steady trickle that good singing earns
    // (from about 60 overall, growing all the way to 100)
    const good = clamp((this.hype - 0.5) / 0.5, 0, 1);
    const rate = (12 * Math.max(0, energy - 0.45) + 14 * this.mom + 12 * good) * (LITE ? 0.5 : 1);   // per second
    this._glintAcc = (this._glintAcc || 0) + rate * dt;
    while (this._glintAcc >= 1) {
      this._glintAcc -= 1;
      if (G.length >= cap) continue;
      G.push({ x: Math.random() * W, y: base - unit * (0.5 + Math.random() * 0.35), vy: 10 + Math.random() * 16,
        age: 0, life: 1.6 + Math.random() * 1.2, s: 1.2 + Math.random() * 1.2, ph: Math.random() * 6.283, white: Math.random() < 0.35 });
    }
    for (let pass = 0; pass < 2; pass++) {
      cx.fillStyle = pass ? "#e9fffb" : "#7fe6da";
      for (let i = G.length - 1; i >= 0; i--) {
        const g = G[i];
        if (pass === 0) { g.age += dt; g.y -= g.vy * dt; if (g.age >= g.life || g.y < top) { G.splice(i, 1); continue; } }
        if (g.white !== !!pass) continue;
        cx.globalAlpha = Math.sin(Math.PI * g.age / g.life) * 0.85;   // fade in and out
        cx.fillRect(g.x + Math.sin(g.age * 2 + g.ph) * 3, g.y, g.s, g.s);
      }
    }
    cx.globalAlpha = 1;
  }

  spark(credit) {
    if (this.current.target == null || this.particles.length > MAX_PARTICLES) return;
    const yy = this.y(clamp(foldTo(this.current.user, this.current.target), this.vlo, this.vhi));
    this.particles.push({ x: this.nowX(), y: yy, vx: -1.5 - Math.random() * 2.5, vy: (Math.random() - 0.5) * 2, g: 0.02, r: 1.5 + Math.random() * 2,
      life: 30, max: 30, c: credit > 0.95 ? "#d9fbf6" : "#5fd6c9" });
  }
  burst(x, y, n, colors, power = 1) {
    if (LITE) n = Math.ceil(n / 2);
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2, s = (2 + Math.random() * 5) * power;
      this.particles.push({ x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s - 2 * power, g: 0.12, r: 2.5 + Math.random() * 3, life: 50 + Math.random() * 30, max: 80,
        c: colors[i % colors.length], petal: !LITE && power >= 1 && Math.random() < 0.6 });   // (phones: plain dots, no rotated petals)
    }
  }

  // ------------------------------------------------------------------ HUD
  // The page is only touched when a value really changed: rewriting the same text or style
  // 60 times a second makes a phone lay the top bar out again on every frame.
  put(key, value, apply) {
    const c = this._hud || (this._hud = {});
    if (c[key] === value) return;
    c[key] = value; apply(value);
  }
  updateHud(t) {
    const e = this.els;
    // points tick up every frame while you sing; new text means a page layout, which a phone feels,
    // so the number refreshes about 8 times a second (plenty to read)
    const now = performance.now();
    if (!(now - (this._scoreT || 0) < 120 && now >= this._scoreT)) {
      this._scoreT = now;
      this.put("score", Math.round(this.score), (v) => { e.score.textContent = fmtInt(v); });
    }
    // the streak is a quiet footnote next to the points; the Overall score is the headline
    this.put("josh", this.combo >= 5 ? ` · ${this.combo} in a row` : this.streak >= 2 ? ` · ${this.streak}-line streak` : "", (v) => { e.josh.textContent = v; });
    this.put("mehfil", Math.round(this.mehfil * 1000) / 10, (v) => { e.mehfil.style.transform = `translateX(${v - 100}%)`; });
    const acc = this.accuracy(), pct = acc == null ? null : Math.round(acc * 100);
    this.put("acc", pct, (v) => { e.acc.textContent = v == null ? "--" : `${v}`; e.acc.style.color = v == null ? "" : pctColor(v / 100); });
    const span = (this.opts.until ?? this.player.duration ?? 1) - this.t0;
    this.put("progress", Math.round(clamp((t - this.t0) / (span || 1), 0, 1) * 1000) / 10, (v) => { e.progress.style.transform = `scaleX(${v / 100})`; });
    const g = this.gapInfo;
    this.put("skip", !g || this.practice, (v) => { e.skip.hidden = v; });
    if (g) this.put("skipLeft", fmtTime(g.left), (v) => { e.skipLeft.textContent = v; });
  }
}

// Merge very short ornament notes into the neighbour they glide from/to (Easy/Medium).
function mergeOrnaments(src, thr) {
  const notes = src.map((n) => ({ ...n }));
  if (!thr) return notes;
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      if (n.t1 - n.t0 >= thr) continue;
      const p = notes[i - 1], q = notes[i + 1];
      const pOk = p && n.t0 - p.t1 < 0.06, qOk = q && q.t0 - n.t1 < 0.06;
      if (!pOk && !qOk) continue;
      const into = pOk && (!qOk || p.t1 - p.t0 >= q.t1 - q.t0) ? p : q;
      into.t0 = Math.min(into.t0, n.t0);
      into.t1 = Math.max(into.t1, n.t1);
      notes.splice(i, 1);
      changed = true;
      break;
    }
  }
  return notes;
}

function rr(cx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  cx.beginPath();
  cx.moveTo(x + r, y);
  cx.arcTo(x + w, y, x + w, y + h, r);
  cx.arcTo(x + w, y + h, x, y + h, r);
  cx.arcTo(x, y + h, x, y, r);
  cx.arcTo(x, y, x + w, y, r);
  cx.closePath();
}
// (called for every point of the melody ribbon on every frame: building a new string each time
// gives a phone's garbage collector a lot to do, so each colour is made once)
const HEXA = new Map();
function hexA(hex, a) {
  const key = hex + a;
  let s = HEXA.get(key);
  if (!s) {
    const n = parseInt(hex.slice(1), 16);
    HEXA.set(key, s = `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`);
  }
  return s;
}
