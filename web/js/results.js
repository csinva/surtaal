// End-of-song analysis (coach's notes) and the results screen.
import { SARGAM, WESTERN, clamp, esc, fmtInt, foldTo, pctColor } from "./util.js";
import { RATINGS, ratingFor } from "./game.js";

// plain-English sizes for pitch errors (given in hundredths of a semitone) and timings
const howFar = (c) => { const x = Math.abs(c); return x < 20 ? "a touch" : x < 45 ? "slightly" : "clearly"; };
const secs = (t) => { const x = Math.abs(t); return x < 0.15 ? "a split second" : `about ${x.toFixed(1)} s`; };

const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const std = (a) => { const m = mean(a); return a.length > 1 ? Math.sqrt(mean(a.map((x) => (x - m) ** 2))) : 0; };
const dur = (n) => n.t1 - n.t0;

// steadiness of one long note: wobble in cents after removing slow drift, and whether it is vibrato
function noteSteadiness(n, game) {
  if (dur(n) < 0.6) return null;
  // judge only the stretch where the melody itself holds still: glides and ornaments
  // inside a note are the tune, not wobble
  const home = n.pf ?? n.p + (game.tuning || 0);
  let run = [], tr = [];
  for (const p of n.track) {
    const tg = game.targetAt(p[0]);
    const flat = tg != null && Math.abs(tg - home) < 0.7;
    if (flat && (!run.length || p[0] - run[run.length - 1][0] < 0.08)) run.push(p);
    else { if (run.length > tr.length) tr = run; run = flat ? [p] : []; }
  }
  if (run.length > tr.length) tr = run;
  if (tr.length < 16 || tr[tr.length - 1][0] - tr[0][0] < 0.45) return null;
  const ref = median(tr.map((p) => p[1]));
  const ts = tr.map((p) => p[0]), ms = tr.map((p) => foldTo(p[1], ref));
  const res = [], rt = [];
  for (let i = 0; i < ms.length; i++) {
    // remove drift with a 0.25 s centred average (time based, so frame rate does not matter)
    let s = 0, c = 0;
    for (let j = i; j >= 0 && ts[i] - ts[j] < 0.125; j--) { s += ms[j]; c++; }
    for (let j = i + 1; j < ms.length && ts[j] - ts[i] < 0.125; j++) { s += ms[j]; c++; }
    res.push(ms[i] - s / c); rt.push(ts[i]);
  }
  // robust spread (median based), so one stray reading does not count as wobble
  const mid = median(res);
  const wob = 1.4826 * median(res.map((x) => Math.abs(x - mid))) * 100;
  // vibrato: regular oscillation at 4.5 to 7.5 Hz shows up as a steady zero-crossing rate
  let zc = 0;
  for (let i = 1; i < res.length; i++) if (Math.sign(res[i]) !== Math.sign(res[i - 1])) zc++;
  const span = rt[rt.length - 1] - rt[0];
  const hz = span > 0 ? zc / 2 / span : 0;
  const vibrato = hz >= 4.5 && hz <= 7.5 && wob > 12 && wob < 70;
  return { wob, vibrato };
}

export function analyse(game) {
  const notes = game.notes.filter((n) => n.w > 0.02 && n.score != null);
  const sung = notes.filter((n) => n.vw > 0.02);
  const vw = sung.reduce((s, n) => s + n.vw, 0) || 1;
  const sur = sung.length ? sung.reduce((s, n) => s + n.vc, 0) / vw : 0;      // pitch, only while singing
  const totalDur = notes.reduce((s, n) => s + dur(n), 0) || 1;
  const saans = notes.reduce((s, n) => s + Math.min(n.voiced, dur(n)), 0) / totalDur; // how much you sang

  // timing: signed entry at the start of each phrase (first voiced frame vs first note)
  // only phrases that start after a real gap in the melody, and only true onsets (voice after >= 0.15 s of silence)
  const entries = [];
  const tr = game.trace;
  for (const L of game.lines) {
    if (L.score == null || !L.notes.length) continue;
    const first = L.notes[0], t0 = first.t0;
    const prevNote = game.notes[first.i - 1];
    if (prevNote && t0 - prevNote.t1 < 0.35) continue;
    let best = null, lastVoiced = -Infinity, k = tr.findIndex((q) => q.t >= t0 - 0.7);
    if (k < 0) continue;
    if (k > 0 && tr[k - 1].m != null) lastVoiced = tr[k - 1].t;
    for (; k < tr.length && tr[k].t <= t0 + 0.8; k++) {
      const q = tr[k];
      if (q.m == null) continue;
      if (q.t - lastVoiced >= 0.15 && q.t >= t0 - 0.5) {
        const d = q.t - t0;
        if (best == null || Math.abs(d) < Math.abs(best)) best = d;
      }
      lastVoiced = q.t;
    }
    if (best != null) entries.push(best);
  }
  const entryLag = median(entries);
  const taal = entries.length ? mean(entries.map((e) => clamp(1 - Math.max(0, Math.abs(e) - 0.06) / 0.4, 0, 1))) : null;
  const lagSpread = entries.length > 4 ? median(entries.map((e) => Math.abs(e - entryLag))) : null;

  // steadiness on long notes; vibrato counts as steady
  const st = notes.map((n) => noteSteadiness(n, game)).filter(Boolean);
  const vibratoShare = st.length ? st.filter((s) => s.vibrato).length / st.length : 0;
  const wobbles = st.filter((s) => !s.vibrato).map((s) => s.wob);
  const wobble = wobbles.length ? median(wobbles) : st.length ? 10 : null;
  // each long note scores on its own; a note with healthy vibrato counts as fully steady
  const thehraav = st.length ? mean(st.map((s) => (s.vibrato ? 1 : clamp(1 - (s.wob - 12) / 55, 0, 1)))) : null;

  const errs = sung.flatMap((n) => n.errs || []);
  const biasCents = errs.length > 30 ? median(errs) * 100 : 0;

  // accuracy per sargam note (only while singing)
  const bySwar = new Map();
  for (const n of sung) {
    const deg = (((n.p - game.tonic) % 12) + 12) % 12;
    const b = bySwar.get(deg) || { deg, w: 0, c: 0, d: 0 };
    b.w += n.vw; b.c += n.vc; b.d += dur(n);
    bySwar.set(deg, b);
  }
  const swars = [...bySwar.values()].filter((b) => b.d / totalDur > 0.025).sort((a, b) => a.deg - b.deg)
    .map((b) => ({ ...b, name: SARGAM[b.deg], western: WESTERN[(game.tonic + b.deg) % 12], acc: b.c / b.w }));

  const ps = sung.map((n) => n.p).sort((a, b) => a - b);
  const q1 = ps[Math.floor(ps.length / 3)], q2 = ps[Math.floor((2 * ps.length) / 3)];
  const reg = (f) => { const ns = sung.filter(f); const w = ns.reduce((s, n) => s + n.vw, 0); return w > 2 ? ns.reduce((s, n) => s + n.vc, 0) / w : null; };
  const registers = { low: reg((n) => n.p < q1), mid: reg((n) => n.p >= q1 && n.p < q2), high: reg((n) => n.p >= q2) };

  let headV = 0, headD = 0, tailV = 0, tailD = 0;
  for (const L of game.lines) {
    if (L.score == null || L.notes.length < 3) continue;
    const span = L.notes[L.notes.length - 1].t1 - L.notes[0].t0;
    for (const n of L.notes) {
      const pos = (n.t0 - L.notes[0].t0) / (span || 1);
      if (pos < 0.6) { headV += Math.min(n.voiced, dur(n)); headD += dur(n); }
      else { tailV += Math.min(n.voiced, dur(n)); tailD += dur(n); }
    }
  }
  const headCov = headD ? headV / headD : null, tailCov = tailD ? tailV / tailD : null;

  const lines = game.lines.map((L) => {
    const ns = L.notes.filter((n) => n.w > 0.02 && n.score != null);
    const cov = ns.length ? ns.reduce((s, n) => s + Math.min(n.voiced, dur(n)), 0) / ns.reduce((s, n) => s + dur(n), 0) : 0;
    const e = ns.flatMap((n) => n.errs || []);
    let worstNote = null;
    for (const n of ns) if (dur(n) > 0.18 && n.vw > 0.05 && (!worstNote || n.vc / n.vw < worstNote.vc / worstNote.vw)) worstNote = n;
    const word = worstNote && L.words ? L.words.find((w) => worstNote.t0 < w.t1 && worstNote.t1 > w.t0) : null;
    const werrs = worstNote ? worstNote.errs : [];
    return { i: L.i, text: L.text, alaap: !!L.alaap, score: L.score, t0: L.t0, t1: L.t1, cov,
      bias: e.length > 10 ? median(e) * 100 : 0, worstNote, word: word?.w, wordBias: werrs.length > 5 ? median(werrs) * 100 : null, n: ns.length };
  });
  const scored = lines.filter((l) => l.score != null && !l.alaap);
  const ratingsCount = Object.fromEntries(RATINGS.map((r) => [r.text, 0]));
  scored.forEach((l) => ratingsCount[ratingFor(l.score).text]++);
  const worst = scored.filter((l) => l.n >= 3 && l.score < 0.85).sort((a, b) => a.score - b.score).slice(0, 3);
  const best = scored.filter((l) => l.n >= 3).sort((a, b) => b.score - a.score)[0];
  const totalLyric = game.lines.filter((l) => !l.alaap && l.notes.length).length;

  return { sur, saans, taal, entryLag, lagSpread, wobble, thehraav, vibratoShare, biasCents, swars, registers, headCov, tailCov, lines, worst, best,
    ratingsCount, linesSung: scored.length, totalLyric, partial: !!game.endedEarly,
    score: game.score, maxStreak: game.maxStreak, maxCombo: game.maxCombo, mehfil: game.mehfil,
    failed: game.failed, difficulty: game.opts.difficulty, tonic: game.tonic, demo: !!game.opts.demo,
    accuracy: game.accuracy() };
}

export function grade(a) {
  const s = a.sur * 0.6 * Math.min(1, a.saans / 0.85) + (a.taal ?? 0.5) * 0.15 + a.saans * 0.25;
  const diyas = s >= 0.86 ? 5 : s >= 0.74 ? 4 : s >= 0.6 ? 3 : s >= 0.42 ? 2 : s >= 0.22 ? 1 : 0;
  const titles = [
    ["Just starting", "Every great singer started here. Practice mode will help a lot."],
    ["Finding the tune", "You are starting to lock onto the melody. Keep practicing."],
    ["Rising singer", "Solid work. The crowd is warming up."],
    ["Melodious", "Lovely singing. The crowd is swaying with you."],
    ["Pitch perfect", "Superb control. The crowd is on its feet."],
    ["Showstopper", "The whole crowd wants an encore. Kya baat hai!"],
  ];
  return { s, diyas, title: titles[diyas][0], blurb: titles[diyas][1] };
}

const pct = (x) => (x == null ? "n/a" : `${Math.round(x * 100)}%`);

export function guruNotes(a, prev) {
  const items = [];
  const add = (kind, title, text, action) => items.push({ kind, title, text, action });
  if (a.saans < 0.55 && a.linesSung >= 3) {
    add("work", `You sang ${pct(a.saans)} of the melody`, "The biggest win is simply singing more of it. Learn the words first: open practice mode, listen once, then loop the line until it flows.", { practice: a.worst[0]?.i });
  }
  if (Math.abs(a.biasCents) >= 18) {
    const sharp = a.biasCents > 0;
    add("work", `You tend to sing ${howFar(a.biasCents)} ${sharp ? "sharp (above the note)" : "flat (below the note)"}`,
      sharp ? "Sharpness usually comes from pushing or tension. Relax the jaw and sing high notes a little softer; aim for the middle of the ribbon, not the top."
        : "Flatness often means not enough breath support, or not hearing the note first. Imagine the note before you sing it, and keep air flowing to the end of the phrase.");
  }
  const weak = [...a.swars].filter((s) => s.w > 1.5).sort((x, y) => x.acc - y.acc)[0];
  const strong = [...a.swars].filter((s) => s.w > 1.5).sort((x, y) => y.acc - x.acc)[0];
  if (weak && strong && strong.acc - weak.acc > 0.12) {
    add("work", `Your weakest note: ${weak.name} (${weak.western}), ${pct(weak.acc)} in tune`,
      `Compare ${strong.name} at ${pct(strong.acc)}. Sing slowly from Sa up to ${weak.name} and back, holding ${weak.name} for 4 beats. The Soundcheck tuner shows when you land on it.`);
  }
  const r = a.registers;
  if (r.high != null && r.low != null) {
    if (r.high < r.low - 0.15) add("work", `High notes slipped to ${pct(r.high)} (low notes ${pct(r.low)})`,
      "High notes need breath support, not force. Take a fuller breath before the high phrase and keep the throat open (think 'aa', not 'ee'). You can also sing the whole song an octave lower; Surtaal scores any octave.");
    else if (r.low < r.high - 0.15) add("work", `Low notes were weaker (${pct(r.low)} vs ${pct(r.high)} up high)`,
      "Low notes get lost when the voice turns breathy. Sing them with a little more chest voice, and practice holding long low notes on Sa and Pa.");
  }
  if (a.entryLag != null && a.taal != null && a.taal < 0.8) {
    const late = a.entryLag > 0;
    add("work", `Timing: you usually come in ${secs(a.entryLag)} ${late ? "late" : "early"}`,
      late ? "Breathe in during the gap before the line, so the first word is ready the moment it reaches the singing line."
        : "You are rushing the entries. Wait for the word to reach the singing line, and let the music lead.");
  }
  if (a.wobble != null && a.thehraav < 0.6) {
    add("work", `Your long notes wobbled ${howFar(a.wobble)} in pitch`,
      "Try the classic Indian 'aakar' exercise: sing a long 'aa' on Sa for 8 to 10 seconds at medium volume, keeping it perfectly level, then on Pa. Two minutes a day builds steadiness fast.");
  } else if (a.vibratoShare > 0.3) {
    add("good", "Nice natural vibrato on long notes", "Your long notes shimmer at a healthy, regular speed. That is a sign of a relaxed voice.");
  }
  if (a.headCov != null && a.tailCov != null && a.headCov - a.tailCov > 0.15) {
    add("work", `Phrase endings fade: ${pct(a.headCov)} sung at the start vs ${pct(a.tailCov)} at the end`,
      "You run out of breath. Breathe low into the belly before each line, and spend air slowly at the start so the last word still rings.");
  }
  // strengths
  const strengths = [["Pitch", a.sur], ["Timing", a.taal], ["Breath", a.saans], ["Steadiness", a.thehraav]].filter((x) => x[1] != null).sort((x, y) => y[1] - x[1]);
  if (strengths[0] && strengths[0][1] >= 0.6) {
    const [k, v] = strengths[0];
    const why = { Pitch: "your notes landed close to the melody", Timing: "you came in on time at the start of phrases", Breath: "you sustained your phrases well", Steadiness: "your long notes were steady" }[k];
    add("good", `Strongest area: ${k} (${pct(v)})`, `Well done (shabash)! ${why[0].toUpperCase() + why.slice(1)}.`);
  }
  if (prev && prev.sur != null && a.sur - prev.sur > 0.03) add("good", `Pitch is up ${Math.round((a.sur - prev.sur) * 100)} points since last time`, "Practice is working: small, steady gains are exactly how singers improve.");
  if (!items.length) add("tip", "Keep singing", "Sing a little more of the song so your coach has more to listen to.");
  // order: one most important fix first, then strengths, then the rest
  const work = items.filter((i) => i.kind === "work"), rest = items.filter((i) => i.kind !== "work");
  return [...work.slice(0, 1), ...rest, ...work.slice(1)].slice(0, 6);
}

function lineWhy(l) {
  if (l.cov < 0.5) return `you were silent for ${Math.round((1 - l.cov) * 100)}% of it`;
  if (l.word && l.wordBias != null && Math.abs(l.wordBias) > 25) return `${howFar(l.wordBias)} ${l.wordBias > 0 ? "sharp" : "flat"} on "${l.word}"`;
  if (Math.abs(l.bias) > 30) return `mostly ${howFar(l.bias)} ${l.bias > 0 ? "sharp" : "flat"}`;
  if (l.word) return `lost the tune on "${l.word}"`;
  return "the pitch wandered";
}

const DIYA_SVG = `<svg class="diya" viewBox="0 0 44 44"><path class="fl" d="M22 4c3 6 7 9 7 15a7 7 0 0 1-14 0c0-6 4-9 7-15z" fill="#5fd6c9"/><path d="M5 25h34c-2 9-9 14-17 14S7 34 5 25z" fill="#17766f"/><path d="M8 27h28" stroke="#a6eee5" stroke-width="1.5" opacity=".6"/></svg>`;

export function renderResults(root, game, a, ctx) {
  const g = grade(a);
  const notes = a.demo ? [] : guruNotes(a, ctx.prev);
  const badges = ctx.badges || [];
  const gain = a.accuracy != null && ctx.prevBest != null ? Math.round(a.accuracy * 100) - Math.round(ctx.prevBest * 100) : 0;
  const improve = !a.partial && !a.demo && gain > 0 ? `New best! +${gain}` : "";
  const showDiyas = !a.partial || a.demo;
  const diyas = Array.from({ length: 5 }, (_, i) => DIYA_SVG.replace('class="diya"', `class="diya ${showDiyas && i < g.diyas ? "lit" : ""}" style="animation-delay:${i * 0.15}s"`)).join("");
  const title = a.demo ? "Demo: the original singer" : a.failed ? "The crowd walked out" : a.partial ? "Partial run" : g.title;
  const blurb = a.demo ? "This is how Surtaal hears the original singer. Your turn next!"
    : a.failed ? "Don't lose heart. Every great singer has an empty-room story."
    : a.partial ? `You sang ${a.linesSung} of ${a.totalLyric} lines. Finish the song to earn diyas and a best score.` : g.blurb;
  const stat = (k, hi, v, d, col) => `<div class="stat"><div class="k">${k}</div><div class="v" style="color:${v == null ? "inherit" : pctColor(v)}">${pct(v)}</div><div class="bar"><i style="width:${(v ?? 0) * 100}%;background:${col}"></i></div><div class="d">${d}</div></div>`;
  const rc = a.ratingsCount;
  const fix = notes.find((n) => n.kind === "work");
  const worstLine = a.worst[0];
  const latencyFix = !a.demo && a.entryLag != null && a.entryLag > 0.09 && a.lagSpread != null && a.lagSpread < 0.12 ? Math.round(a.entryLag * 1000 / 10) * 10 : null;
  const hasRec = !!game.recordingBuf;

  root.innerHTML = `
  <div class="res-hero panel">
    <div class="diyas" aria-label="${showDiyas ? g.diyas : 0} of 5 diyas">${diyas}</div>
    <div>
      <h1 class="res-title">${esc(title)}</h1>
      <p class="res-sub">${esc(blurb)}</p>
      <div class="muted small">${esc(game.song.title)} · ${rc["Perfect!"]} perfect, ${rc["Great!"]} great lines · best streak ${a.maxStreak} · best combo ${a.maxCombo}</div>
    </div>
    <div class="res-score"><small>Overall score</small><div class="big" id="score-count" style="${a.accuracy == null ? "" : `color:${pctColor(a.accuracy)}`}">${a.accuracy == null ? "--" : "0"}</div><div class="res-pts">${fmtInt(a.score)} points</div><div class="improve">${improve}</div></div>
  </div>
  ${fix && !a.demo ? `<div class="fix-first panel">
    <div class="ff-label">Fix this first</div>
    <div class="ff-body"><b>${esc(fix.title)}</b><p>${esc(fix.text)}</p></div>
    ${worstLine ? `<button class="btn btn-primary" data-practice="${worstLine.i}">Practice "${esc(worstLine.text.slice(0, 28))}${worstLine.text.length > 28 ? "..." : ""}"</button>` : ""}
  </div>` : ""}
  ${latencyFix ? `<div class="latency-note panel"><div>You came in about <b>${(latencyFix / 1000).toFixed(2)} seconds late</b> on almost every phrase, by the same amount. That is usually a slow microphone or Bluetooth headphones, not your singing.</div><button class="btn btn-ghost btn-sm" id="apply-latency">Correct for this delay</button></div>` : ""}
  <div class="stat-grid">
    ${stat("Pitch", "sur", a.sur, "How close your notes were to the melody while you sang", "#5fd6c9")}
    ${stat("Timing", "taal", a.taal, a.entryLag != null ? `Lines start ${secs(a.entryLag)} ${a.entryLag >= 0 ? "late" : "early"} on average` : "Phrase entries", "#4a9d97")}
    ${stat("Steadiness", "thehraav", a.thehraav, a.thehraav != null ? (a.thehraav >= 0.6 && a.vibratoShare > 0.3 ? "Healthy vibrato on long notes" : a.thehraav >= 0.8 ? "Long notes held steady" : `Long notes wobbled ${howFar(a.wobble)}`) : "Not enough long notes sung", "#1f8f86")}
    ${stat("Breath", "saans", a.saans, "How much of the melody you actually sang", "#4cc38a")}
  </div>
  ${badges.length ? `<div class="badges">${badges.map((b) => `<span class="badge-pill"><i>${b.icon}</i>${esc(b.name)}<span class="muted small">${esc(b.desc)}</span></span>`).join("")}</div>` : ""}
  <div class="panel replay">
    <div class="replay-head"><h3>Line replay</h3><span class="lt" id="replay-title"></span></div>
    <p class="hint">Each bar is one line of the song: taller and greener is better, grey means not sung. Pick a line to see your voice against the melody${hasRec ? " and hear yourself back" : ""}.</p>
    <div class="line-strip" id="line-strip">${a.lines.map((l) => `<button type="button" data-i="${l.i}" title="${esc(l.text)}: ${l.score == null ? "not sung" : pct(l.score)}" aria-label="Line ${l.i + 1}, ${l.score == null ? "not sung" : pct(l.score)}: ${esc(l.text)}" style="height:${l.score == null ? 6 : 10 + l.score * 40}px;background:${l.score == null ? "rgba(255,255,255,.12)" : pctColor(l.score)}"></button>`).join("")}</div>
    <canvas id="replay-canvas"></canvas>
    <div class="replay-foot">
      <div class="legend"><span><i style="background:rgba(232,246,243,.45)"></i>melody</span><span><i style="background:#4cc38a"></i>your voice, in tune</span><span><i style="background:#ff4d4d"></i>off</span></div>
      <div class="listen">
        ${hasRec ? '<button class="btn btn-ghost btn-sm" data-listen="you">▶ Hear yourself</button><button class="btn btn-ghost btn-sm" data-listen="mix">▶ You + music</button>' : ""}
        <button class="btn btn-ghost btn-sm" data-listen="orig">▶ Original</button>
        <button class="btn btn-ghost btn-sm" data-practice-sel>Practice this line</button>
      </div>
    </div>
  </div>
  ${a.demo ? "" : `<div class="res-cols">
    <div class="panel guru">
      <h3>Coach's notes</h3>
      <ul>${(notes.length > 1 ? notes.filter((n) => n !== fix) : notes).map((n) => `<li><span class="ic ${n.kind}">${n.kind === "good" ? "✓" : n.kind === "work" ? "!" : "→"}</span><div><b>${esc(n.title)}</b><p>${esc(n.text)}</p></div></li>`).join("")}</ul>
    </div>
    <div class="panel">
      <h3>Lines to practice</h3>
      <div class="worst">${a.worst.length ? a.worst.map((l) => `<div class="worst-item" data-line="${l.i}">
        <div class="pct" style="color:${pctColor(l.score)}">${pct(l.score)}</div>
        <div><div class="txt">${esc(l.text)}</div><div class="why">${esc(lineWhy(l))}</div></div>
        <button class="btn btn-ghost btn-sm" data-practice="${l.i}">Practice</button></div>`).join("")
        : a.linesSung ? '<p class="muted">No weak lines: every line scored 85% or more.</p>' : '<p class="muted">Sing a bit more of the song to get line-by-line advice.</p>'}</div>
      ${a.swars.length ? `<h3 class="mt">Accuracy by note</h3>
      <div class="swar-bars" style="grid-template-columns:repeat(${a.swars.length},1fr)">${a.swars.map((s) => `<div class="sb" title="${s.western}: ${pct(s.acc)}"><span>${pct(s.acc)}</span><i style="height:${Math.max(6, s.acc * 80)}px;background:${pctColor(s.acc)}"></i><b>${s.name}</b></div>`).join("")}</div>` : ""}
    </div>
  </div>`}
  <div class="res-actions">
    <button class="btn btn-ghost" id="res-songs">Song list</button>
    ${a.demo ? "" : '<button class="btn btn-ghost" id="res-practice">Practice mode</button>'}
    <button class="btn btn-ghost" id="res-share" type="button" title="Copy a list of your best scores, this song in bold" hidden>Share scores</button>
    <button class="btn btn-primary btn-xl" id="res-again">${a.demo ? "Now you sing it" : "Sing again"}</button>
  </div>`;

  // score count-up
  const el = root.querySelector("#score-count");
  // the Overall score counts up
  if (a.accuracy != null) {
    const t0 = performance.now(), target = Math.round(a.accuracy * 100);
    const tick = () => { const f = Math.min(1, (performance.now() - t0) / 1200); el.textContent = `${Math.round(target * (1 - Math.pow(1 - f, 3)))}`; if (f < 1) requestAnimationFrame(tick); };
    tick();
  }

  const strip = root.querySelector("#line-strip");
  let sel = null;
  const show = (i) => {
    sel = i;
    strip.querySelectorAll("[data-i]").forEach((d) => { d.classList.toggle("sel", +d.dataset.i === i); d.setAttribute("aria-pressed", +d.dataset.i === i); });
    const l = a.lines[i];
    root.querySelector("#replay-title").textContent = `Line ${i + 1}: ${l.text}  (${l.score == null ? "not sung" : pct(l.score)})`;
    drawReplay(root.querySelector("#replay-canvas"), game, game.lines[i]);
  };
  strip.addEventListener("click", (e) => { const d = e.target.closest("[data-i]"); if (d) show(+d.dataset.i); });
  // touch: the bars are too thin to tap one by one on a phone, so slide a finger along them instead
  const scrub = (e) => {
    if (e.pointerType === "mouse" || !e.isPrimary) return;
    const r = strip.getBoundingClientRect();
    const d = document.elementFromPoint(Math.max(r.left + 1, Math.min(r.right - 1, e.clientX)), r.bottom - 2)?.closest?.("[data-i]");
    if (d && strip.contains(d) && +d.dataset.i !== sel) show(+d.dataset.i);
  };
  strip.addEventListener("pointerdown", scrub);
  strip.addEventListener("pointermove", scrub);
  const first = a.worst[0] || a.lines.find((l) => l.score != null);
  if (first) requestAnimationFrame(() => show(first.i));
  root.querySelectorAll("[data-listen]").forEach((b) => b.addEventListener("click", () => sel != null && ctx.onListen?.(b.dataset.listen, game.lines[sel])));
  root.querySelector("[data-practice-sel]")?.addEventListener("click", () => sel != null && ctx.onPractice?.(sel));
  root.querySelectorAll("[data-practice]").forEach((b) => b.addEventListener("click", (e) => { e.stopPropagation(); ctx.onPractice?.(+b.dataset.practice); }));
  root.querySelectorAll(".worst-item").forEach((w) => w.addEventListener("click", () => show(+w.dataset.line)));
  root.querySelector("#apply-latency")?.addEventListener("click", (e) => { ctx.onLatency?.(latencyFix); e.target.textContent = "Applied for next time"; e.target.disabled = true; });
  return { notes, grade: g };
}

export function drawReplay(canvas, game, L) {
  const r = canvas.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = r.width * dpr; canvas.height = r.height * dpr;
  const cx = canvas.getContext("2d");
  cx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const W = r.width, H = r.height;
  cx.clearRect(0, 0, W, H);
  const t0 = L.t0 - 0.3, t1 = L.t1 + 0.3;
  const ns = L.notes;
  const ps = ns.map((n) => n.p + game.tuning);
  let lo = Math.min(...ps) - 3, hi = Math.max(...ps) + 3;
  if (!isFinite(lo)) { lo = 55; hi = 70; }
  if (hi - lo < 10) { const m = (hi + lo) / 2; lo = m - 5; hi = m + 5; }
  const X = (t) => 50 + ((t - t0) / (t1 - t0)) * (W - 60);
  const Y = (m) => H - 34 - ((m - lo) / (hi - lo)) * (H - 50);
  cx.font = "600 13px Poppins"; cx.textBaseline = "middle";
  // when the line covers a wide range, label only Sa and Pa so the names never overlap
  const crowded = Math.abs(Y(1) - Y(0)) < 8;
  for (let m = Math.ceil(lo); m <= hi; m++) {
    const deg = (((m - game.tonic) % 12) + 12) % 12;
    if (![0, 2, 4, 5, 7, 9, 11].includes(deg)) continue;
    cx.strokeStyle = deg === 0 ? "rgba(63,193,181,.4)" : "rgba(232,246,243,.07)";
    cx.beginPath(); cx.moveTo(44, Y(m)); cx.lineTo(W, Y(m)); cx.stroke();
    if (crowded && deg !== 0 && deg !== 7) continue;
    cx.fillStyle = deg === 0 ? "#3fc1b5" : "rgba(232,246,243,.55)";
    cx.fillText(SARGAM[deg], 8, Y(m));
  }
  const th = Math.max(8, Math.min(16, ((H - 50) / (hi - lo)) * 0.75));
  for (const n of ns) {
    cx.fillStyle = "rgba(232,246,243,.2)";
    cx.strokeStyle = n.score == null ? "rgba(255,255,255,.2)" : pctColor(n.score); cx.lineWidth = 1.5;
    const x0 = X(n.t0), w = Math.max(4, X(n.t1) - x0), y = Y(n.p + game.tuning) - th / 2;
    cx.beginPath(); cx.roundRect ? cx.roundRect(x0, y, w, th, th / 2) : cx.rect(x0, y, w, th); cx.fill(); cx.stroke();
  }
  // words along the bottom, so you can see which word went wrong
  cx.font = "600 14px Poppins"; cx.textBaseline = "alphabetic"; cx.fillStyle = "rgba(240,250,248,.85)";
  let lastEnd = -1;
  for (const w of L.words || []) {
    const xx = Math.max(X(w.t0), lastEnd + 6);
    cx.fillText(w.w, xx, H - 8);
    lastEnd = xx + cx.measureText(w.w).width;
  }
  const pts = game.trace.filter((p) => p.t >= t0 && p.t <= t1);
  let prev = null;
  cx.lineWidth = 3; cx.lineCap = "round";
  for (const p of pts) {
    if (p.m == null) { prev = null; continue; }
    const k = Math.round(p.t / game.cHop);
    const tgt = game.contour[k] ?? (lo + hi) / 2;
    const m = foldTo(p.m, tgt);
    const xy = [X(p.t), Y(clamp(m, lo, hi))];
    // a sudden leap of more than 5 notes between two readings is a tracking blip, not singing: do not join it up
    if (prev && Math.abs(xy[1] - prev[1]) > Math.abs(Y(5) - Y(0))) prev = null;
    if (prev) { cx.strokeStyle = game.contour[k] == null ? "rgba(255,255,255,.5)" : pctColor(1 - Math.abs(m - tgt) / 2.5); cx.beginPath(); cx.moveTo(...prev); cx.lineTo(...xy); cx.stroke(); }
    prev = xy;
  }
  if (!pts.some((p) => p.m != null)) {
    cx.fillStyle = "rgba(232,246,243,.7)"; cx.font = "500 14px Poppins"; cx.textAlign = "center";
    cx.fillText(L.score == null ? "You did not reach this line" : "No voice was detected on this line", W / 2, H / 2 - 10); cx.textAlign = "start";
  }
}

export function computeBadges(a, history) {
  const out = [];
  if (a.partial || a.demo) return out;
  const b = (id, icon, name, desc) => out.push({ id, icon, name, desc });
  if (!history.songsCompleted) b("first", "1", "First steps", "first song completed");
  if (a.sur >= 0.9 && a.saans > 0.7) b("sur", "S", "Pitch perfect", "90%+ pitch");
  if (a.taal >= 0.85) b("taal", "T", "On the beat", "rock-solid timing");
  if (a.maxStreak >= 8) b("josh", "8", "On fire", "8-line streak");
  if (a.ratingsCount["Perfect!"] >= 5) b("kyabaat", "5", "Encore", "five perfect lines");
  if (a.difficulty === "expert" && !a.failed) b("ustad", "U", "Ustad", "finished on Expert");
  return out;
}
