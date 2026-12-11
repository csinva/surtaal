// Shared helpers: sargam naming, storage, small math.

export const WESTERN = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
// semitone offset from Sa -> sargam syllable. lowercase = komal, MA = tivra Ma
export const SARGAM = ["Sa", "re", "Re", "ga", "Ga", "Ma", "MA", "Pa", "dha", "Dha", "ni", "Ni"];
export const SHUDDH = [0, 2, 4, 5, 7, 9, 11];

export function sargamOf(midi, tonic) {
  const deg = (((Math.round(midi) - tonic) % 12) + 12) % 12;
  return SARGAM[deg];
}
export function degreeOf(midi, tonic) {
  return (((Math.round(midi) - tonic) % 12) + 12) % 12;
}
export function octaveMark(midi, tonic, baseOct) {
  // mandra (lower) saptak gets a dot below, taar (upper) a dot above, written as ' and ,
  const o = Math.floor((Math.round(midi) - tonic) / 12) - baseOct;
  return o < 0 ? "̣" : o > 0 ? "̇" : "";
}
export const hzToMidi = (hz) => 69 + 12 * Math.log2(hz / 440);
export const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
export const lerp = (a, b, t) => a + (b - a) * t;

// fold user pitch to the octave nearest the target (octave-free scoring like a real teacher)
export function foldTo(user, target) {
  let d = user - target;
  d = d - 12 * Math.round(d / 12);
  return target + d;
}

export const DIFFICULTY = {
  easy: { key: "easy", name: "Easy", hi: "Shishya", full: 1.4, zero: 3.0, grace: 0.14, guide: 15, fail: false,
    hints: true, meend: true, pps: 190 },
  medium: { key: "medium", name: "Medium", hi: "Gayak", full: 0.85, zero: 2.0, grace: 0.09, guide: 15, fail: false,
    hints: true, meend: false, pps: 200 },
  expert: { key: "expert", name: "Expert", hi: "Ustad", full: 0.45, zero: 1.25, grace: 0.05, guide: 15, fail: true,
    hints: false, meend: false, pps: 200 },
};

const LS = "surtaal.v1.";
export const store = {
  get(k, d) { try { const v = localStorage.getItem(LS + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(LS + k, JSON.stringify(v)); } catch {} },
};

// Safety net: lyrics are always shown in English letters. If a stray Hindi-script letter slips
// through in a song's lyrics, spell it out in Roman here so it never reaches the screen.
const DEVA = {
  "क": "k", "ख": "kh", "ग": "g", "घ": "gh", "ङ": "n", "च": "ch", "छ": "chh", "ज": "j", "झ": "jh", "ञ": "n",
  "ट": "t", "ठ": "th", "ड": "d", "ढ": "dh", "ण": "n", "त": "t", "थ": "th", "द": "d", "ध": "dh", "न": "n",
  "प": "p", "फ": "ph", "ब": "b", "भ": "bh", "म": "m", "य": "y", "र": "r", "ल": "l", "व": "v", "श": "sh", "ष": "sh", "स": "s", "ह": "h",
  "अ": "a", "आ": "aa", "इ": "i", "ई": "ee", "उ": "u", "ऊ": "oo", "ए": "e", "ऐ": "ai", "ओ": "o", "औ": "au", "ऋ": "ri",
  "ा": "a", "ि": "i", "ी": "ee", "ु": "u", "ू": "oo", "े": "e", "ै": "ai", "ो": "o", "ौ": "au", "ृ": "ri",
  "ं": "n", "ँ": "n", "ः": "h", "़": "", "्": "", "ऽ": "", "।": ",", "॥": ".",
};
// letters with a dot below (nukta), as one code point (U+0958 to U+095F) or as letter + dot
const NUKTA = { "क": "q", "ख": "kh", "ग": "gh", "ज": "z", "ड": "r", "ढ": "rh", "फ": "f", "य": "y" };
export function romanize(s) {
  if (!s || !/[ऀ-ॿ]/.test(s)) return s;
  return s.normalize("NFD")                                  // splits the one-code-point forms into letter + dot
    .replace(/([क-ह])़/g, (m, c, i, str) => {
      const r = NUKTA[c] ?? DEVA[c] ?? "";
      // the letter's built-in "a" is spoken at the start of a word or after a short vowel (safar, zameen), not after a long one (laazmi)
      const next = str[i + m.length] || "", prev = str[i - 1] || "", prev2 = str[i - 2] || "";
      const isV = (ch) => /[aeiou]/i.test(ch), isC = (ch) => /[a-z]/i.test(ch) && !isV(ch);
      return r + (isC(next) && (!/[a-z]/i.test(prev) || (isV(prev) && !isV(prev2))) ? "a" : "");
    })
    .replace(/[ऀ-ॿ]/g, (ch) => DEVA[ch] ?? "");
}

export function fmtTime(s) {
  s = Math.max(0, Math.floor(s));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
export function fmtInt(n) { return Math.round(n).toLocaleString("en-US"); }
export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
export function pctColor(p) {
  // 0..1 -> sindoor -> marigold -> leaf
  if (p >= 0.8) return "#4cc38a";
  if (p >= 0.6) return "#a5c94a";
  if (p >= 0.4) return "#ffb627";
  if (p >= 0.2) return "#ff8a3d";
  return "#ff4d4d";
}
export function toast(msg, ms = 3200) {
  const t = document.getElementById("toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}
