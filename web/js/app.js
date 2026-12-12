// App shell: screens, menus, song library, soundcheck, game + results wiring.
import { SARGAM, WESTERN, clamp, esc, fmtInt, fmtTime, romanize, store, toast } from "./util.js";
import { Mic } from "./pitch.js";
import { Player } from "./audio.js";
import { transposeSong } from "./pitchshift.js";
import { Game } from "./game.js";
import { analyse, computeBadges, grade, renderResults } from "./results.js";
import { loadData } from "./data.js";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

// the pitch detector reads ~85 ms of audio, so it hears a note about 30 ms after it starts;
// a microphone adds its own delay on top, which the player sets in Soundcheck
const DETECTOR_LAG_MS = 30;

const state = {
  songs: [],
  song: null,
  selected: null,
  settings: Object.assign({ lyricSize: 1, difficulty: "medium", latency: 120, nofail: true, meend: true, guideVol: 15, duck: true, translate: false, lyricsOnly: false, snippet: false, lang: "all" }, store.get("settings", {})),
  game: null,
  screen: "songs",
  practiceStart: 0,
  demo: false,
};
delete state.settings.leakK; // speaker calibration is per session (headphones today, speakers tomorrow)
let ctx, mic, player;

// iPhone and iPad: say what kind of sound this is, so the ring/silent switch does not mute the song.
// "playback" for listening only. Once the microphone is in use the browser chooses ("auto"): its own
// microphone setup also ignores the silent switch, and it keeps the music in Bluetooth headphones
// (forcing "play-and-record" sent it to the iPhone speaker even with AirPods in).
// (?session=auto leaves everything to the browser; ?session=record forces "play-and-record" as before.)
const SESSION_MODE = new URLSearchParams(location.search).get("session");
const SESSION_AUTO = SESSION_MODE === "auto";
const MIC_SESSION = SESSION_MODE === "record" ? "play-and-record" : "auto";
function audioSession(type) {
  if (SESSION_AUTO) return;
  try { if (navigator.audioSession && navigator.audioSession.type !== type) navigator.audioSession.type = type; } catch {}
}

function audio() {
  if (!ctx) {
    audioSession("playback");
    ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: "interactive" });
    mic = new Mic(ctx);
    player = new Player(ctx);
    mic.setReference(player.master);
    mic.onLost = () => autoPause("The microphone stopped. Tap Resume to turn it back on.");
    // the system took the sound away (a call, Siri, another app): stop the song cleanly instead of freezing
    ctx.addEventListener("statechange", () => { if (ctx.state !== "running") autoPause(); });
  }
  if (ctx.state !== "running") ctx.resume().catch(() => {});
  return ctx;
}
// Phones only start (or restart) sound from inside a tap. Every tap therefore makes sure the sound
// is awake, and the very first one plays a moment of silence, which is what unlocks it.
let primed = false;
function unlockAudio() {
  if (!ctx) return;
  if (ctx.state !== "running") ctx.resume().catch(() => {});
  if (primed) return;
  primed = true;
  try {
    const s = ctx.createBufferSource();
    s.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
    s.connect(ctx.destination); s.start();
  } catch {}
}
for (const ev of ["touchend", "click", "keydown"]) document.addEventListener(ev, unlockAudio, { capture: true, passive: true });
// one-time reset: guide vocals now default to slightly on for every level
if (!state.settings.guideV3) { state.settings.guideVol = 15; delete state.settings.guide; state.settings.guideV3 = true; store.set("settings", state.settings); }
// one level for everyone (Medium), so the Score means the same thing for every player
state.settings.difficulty = "medium";
const LEVEL = "medium";
const saveSettings = () => store.set("settings", state.settings);
const fmtDelay = (ms) => (ms ? `${(ms / 1000).toFixed(2)} s` : "off");

// ---------------------------------------------------------------- navigation
function go(name) {
  if (name !== "songs") { $("#song-modal").hidden = true; stopChorus(true); }
  if (state.screen === "play" && name !== "play") endGame();
  if (name !== "results") player?.stopPreview();
  $$(".screen").forEach((s) => s.classList.toggle("active", s.id === `screen-${name}`));
  document.body.classList.toggle("playing", name === "play");
  state.screen = name;
  if (name === "songs") loadSongs();
  if (name === "setup") { audio(); unlockAudio(); enterSetup(); }   // inside the tap that brought us here
  if (name !== "setup") stopTuner();
  window.scrollTo(0, 0);
  const scr = $(`#screen-${name}`);
  if (scr) scr.scrollTop = 0;
  syncWake();
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-go]");
  if (b) go(b.dataset.go);
});

// ---------------------------------------------------------------- song list
async function loadSongs() {
  try {
    state.songs = await loadData("songs", "../library/songs.js", { fresh: true });
    // songs kept on this computer only (library/songs-local.js, never committed), if there are any
    const local = await loadData("songs-local", "../library/songs-local.js", { fresh: true }).catch(() => []);
    if (local.length) state.songs = [...state.songs, ...local].sort((a, b) => a.tier - b.tier || a.title.localeCompare(b.title));
  } catch {
    state.songs = [];
    toast("Could not load the song list. Reload the page to try again.");
  }
  renderSongGrid();
  // the last song picked stays loaded (its details open again only when tapped)
  const want = state.songs.find((s) => s.slug === state.selected?.slug)?.slug;
  if (want) selectSong(want);
}

function bestFor(slug, diff) { return store.get(`best:${slug}:${diff}`, null); }
const bestText = (b) => (b.pct != null ? `${Math.round(b.pct * 100)}` : `${fmtInt(b.score)} pts`);

// flat colours for songs without album art
const PALETTES = ["#1f6f69", "#2f5d62", "#2b5a4a", "#24546b", "#3d5a40", "#3e4f66", "#1d7a72"];
function paletteFor(slug) {
  let h = 0;
  for (const ch of slug) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTES[h % PALETTES.length];
}
// a stable "random" crop of the middle of the album art, so the label logos that sit in
// the corners of most covers are cut away; each song gets its own framing
function artCrop(slug) {
  let h = 2166136261;
  for (const c of slug) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  const r = (n) => ((h >>> n) & 1023) / 1023;
  return { x: Math.round(30 + 40 * r(0)), y: Math.round(42 + 18 * r(10)), z: Math.round(160 + 30 * r(20)) };
}

function coverHtml(s, cls = "art cover") {
  // real album artwork when we have it; otherwise a plain colour block with the title on it
  if (s.has_album) {
    const c = artCrop(s.slug);
    return `<div class="${cls} has-album" style="--g:${paletteFor(s.slug)};background-image:url('../library/${encodeURIComponent(s.slug)}/album.jpg?v=${s.has_album}');background-size:${c.z}%;background-position:${c.x}% ${c.y}%" role="img" aria-label="${esc(s.title)} album art"></div>`;
  }
  return `<div class="${cls}" style="--g:${paletteFor(s.slug)}"><div class="ct">${esc(s.title)}</div><div class="cf">${esc(s.film || "")}</div></div>`;
}

let lastCardClick = { slug: null, t: 0 };
// ---------------------------------------------------------------- share your scores
// Every song you have finished, best score first, as plain text with emoji (pastes well into a chat).
function completedScores() {
  const rows = [];
  for (const s of state.songs) {
    // the whole song and its 1-minute snippet each have their own best: both go on the list
    for (const snip of [false, true]) {
      const b = bestFor(s.slug, scoreLevel(snip));
      if (b) rows.push({ slug: s.slug, snip, title: s.title, artist: s.artist || "", b });
    }
  }
  // the Score first; old records from before the Score existed have only points, so they go last
  return rows.sort((x, y) => (y.b.pct ?? -1) - (x.b.pct ?? -1) || (y.b.score || 0) - (x.b.score || 0) || x.title.localeCompare(y.title));
}
const MEDALS = ["🥇", "🥈", "🥉"];
const bandEmoji = (pct) => (pct == null ? "🎵" : pct >= 0.9 ? "🔥" : pct >= 0.75 ? "🌟" : pct >= 0.5 ? "🎶" : "🎵");
// Plain text has no bold, so the song just sung is spelled in Unicode bold letters and digits,
// which look bold wherever the list is pasted (a chat, a text message, an email).
const boldText = (t) => t.replace(/[A-Za-z0-9]/g, (ch) => {
  const c = ch.codePointAt(0);
  return String.fromCodePoint(c <= 57 ? 0x1d7ec + c - 48 : c <= 90 ? 0x1d5d4 + c - 65 : 0x1d5ee + c - 97);
});
const songCount = (rows) => new Set(rows.map((r) => r.slug)).size;
// bold: the run just finished, { slug, snip } (the whole song or its snippet)
function scoresText(rows, bold = null) {
  const lines = rows.map((r, i) => {
    const icon = MEDALS[i] || bandEmoji(r.b.pct);
    const diyas = r.b.diyas ? ` ${"🪔".repeat(r.b.diyas)}` : "";
    const text = `${bestText(r.b)} · ${r.title}${r.artist ? ` (${r.artist})` : ""}${r.snip ? " · 1-min snippet" : ""}`;
    return `${icon} ${bold && r.slug === bold.slug && r.snip === bold.snip ? boldText(text) : text}${diyas}`;
  });
  const n = songCount(rows);
  return [`🎤 My Surtaal scores (${n} song${n === 1 ? "" : "s"})`, "", ...lines].join("\n");
}
function updateCopyScores() { $("#btn-copy-scores").hidden = !completedScores().length; }
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  // (older phones, or a page not served over https: the old way)
  const ta = Object.assign(document.createElement("textarea"), { value: text });
  ta.setAttribute("readonly", ""); ta.style.cssText = "position:fixed;top:0;left:0;opacity:0";
  document.body.append(ta); ta.select(); ta.setSelectionRange(0, text.length);
  let ok = false; try { ok = document.execCommand("copy"); } catch {}
  ta.remove();
  return ok;
}
async function shareScores(bold = null) {
  const rows = completedScores();
  if (!rows.length) return;
  const ok = await copyText(scoresText(rows, bold));
  toast(ok ? `Copied your scores for ${songCount(rows)} song${songCount(rows) === 1 ? "" : "s"}. Paste them anywhere.` : "Could not copy here. Try another browser.");
}
$("#btn-copy-scores").addEventListener("click", () => shareScores());

function renderSongGrid() {
  updateCopyScores();
  const g = $("#song-grid");
  $(".song-tools").hidden = state.songs.length < 6;
  if (!state.songs.length) {
    g.innerHTML = `<div class="empty-detail" style="grid-column:1/-1">No songs yet.</div>`;
    return;
  }
  const q = $("#song-search").value.trim().toLowerCase();
  // language pills: English songs carry the English tag, the rest are Hindi
  const lang = ["hi", "en"].includes(state.settings.lang) ? state.settings.lang : "all";
  const inLang = (s, l) => l === "all" || (songLang(s) === l);
  const matchQ = (s) => !q || `${s.title} ${s.artist || ""} ${s.film || ""}`.toLowerCase().includes(q);
  $$("#lang-filter .lang-pill").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.lang === lang));
    $(".n", b).textContent = state.songs.filter((s) => inLang(s, b.dataset.lang) && matchQ(s)).length;
  });
  const pool = state.songs.filter((s) => inLang(s, lang));
  const shown = pool.filter(matchQ);
  const noun = lang === "en" ? "English songs" : lang === "hi" ? "Hindi songs" : "songs";
  $("#song-count").textContent = q ? `${shown.length} of ${pool.length} ${noun}` : "";
  if (!shown.length) {
    g.innerHTML = `<div class="empty-detail" style="grid-column:1/-1">${q ? `No ${noun} match "${esc(q)}". Try another word${lang === "all" ? "" : " or All"}.` : `No ${noun} yet.`}</div>`;
    return;
  }
  const card = (s) => {
    const best = bestFor(s.slug, LEVEL);
    // small tags on the cover: the songs whose lyrics follow the singer best, and English songs
    // (or the name of a local collection)
    const tags = [s.tier === 1 ? '<span class="card-tag hq">High quality</span>' : "", s.group && !(s.group === "English" && state.settings.lang === "en") ? `<span class="card-tag">${esc(s.group)}</span>` : ""].join("");
    return `<button class="song-card${s.slug === state.selected?.slug ? " selected" : ""}" data-slug="${s.slug}" aria-label="${esc(s.title)}, ${esc(s.artist || "")}${s.tier === 1 ? ", high quality" : ""}${s.group ? `, ${esc(s.group)}` : ""}">
      ${tags ? `<div class="card-tags">${tags}</div>` : ""}
      ${coverHtml(s)}
      <div class="meta"><div class="t">${esc(s.title)}</div><div class="sub-row"><span class="a">${esc(s.artist || "")}</span>${best ? `<span class="best-pts">Best ${bestText(best)}</span>` : ""}</div></div>
    </button>`;
  };
  // one list, A to Z (quality and language are tags on each card)
  g.innerHTML = [...shown].sort((a, b) => a.title.localeCompare(b.title)).map(card).join("");
  $$(".song-card", g).forEach((c) => c.addEventListener("click", async () => {
    // a second click (or tap) on the same card within 450 ms starts the song
    const now = performance.now(), again = lastCardClick.slug === c.dataset.slug && now - lastCardClick.t < 450;
    lastCardClick = { slug: c.dataset.slug, t: now };
    if (again) {
      audio(); unlockAudio();   // inside the tap: phones only start sound from one
      if (state.song?.slug !== c.dataset.slug) await selectSong(c.dataset.slug);
      launch(null, false, $("#btn-sing"));
      return;
    }
    await selectSong(c.dataset.slug);
    openSongModal();
  }));
}
const songLang = (s) => (s.group === "English" ? "en" : "hi");
$$("#lang-filter .lang-pill").forEach((b) => b.addEventListener("click", () => {
  state.settings.lang = b.dataset.lang; saveSettings(); renderSongGrid();
}));
$("#song-search").addEventListener("input", renderSongGrid);
$("#song-search").addEventListener("keydown", (e) => {
  // Enter picks the first match
  if (e.key === "Enter") { const c = $(".song-card"); if (c) selectSong(c.dataset.slug).then(openSongModal); }
});

// ---------------------------------------------------------------- song details (a modal over the list)
let modalOpener = null;
function openSongModal() {
  if (!state.song) return;
  modalOpener = document.activeElement;
  $("#song-modal").hidden = false;
  $("#btn-sing")?.focus({ preventScroll: true });
  playChorus(state.song);
}
function closeSongModal() {
  if ($("#song-modal").hidden) return;
  $("#song-modal").hidden = true;
  stopChorus();
  modalOpener?.focus?.({ preventScroll: true });   // back to the card, without moving the list
}
// A taste of the song while its window is open: the chorus, quietly, fading in; it stops (with a
// short fade) when the window closes or after half a minute. It plays from the same player the
// game uses, so the download is not wasted if you then sing it.
const PREVIEW_VOL = 0.3, PREVIEW_SEC = 30;
let chorus = null;   // the preview playing now: { slug, stopAt }
// ---------------------------------------------------------------- 1-minute snippet
// The minute of the song with the most singing in it, preferring one that holds the chorus (the
// most repeated line). Starts a moment before a line and ends just after one, never mid-line.
const SNIPPET_SEC = 60;
const sungLines = (full) => full.lines.filter((l) => !l.alaap && !l.hidden && l.words?.length);
function snippetWindow(full) {
  if (full._snip !== undefined) return full._snip;
  const ls = sungLines(full);
  const norm = (t) => t.toLowerCase().replace(/[^a-z]/g, "");
  const count = new Map();
  for (const l of ls) count.set(norm(l.text), (count.get(norm(l.text)) || 0) + 1);
  const hookN = Math.max(0, ...count.values());
  let best = null;
  for (let i = 0; i < ls.length; i++) {
    const a = Math.max(0, ls[i].t0 - 1.5);
    let sung = 0, hook = false, last = null;
    for (let j = i; j < ls.length && ls[j].t1 <= a + SNIPPET_SEC; j++) {
      sung += ls[j].t1 - ls[j].t0; last = ls[j];
      if (hookN > 1 && count.get(norm(ls[j].text)) === hookN) hook = true;
    }
    if (!last) continue;
    const score = sung + (hook ? 8 : 0);
    if (!best || score > best.score) best = { a, b: Math.min(full.duration || 1e9, last.t1 + 1.5), score };
  }
  // (a song barely longer than a minute has no snippet: sing it all)
  full._snip = best && (full.duration || 0) > SNIPPET_SEC + 15 ? { a: best.a, b: best.b } : null;
  return full._snip;
}
// the song cut down to its snippet: only the lines and notes inside it are sung and scored
function clipSong(song, w) {
  const lines = song.lines.filter((l) => l.t0 >= w.a - 0.01 && l.t1 <= w.b + 0.01);
  const notes = song.notes.filter((n) => n.t0 >= w.a - 0.2 && n.t0 < w.b);
  return { ...song, lines, notes };
}
const scoreLevel = (snippet) => (snippet ? `${LEVEL}:snippet` : LEVEL);   // a snippet keeps its own best

function chorusStart(full) {
  const norm = (t) => t.toLowerCase().replace(/[^a-z]/g, "");
  const sung = full.lines.filter((l) => !l.alaap && l.text);
  const count = new Map();
  for (const l of sung) count.set(norm(l.text), (count.get(norm(l.text)) || 0) + 1);
  // the most repeated line is the hook; the first time it comes
  let best = null;
  for (const l of sung) {
    const c = count.get(norm(l.text));
    if (c > 1 && (!best || c > count.get(norm(best.text)))) best = l;
  }
  const at = (best || sung[0])?.t0 ?? 0;
  return Math.max(0, at - 1);
}
// (in the key chosen for this song: a new key starts it again, in that key, with a quicker fade-in)
async function playChorus(full, quick = false) {
  stopChorus(true);
  if (!full) return;
  audio(); unlockAudio();   // inside the tap that opened the window
  const me = (chorus = { slug: full.slug });
  try { await player.load(full.slug); } catch { return; }
  if (chorus !== me || $("#song-modal").hidden) return;   // closed (or another song) while it loaded
  if (player.key) await player.setKey(0);
  if (chorus !== me) return;
  player.setGuide(1);   // the real song, singer included
  const g = player.master.gain, k = keyFor(full.slug), from = chorusStart(full);
  g.cancelScheduledValues(ctx.currentTime); g.setValueAtTime(0, ctx.currentTime);
  if (k) { if (!(await player.playInKey(k, from, PREVIEW_SEC, () => chorus === me && !$("#song-modal").hidden))) return; }
  else player.play(from);
  const t = ctx.currentTime;
  g.cancelScheduledValues(t); g.setValueAtTime(0, t); g.linearRampToValueAtTime(PREVIEW_VOL, t + (quick ? 0.25 : 1.2));
  me.stopAt = setTimeout(() => stopChorus(), PREVIEW_SEC * 1000);
}
// now: stop at once (starting the game, leaving the list); otherwise a short fade
function stopChorus(now = false) {
  const me = chorus;
  chorus = null;
  if (!me || !player) return;
  clearTimeout(me.stopAt);
  if (!player.playing || state.screen === "play") return;
  if (now) { player.stop(false); return; }
  player.fadeOut(0.4);
  setTimeout(() => { if (!chorus && state.screen !== "play" && state.screen !== "setup") player.stop(false); }, 450);
}

$("#song-modal-close").addEventListener("click", closeSongModal);
$("#song-modal").addEventListener("click", (e) => { if (e.target === e.currentTarget) closeSongModal(); });   // a tap outside the box
document.addEventListener("keydown", (e) => { if (e.code === "Escape" && !$("#song-modal").hidden) { e.preventDefault(); closeSongModal(); } });

async function selectSong(slug) {
  const s = state.songs.find((x) => x.slug === slug);
  if (!s) return;
  state.selected = s;
  $$(".song-card").forEach((c) => c.classList.toggle("selected", c.dataset.slug === slug));
  const full = await loadData(`${slug}/song`, `../library/${slug}/song.js`, { fresh: true });
  if (state.selected?.slug !== slug) return;
  for (const l of full.lines) { l.text = romanize(l.text); l.words?.forEach((w) => { w.w = romanize(w.w); }); }
  state.song = full;
  // English translation: an optional, local-only file (library/<slug>/translation.js)
  // (lines: a free translation per line; words: a word-by-word gloss that moves with the sung words)
  full.translation = null; full.translationWords = null;
  loadData(`${slug}/translation`, `../library/${slug}/translation.js`, { fresh: true })
    .then((t) => { if (state.song === full) { full.translation = t?.lines || null; full.translationWords = t?.words || null; } })
    .catch(() => {});
  const bestRow = (label, b) => (b ? `<tr><td>${label}</td><td><span class="gold">${"★".repeat(b.diyas)}</span>${"☆".repeat(5 - b.diyas)}  ${bestText(b)}</td></tr>` : "");
  const win = snippetWindow(full);
  const rows = bestRow("Your best", bestFor(slug, LEVEL)) + (win ? bestRow("Snippet best", bestFor(slug, scoreLevel(true))) : "");
  const span = full.range ? full.range[1] - full.range[0] : null;
  $("#song-detail").innerHTML = `<div class="panel">
    ${coverHtml(s, "detail-hero cover")}
    <div class="detail-body">
      <h3>${esc(full.title)}</h3>
      <div class="sub">${esc(full.artist || "")}${full.film ? ` · <i>${esc(full.film)}</i>` : ""}</div>
      <div class="facts">
        <div class="fact"><small>Length</small><b>${fmtTime(full.duration)}</b></div>
        <div class="fact"><small>Range</small><b>${span != null ? `${span} notes` : "n/a"}</b></div>
      </div>
      <div class="key-row">
        <span class="key-label">Key</span>
        <button class="btn-icon key-btn" data-d="-1" type="button" aria-label="Lower the key">&minus;</button>
        <b class="key-val" id="key-val"></b>
        <button class="btn-icon key-btn" data-d="1" type="button" aria-label="Raise the key">+</button>
        <span class="key-note" id="key-note"></span>
      </div>
      <div class="seg-row" role="group" aria-label="Singer's voice">
        <span class="key-label">Vocals</span>
        ${VOCALS.map((v) => `<button class="seg-btn vocal-btn" data-v="${v.vol}" type="button" title="${v.tip}">${v.label}</button>`).join("")}
      </div>
      ${win ? `<div class="seg-row" role="group" aria-label="How much of the song">
        <span class="key-label">Length</span>
        <button class="seg-btn len-btn" data-snip="0" type="button" title="Sing the whole song">Full song</button>
        <button class="seg-btn len-btn" data-snip="1" type="button" title="Just the best minute: ${fmtTime(win.a)} to ${fmtTime(win.b)}">1-min snippet</button>
        <span class="key-note snip-note" id="snip-note"></span>
      </div>` : ""}
      <label class="check lyrics-only-opt" title="Hide the pitch graph and show just the lyrics, like a classic karaoke screen (your singing is still scored)"><input type="checkbox" id="opt-lyrics-only"> Lyrics only (hide the pitch graph)</label>
      ${rows ? `<table class="best-table">${rows}</table>` : ""}
      <div class="detail-actions">
        <button class="btn btn-primary btn-lg" id="btn-sing">Sing this song</button>
      </div>
    </div></div>`;
  $("#btn-sing").onclick = () => launch(null, false, $("#btn-sing"));
  // change the key before starting: remembered for this song
  const showKey = () => {
    const k = keyFor(full.slug);
    $("#key-val").textContent = WESTERN[(((full.tonic + k) % 12) + 12) % 12];
    $("#key-note").textContent = k ? `${k > 0 ? "+" : "\u2212"}${Math.abs(k)} semitone${Math.abs(k) > 1 ? "s" : ""} (original ${WESTERN[full.tonic]})` : "original key";
    $$("#song-detail .key-btn").forEach((b) => { b.disabled = Math.abs(k + +b.dataset.d) > KEY_MAX; });
  };
  $$("#song-detail .key-btn").forEach((b) => b.addEventListener("click", () => {
    const k = Math.max(-KEY_MAX, Math.min(KEY_MAX, keyFor(full.slug) + +b.dataset.d));
    store.set(`key:${full.slug}`, k);
    showKey();
    playChorus(full, true);   // hear it in the new key straight away
  }));
  showKey();
  // how loud the original singer is under you: none, quiet (the default) or full; one choice for every song
  const showVocals = () => {
    const cur = vocalChoice(state.settings.guideVol);
    $$("#song-detail .vocal-btn").forEach((b) => b.setAttribute("aria-pressed", String(+b.dataset.v === cur.vol)));
  };
  $$("#song-detail .vocal-btn").forEach((b) => b.addEventListener("click", () => {
    state.settings.guideVol = +b.dataset.v; saveSettings(); showVocals();
  }));
  showVocals();
  // the whole song, or the best minute of it (remembered for every song)
  const showLen = () => {
    $$("#song-detail .len-btn").forEach((b) => b.setAttribute("aria-pressed", String(+b.dataset.snip === (state.settings.snippet ? 1 : 0))));
    const n = $("#snip-note");
    if (n && win) n.textContent = state.settings.snippet ? `${fmtTime(win.a)} to ${fmtTime(win.b)}` : "";
  };
  $$("#song-detail .len-btn").forEach((b) => b.addEventListener("click", () => { state.settings.snippet = b.dataset.snip === "1"; saveSettings(); showLen(); }));
  showLen();
  $("#opt-lyrics-only").checked = !!state.settings.lyricsOnly;
  $("#opt-lyrics-only").onchange = (e) => { state.settings.lyricsOnly = e.target.checked; saveSettings(); };
}
const VOCALS = [
  { label: "None", vol: 0, tip: "Just the music: you are the only singer" },
  { label: "Quiet", vol: 15, tip: "The original singer, quietly, to follow along" },
  { label: "Full", vol: 100, tip: "The original singer at full volume" },
];
// the nearest of the three to a volume saved by an older version
const vocalChoice = (v) => VOCALS.reduce((a, b) => (Math.abs(b.vol - v) < Math.abs(a.vol - v) ? b : a));
const KEY_MAX = 6;
function keyFor(slug) { return Math.max(-KEY_MAX, Math.min(KEY_MAX, store.get(`key:${slug}`, 0) | 0)); }

// ---------------------------------------------------------------- setup / soundcheck
function enterSetup() {
  if (!state.song) { go("songs"); return; }
  const S = state.settings;
  $("#setup-song-title").textContent = `${state.song.title}  ·  key of ${WESTERN[state.song.tonic]}`;
  $("#latency").value = S.latency; $("#latency-val").textContent = fmtDelay(S.latency);
  $("#opt-duck").checked = S.duck;
  setLyricSize(S.lyricSize ?? 1);
  $("#guide-vol").value = S.guideVol; $("#guide-vol-val").textContent = S.guideVol ? `${S.guideVol}%` : "off";
  autoMic();
}

// turn the microphone on by itself; only offer a button when the browser needs one
async function autoMic() {
  if (mic?.micAnalyser && !mic.alive()) mic.drop();   // taken away while the page was in the background
  if (mic?.micAnalyser) {
    mic.useMic(); await calibrateMic(); startTuner();
    $("#mic-status").textContent = "Microphone ready.";
    $("#btn-mic").hidden = true;
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) { enableMic(true); return; }   // explains why, no button
  let perm = "prompt";
  try { perm = (await navigator.permissions?.query({ name: "microphone" }))?.state || "prompt"; } catch {}
  if (perm === "denied") return micNeedsHelp();
  $("#mic-status").textContent = "Turning on your microphone...";
  if (!(await enableMic(true))) micNeedsHelp();
}
function micNeedsHelp() {
  $("#mic-status").textContent = "Surtaal needs your microphone to hear you sing.";
  $("#btn-mic").hidden = false;
}

function setLyricSize(n) {
  state.settings.lyricSize = n; saveSettings();
  $$("#lyr-seg button").forEach((b) => { b.classList.toggle("on", +b.dataset.size === n); b.setAttribute("aria-pressed", +b.dataset.size === n); });
}
$$("#lyr-seg button").forEach((b) => b.addEventListener("click", () => setLyricSize(+b.dataset.size)));
$("#guide-vol").addEventListener("input", (e) => {
  const v = +e.target.value; state.settings.guideVol = v;
  $("#guide-vol-val").textContent = v ? `${v}%` : "off"; saveSettings();
});
$("#latency").addEventListener("input", (e) => { state.settings.latency = +e.target.value; $("#latency-val").textContent = fmtDelay(+e.target.value); saveSettings(); });
$("#opt-duck").addEventListener("change", (e) => { state.settings.duck = e.target.checked; saveSettings(); });

async function enableMic(quiet = false) {
  audio();
  if (!navigator.mediaDevices?.getUserMedia) {
    // browsers only offer the microphone on a secure (https) address
    $("#mic-status").textContent = "This browser will not share the microphone with this page. Open Surtaal from an https address, or watch the Demo.";
    $("#btn-mic").hidden = true;
    if (!quiet) toast("The microphone is not available here. You can still watch the Demo.");
    return false;
  }
  if (mic.micAnalyser && !mic.alive()) mic.drop();
  try {
    audioSession(MIC_SESSION);
    await mic.start();
    rememberDevices();
    mic.needsCal = true;
    $("#mic-status").textContent = "Listening. Checking the room noise...";
    await calibrateMic();
    $("#mic-status").textContent = "Microphone ready.";
    $("#btn-mic").hidden = true;
    hideMicBanner();
    if (state.screen === "setup") startTuner();
    return true;
  } catch {
    if (!mic.micAnalyser) audioSession("playback");
    if (quiet) return false;
    $("#mic-status").textContent = "Microphone blocked. Allow mic access in your browser settings, then tap Enable microphone again.";
    $("#btn-mic").hidden = false;
    toast("Microphone access is needed for scoring.");
    return false;
  }
}
$("#btn-mic").addEventListener("click", () => enableMic());

// The room-noise check needs the sound running, and browsers keep it asleep until the first tap.
// A microphone turned on with the page (no tap yet) is therefore checked the first time a song starts.
async function calibrateMic() {
  if (!mic?.needsCal || !mic.micAnalyser) return;
  if (ctx.state !== "running") { try { await ctx.resume(); } catch {} }
  if (ctx.state !== "running") return;
  mic.needsCal = false;
  await mic.calibrate();
}

// ---------------------------------------------------------------- microphone on the home page
// Turned on as soon as the song list opens. Where access is already granted this is silent;
// otherwise the browser asks right away, and the banner only shows if that did not work.
function showMicBanner(text, button = true) {
  $("#mic-banner-text").textContent = text;
  $("#btn-mic-home").hidden = !button;
  $("#mic-banner").hidden = false;
}
function hideMicBanner() { $("#mic-banner").hidden = true; }
let micPerm = null;
async function homeMic() {
  if (mic?.micAnalyser && mic.alive()) { hideMicBanner(); return; }
  if (mic?.micAnalyser) mic.drop();   // taken away while the page was in the background
  if (!navigator.mediaDevices?.getUserMedia) {
    showMicBanner("The microphone only works when Surtaal is opened from an https address. You can still watch the Demo.", false);
    return;
  }
  let perm = "prompt";
  try {
    micPerm ??= await navigator.permissions?.query({ name: "microphone" });
    perm = micPerm?.state || "prompt";
    if (micPerm && !micPerm.onchange) micPerm.onchange = () => { if (state.screen === "songs") homeMic(); };
  } catch {}
  if (perm === "denied") { showMicBanner("Microphone access is blocked for this site. Allow it in your browser settings, then reload the page."); return; }
  if (!(await enableMic(true))) showMicBanner("Surtaal needs your microphone to hear you sing.");
}
$("#btn-mic-home").addEventListener("click", async () => {
  if (await enableMic()) { hideMicBanner(); toast("Microphone on. Pick a song and sing!"); }
});

$("#btn-speaker").addEventListener("click", async () => {
  audio();
  if (!mic.micAnalyser && !(await enableMic())) return;
  const b = $("#btn-speaker"), out = $("#speaker-result");
  b.disabled = true;
  stopTuner();
  out.textContent = "Loading the song...";
  try { await player.load(state.song.slug); }
  catch (e) { out.textContent = /audio-key/.test(e.message) ? e.message : "Could not load the song audio."; b.disabled = false; return; }
  if (state.screen !== "setup") { b.disabled = false; return; }
  out.textContent = "Stay quiet for 4 seconds while the music plays...";
  const from = Math.max(0, state.song.lines[Math.floor(state.song.lines.length / 3)]?.t0 ?? 30);
  const k = await mic.calibrateSpeakers(player, from, 4);
  const db = k > 0 ? Math.round(20 * Math.log10(k)) : -99;
  out.textContent = k < 0.03 ? "Very little music reaches your mic (headphones or good echo cancellation). You're all set."
    : k < 0.4 ? `Speakers detected. Surtaal will filter the music out of your mic. Sing at a normal, confident volume.`
    : `A lot of music reaches your mic. Turn the volume down a little or move closer to the mic, then check again.`;
  b.disabled = false;
  if (state.screen === "setup") startTuner();
});

let tunerRaf = null;
function startTuner() {
  stopTuner();
  $("#tuner").classList.add("live");
  const tonic = state.song?.tonic ?? 0, tuning = state.song?.tuning ?? 0;
  // a four-octave meter (C2 to C6: a low male voice to a high female one), so singing
  // higher always moves the marker further right; ticks mark every Sa
  const LO = 36, HI = 84, pos = (m) => clamp((m - LO) / (HI - LO), 0, 1) * 100;
  const bar = $("#range-bar"), marker = $("#range-marker");
  bar.querySelectorAll(".range-sa").forEach((e) => e.remove());
  for (let m = LO + ((tonic - LO) % 12 + 12) % 12; m <= HI; m += 12) {
    const t = document.createElement("span");
    t.className = "range-sa"; t.style.left = `${pos(m)}%`;
    bar.appendChild(t);
  }
  let smooth = null, quiet = 0;
  const tick = () => {
    if (state.screen !== "setup") { tunerRaf = null; return; }
    const r = mic.read();
    $("#level-fill").style.width = `${clamp(r.rms * 600, 0, 100)}%`;
    if (r.midi != null) {
      // heavy smoothing: show where the voice is, not every wobble
      smooth = smooth == null || Math.abs(r.midi - smooth) > 7 ? r.midi : smooth * 0.85 + r.midi * 0.15;
      quiet = 0;
      const m = smooth - tuning;
      $("#tuner-sargam").textContent = SARGAM[(((Math.round(m) - tonic) % 12) + 12) % 12];
      marker.style.left = `${pos(m)}%`;
      marker.classList.add("on");
    } else if (++quiet > 30) {  // half a second of silence: let the marker rest where it was
      smooth = null;
      marker.classList.remove("on");
    }
    tunerRaf = requestAnimationFrame(tick);
  };
  tick();
}
function stopTuner() { if (tunerRaf) cancelAnimationFrame(tunerRaf); tunerRaf = null; }

async function launch(practiceLine = null, demo = false, button = null) {
  audio(); unlockAudio();
  stopChorus(true);
  state.demo = demo;
  const btn = button || (demo ? $("#btn-demo") : practiceLine == null ? $("#btn-start") : $("#btn-practice"));
  const orig = btn.innerHTML;
  btn.disabled = true; btn.innerHTML = "Loading song...";
  if (demo) mic.useNode(player.vocTap);
  else {
    if (mic.micAnalyser && !mic.alive()) mic.drop();
    if (!mic.micAnalyser) { if (!(await enableMic())) { btn.disabled = false; btn.innerHTML = orig; return; } }
    else mic.useMic();
    await calibrateMic();
  }
  try {
    await player.load(state.song.slug);
    const k = keyFor(state.song.slug);
    if (k !== (player.key || 0)) { btn.innerHTML = "Changing the key..."; await new Promise((r) => setTimeout(r, 30)); await player.setKey(k); }
  }
  catch (e) { toast(/audio-key/.test(e.message) ? e.message : "Could not load the song audio."); btn.disabled = false; btn.innerHTML = orig; return; }
  btn.disabled = false; btn.innerHTML = orig;
  stopTuner();
  startGame(practiceLine);
}
$("#btn-start").addEventListener("click", () => launch(null));
$("#btn-demo").addEventListener("click", () => launch(null, true));
$("#btn-practice").addEventListener("click", () => launch(state.practiceStart || firstSungLine()));
function firstSungLine() { return Math.max(0, state.song.lines.findIndex((l) => !l.alaap)); }

// ---------------------------------------------------------------- game
const els = {
  canvas: $("#lane"), stage: $(".stage"), countdown: $("#countdown"), rating: $("#rating-pop"), hint: $("#live-hint"),
  score: $("#hud-score"), acc: $("#hud-acc"), josh: $("#hud-josh"), mehfil: $("#mehfil-marker"),
  progress: $("#hud-progress"), prLineNo: $("#pr-line-no"), prLast: $("#pr-last"), prMode: $("#pr-mode"),
  micPill: $("#mic-pill"), skip: $("#skip-chip"), skipLeft: $("#skip-left"),
};

function startGame(practiceLine = null) {
  endGame();
  const S = state.settings;
  go("play");
  $("#hud-title").textContent = state.song.title;
  $("#hud-diff").textContent = practiceLine != null ? "Practice mode" : state.demo ? "Demo" : "";
  $("#practice-bar").classList.toggle("on", practiceLine != null);
  $(".hud-meters").style.visibility = practiceLine != null ? "hidden" : "visible";
  $(".hud-score").style.visibility = practiceLine != null ? "hidden" : "visible";
  $("#btn-to-practice").hidden = practiceLine != null;
  $("#btn-end").hidden = practiceLine != null;            // practice has no end-of-song feedback
  $("#btn-restart").textContent = practiceLine != null ? "Start this line again" : "Restart song";
  els.micPill.hidden = state.demo;
  const guide = S.guideVol / 100;
  player.setGuide(state.demo ? 1 : guide);
  const win = S.snippet && practiceLine == null ? snippetWindow(state.song) : null;
  if (win) $("#hud-diff").textContent = state.demo ? "Demo · 1-min snippet" : "1-min snippet";
  const song = transposeSong(state.song, player.key || 0);
  state.game = new Game({
    song: win ? clipSong(song, win) : song,
    opts: { difficulty: S.difficulty, latency: state.demo ? DETECTOR_LAG_MS : S.latency, demo: state.demo, nofail: S.nofail, duck: S.duck, translate: S.translate, lyricsOnly: !!S.lyricsOnly,
      snippet: !!win, from: win?.a, until: win?.b,
      practiceLine, lyricSize: S.lyricSize, lyricShift: store.get(`lyrShift:${state.song.slug}`, 0), practiceGuide: Math.max(guide, 0.3) },
    player, mic, els,
    onEnd: showResults,
    onFail: () => { $("#fail-overlay").hidden = false; $("#btn-fail-results").focus({ preventScroll: true }); syncWake(); },
    onSpeakers: () => {
      // speakers: the guide singer leaks into the mic, so keep it quiet
      if (guide > 0.15) { player.setGuide(0.15); toast("Speakers detected: guide vocals turned down so Surtaal hears you, not the singer."); }
    },
    onPracticeResult: (line, s) => {
      const k = `practice:${state.song.slug}:${line}`;
      if (s > store.get(k, 0)) store.set(k, s);
    },
  });
  requestAnimationFrame(() => { state.game?.start(3); syncWake(); });
}

function endGame() {
  if (state.game) { state.game.destroy(); state.game = null; }
  $("#pause-overlay").hidden = true;
  $("#fail-overlay").hidden = true;
  syncWake();
}

async function togglePause() {
  const g = state.game;
  if (!g || g.finished || !$("#fail-overlay").hidden) return;
  const ov = $("#pause-overlay");
  if (ov.hidden) { g.pause(); ov.hidden = false; showLyricShift(); showPauseSettings(); $("#btn-resume").focus({ preventScroll: true }); syncWake(); return; }
  if (keyBusy) return;   // still moving the song to the new key
  audio();
  if (!state.demo && !mic.alive()) {
    // the microphone was taken away while paused (a call, another app): ask for it again
    mic.drop();
    const b = $("#btn-resume");
    b.disabled = true;
    let ok = true;
    try { await mic.start(); rememberDevices(); } catch { ok = false; }
    b.disabled = false;
    if (state.game !== g || ov.hidden) return;
    if (!ok) { toast("Surtaal could not turn the microphone back on. Check that no other app is using it, then tap Resume."); return; }
  }
  ov.hidden = true; g.resume(); document.activeElement?.blur?.(); syncWake();
}
// pause without being asked (app in the background, sound or microphone taken away)
function autoPause(msg) {
  if (state.screen !== "play" || !state.game?.running || !$("#pause-overlay").hidden) return;
  togglePause();
  if (msg) toast(msg, 5000);
}

// fine-tune lyric timing by ear, saved per song ([ and ] keys, or the buttons in the pause menu)
function nudgeLyrics(d) {
  const g = state.game;
  if (!g) return 0;
  const k = `lyrShift:${g.song.slug}`;
  const v = clamp(Math.round((store.get(k, 0) + d) * 100) / 100, -2, 2);
  store.set(k, v); g.opts.lyricShift = v;
  showLyricShift();
  return v;
}
// English translation under the lyrics: off unless ticked on the song list
$("#opt-translate").checked = !!state.settings.translate;
$("#opt-translate").addEventListener("change", (e) => {
  state.settings.translate = e.target.checked; saveSettings();
  state.game?.setTranslate(e.target.checked);
});

// ---------------------------------------------------------------- song settings in the pause menu
// Key, vocals and translation, as on the song's window before you sing; saved the same way.
let keyBusy = false;
function showPauseSettings() {
  const g = state.game;
  if (!g) return;
  const song = state.song, k = keyFor(song.slug);
  $("#pause-key-val").textContent = WESTERN[(((song.tonic + k) % 12) + 12) % 12];
  $("#pause-key-note").textContent = keyBusy ? "Changing the key..." : k ? `${k > 0 ? "+" : "\u2212"}${Math.abs(k)} (original ${WESTERN[song.tonic]})` : "original key";
  $$(".pause-settings .key-btn").forEach((b) => { b.disabled = keyBusy || Math.abs(k + +b.dataset.d) > KEY_MAX; });
  $(".pause-settings").classList.toggle("busy", keyBusy);
  $("#btn-resume").disabled = keyBusy;
  // the demo is the original singer, so there is no guide voice to choose
  $("#pause-vocals").hidden = state.demo;
  const cur = vocalChoice(state.settings.guideVol);
  $$("#pause-vocals .vocal-btn").forEach((b) => b.setAttribute("aria-pressed", String(+b.dataset.v === cur.vol)));
  $("#pause-translate-row").hidden = !g.hasTranslation;
  $("#pause-translate").checked = !!state.settings.translate;
  $("#pause-lyrics-only").checked = !!state.settings.lyricsOnly;
}
$("#pause-lyrics-only").addEventListener("change", (e) => {
  state.settings.lyricsOnly = e.target.checked; saveSettings();
  state.game?.setLyricsOnly(e.target.checked);
});
$("#pause-vocals").insertAdjacentHTML("beforeend", VOCALS.map((v) => `<button class="seg-btn vocal-btn" data-v="${v.vol}" type="button" title="${v.tip}">${v.label}</button>`).join(""));
$$("#pause-vocals .vocal-btn").forEach((b) => b.addEventListener("click", () => {
  const v = +b.dataset.v;
  state.settings.guideVol = v; saveSettings();
  const g = state.game;
  if (g && !state.demo) { player.setGuide(v / 100); g.opts.practiceGuide = Math.max(v / 100, 0.3); }
  showPauseSettings();
}));
$("#pause-translate").addEventListener("change", (e) => {
  state.settings.translate = e.target.checked; saveSettings();
  $("#opt-translate").checked = e.target.checked;
  state.game?.setTranslate(e.target.checked);
});
// A new key re-pitches the whole song, which takes a moment on a phone: taps while it works are
// gathered, and the song moves once to wherever you end up. Resume waits for it.
$$(".pause-settings .key-btn").forEach((b) => b.addEventListener("click", async () => {
  const g = state.game;
  if (!g || keyBusy) return;
  const slug = state.song.slug;
  store.set(`key:${slug}`, Math.max(-KEY_MAX, Math.min(KEY_MAX, keyFor(slug) + +b.dataset.d)));
  keyBusy = true; showPauseSettings();
  try {
    for (let tries = 0; tries < 6 && state.game === g; tries++) {
      const want = keyFor(slug), have = player.key || 0;
      if (want === have) break;
      await new Promise((r) => setTimeout(r, 120));   // let a second quick tap land first
      if (keyFor(slug) !== want) continue;
      await player.setKey(want);
      if ((player.key || 0) !== want) throw new Error("key not changed");
      if (state.game === g) g.retune(want - have);
    }
  } catch { toast("Could not change the key. Try again, or restart the song."); }
  keyBusy = false;
  if (state.game === g) {
    showPauseSettings();
    g.render(g.viewTime(), g.viewTime() - g.evalTime());   // show the notes in their new place
  }
}));

function showLyricShift() {
  const v = state.game?.opts.lyricShift || 0;
  $("#lyr-shift-val").textContent = v === 0 ? "on time" : `${Math.abs(v).toFixed(2)} s ${v > 0 ? "earlier" : "later"}`;
}
$("#lyr-earlier").addEventListener("click", () => nudgeLyrics(0.05));
$("#lyr-later").addEventListener("click", () => nudgeLyrics(-0.05));

// keep the screen awake while a song is playing (phones dim and lock after a few seconds without a touch)
let wakeLock = null, wakeBusy = false;
async function syncWake() {
  if (!navigator.wakeLock || wakeBusy) return;
  const want = () => state.screen === "play" && !!state.game?.running && !document.hidden;
  if (want() && !wakeLock) {
    wakeBusy = true;
    try {
      const l = await navigator.wakeLock.request("screen");
      wakeLock = l;
      l.addEventListener("release", () => { if (wakeLock === l) wakeLock = null; });
    } catch {}
    wakeBusy = false;
    if (!want()) syncWake();
  } else if (!want() && wakeLock) {
    const l = wakeLock; wakeLock = null;
    l.release().catch(() => {});
  }
}

// Headphones plugged in or pulled out, Bluetooth connecting: what reaches the microphone changes.
let deviceSig = null;
async function deviceSignature() {
  try { return (await navigator.mediaDevices.enumerateDevices()).map((d) => `${d.kind}:${d.deviceId}:${d.label}`).sort().join("|"); } catch { return null; }
}
async function rememberDevices() { deviceSig = await deviceSignature(); }
navigator.mediaDevices?.addEventListener?.("devicechange", async () => {
  if (!mic?.micAnalyser) return;
  const sig = await deviceSignature();
  if (sig === deviceSig) return;   // nothing really changed (some browsers announce twice)
  const first = deviceSig == null;
  deviceSig = sig;
  if (first) return;
  mic.resetLeak();
  if (!state.demo) autoPause("Your headphones or microphone changed, so the song is paused.");
});
$("#btn-pause").addEventListener("click", togglePause);
$("#btn-resume").addEventListener("click", togglePause);
$("#btn-end").addEventListener("click", () => { $("#pause-overlay").hidden = true; state.game?.finish(); });
$("#btn-restart").addEventListener("click", async () => {
  const pr = state.game?.practice ? state.game.prLine : null;
  if (!state.demo && !mic.alive()) { mic.drop(); if (!(await enableMic())) return; }
  startGame(pr);
});
$("#btn-quit").addEventListener("click", () => { endGame(); go("songs"); });
$("#btn-to-practice").addEventListener("click", () => {
  const g = state.game;
  const t = g ? g.evalTime() : 0;
  const li = g ? g.lines.findIndex((L) => t < L.t1 && !L.alaap) : 0;
  launch(li < 0 ? 0 : li);
});
$("#btn-fail-retry").addEventListener("click", () => $("#btn-restart").click());
$("#btn-fail-results").addEventListener("click", () => { $("#fail-overlay").hidden = true; state.game?.finish(); });
els.skip.addEventListener("click", () => state.game?.skipGap());
$("#pr-prev").addEventListener("click", () => practiceMove(-1));
$("#pr-next").addEventListener("click", () => practiceMove(1));
function practiceMove(d) {
  const g = state.game;
  if (!g?.practice || !$("#pause-overlay").hidden) return;
  g.pause();
  g.setPracticeLine(g.prLine + d);
  g.resume();
}

document.addEventListener("keydown", (e) => {
  if (state.screen !== "play" || !state.game) return;
  const g = state.game;
  if (e.code === "Escape" || e.key === "p") { e.preventDefault(); togglePause(); return; }
  if (!$("#pause-overlay").hidden || !$("#fail-overlay").hidden) return;
  if (g.practice && e.code === "ArrowRight") practiceMove(1);
  else if (g.practice && e.code === "ArrowLeft") practiceMove(-1);
  else if (e.code === "ArrowRight") g.skipGap();
  else if (e.key === "[" || e.key === "]") {
    const v = nudgeLyrics(e.key === "]" ? 0.05 : -0.05);
    toast(v === 0 ? "Lyrics timing: back to normal" : `Lyrics ${Math.abs(v).toFixed(2)} s ${v > 0 ? "earlier" : "later"}  (press [ or ] to adjust)`, 1800);
  }
});
// keep keyboard focus inside an open dialog (pause, crowd walked out)
document.addEventListener("keydown", (e) => {
  if (e.key !== "Tab") return;
  const ov = $$(".overlay").find((o) => !o.hidden);
  if (!ov) return;
  const items = $$("button", ov).filter((b) => !b.hidden && !b.disabled);
  if (!items.length) return;
  const i = items.indexOf(document.activeElement);
  e.preventDefault();
  items[(i + (e.shiftKey ? -1 : 1) + items.length) % items.length].focus();
});
window.addEventListener("resize", () => state.game?.resize());
window.addEventListener("orientationchange", () => setTimeout(() => state.game?.resize(), 300));   // older iPhones report the new size late
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { autoPause(); syncWake(); return; }
  // back in front: wake the sound up again where the browser allows it without a tap (the next tap does it otherwise)
  if (ctx && ctx.state !== "running") ctx.resume().catch(() => {});
  if (state.screen === "setup" && mic?.micAnalyser && !mic.alive()) autoMic();
  if (state.screen === "songs") homeMic();
});
window.addEventListener("pagehide", () => autoPause());

// ---------------------------------------------------------------- results
function showResults(game) {
  const a = analyse(game);
  const slug = game.song.slug, diff = game.opts.snippet ? `${game.opts.difficulty}:snippet` : game.opts.difficulty;   // a snippet keeps its own best
  const history = store.get("history", { songsCompleted: 0, seconds: 0, points: 0 });
  const prev = store.get(`last:${slug}:${diff}`, null);
  const prevBestRec = bestFor(slug, diff);
  const prevBest = prevBestRec?.pct ?? null;
  const badges = computeBadges(a, history);
  const g = grade(a);
  state.game = null;
  go("results");
  $("#results-title").textContent = (a.demo ? "Demo results" : "Your performance") + (game.opts.snippet ? " (1-min snippet)" : "");
  renderResults($("#results"), game, a, {
    prev, prevBest, badges,
    onPractice: (line) => launch(line),
    onLatency: (ms) => { state.settings.latency = clamp(state.settings.latency + ms, 0, 600); saveSettings(); toast(`Voice delay correction is now ${fmtDelay(state.settings.latency)}.`); },
    onListen: (kind, L) => listen(kind, L, game),
  });
  if (!a.demo) {
    if (!a.partial) {
      // the best run is the one with the highest Score (older records, saved before the Score existed, have only points)
      const pct = a.accuracy ?? 0;
      if (!prevBestRec || prevBest == null || pct > prevBest) store.set(`best:${slug}:${diff}`, { pct, score: Math.round(a.score), diyas: g.diyas, sur: a.sur, date: Date.now(), title: game.song.title, artist: game.song.artist });
      store.set(`last:${slug}:${diff}`, { sur: a.sur, score: a.score, date: Date.now() });
      history.songsCompleted++;
    }
    history.seconds += Math.max(0, Math.min(game.lastEval || 0, game.player.duration));
    history.points += Math.round(a.score);
    history.lastPlayed = { slug, title: game.song.title, diyas: a.partial ? null : g.diyas };
    store.set("history", history);
  }
  $("#res-again").onclick = () => launch(null);
  $("#res-songs").onclick = () => go("songs");
  // your scores so far, ready to paste, with this song in bold (after this run's best is saved)
  const share = $("#res-share");
  share.hidden = a.demo || !completedScores().length;
  share.onclick = () => shareScores({ slug: game.song.slug, snip: !!game.opts.snippet });
  const rp = $("#res-practice");
  if (rp) rp.onclick = () => launch(a.worst[0]?.i ?? firstSungLine());
}

// play a line back: your recorded voice, you over the music, or the original
function listen(kind, L, game) {
  const from = Math.max(0, L.t0 - 0.4), to = L.t1 + 0.4;
  const segs = [];
  if (kind === "orig") { segs.push({ buf: player.voc, offset: 0, gain: 1 }, { buf: player.inst, offset: 0, gain: 0.8 }); }
  else {
    if (!game.recordingBuf) return;
    // recording time = song time - song time when recording started + mic latency
    const off = -game.recSongT0 + (game.opts.latency || 0) / 1000;
    segs.push({ buf: game.recordingBuf, offset: off, gain: 1.6 });
    if (kind === "mix") segs.push({ buf: player.inst, offset: 0, gain: 0.55 });
  }
  player.preview(segs, from, to);
}

// ---------------------------------------------------------------- boot
go("songs");
homeMic();
window.__surtaal = { state, go, startGame, launch, audio, get game() { return state.game; }, get mic() { return mic; }, get player() { return player; }, get ctx() { return ctx; } };
