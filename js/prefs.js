// ══════════════════════════════════════════
//  prefs.js — per-player comfort settings, sound cues, turn nudge
//  Everything here is local to this browser; none of it is
//  part of the game state.
// ══════════════════════════════════════════

const PREF_KEY = 'pinochle-prefs';
const PREF_DEFAULTS = {
  sound: true,        // card / turn / trick cues
  fourColor: false,   // diamonds blue, clubs green
  confirmTap: true,   // touch: first tap raises a card, second plays it
};

let prefCache = null;

function uiPrefs() {
  if (!prefCache) {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(PREF_KEY)); } catch {}
    prefCache = Object.assign({}, PREF_DEFAULTS, saved && typeof saved === 'object' ? saved : {});
  }
  return prefCache;
}

function setPref(name, value) {
  if (!(name in PREF_DEFAULTS)) return;
  uiPrefs()[name] = !!value;
  try { localStorage.setItem(PREF_KEY, JSON.stringify(prefCache)); } catch {}
  applyPrefs();
}

/** Reflect the preferences in the page (classes + menu toggle states) */
function applyPrefs() {
  const p = uiPrefs();
  document.body.classList.toggle('four-color', !!p.fourColor);
  for (const name of Object.keys(PREF_DEFAULTS)) {
    const btn = document.getElementById('pref-' + name);
    if (btn) btn.setAttribute('aria-pressed', String(!!p[name]));
  }
}

// ── Sound: short synthesized cues (no audio files) ───────────

let audioCtx = null;

function soundContext() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!audioCtx) { try { audioCtx = new AC(); } catch { return null; } }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}

function tone(ctx, freq, at, dur, type = 'sine', peak = 0.07) {
  const osc = ctx.createOscillator();
  const g   = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, ctx.currentTime + at);
  g.gain.setValueAtTime(0.0001, ctx.currentTime + at);
  g.gain.exponentialRampToValueAtTime(peak, ctx.currentTime + at + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + at + dur);
  osc.connect(g).connect(ctx.destination);
  osc.start(ctx.currentTime + at);
  osc.stop(ctx.currentTime + at + dur + 0.02);
}

const SOUNDS = {
  card:  ctx => { tone(ctx, 190, 0, 0.07, 'triangle', 0.09); tone(ctx, 1400, 0, 0.03, 'square', 0.012); },
  bid:   ctx => tone(ctx, 520, 0, 0.09, 'sine', 0.05),
  turn:  ctx => { tone(ctx, 660, 0, 0.14); tone(ctx, 880, 0.12, 0.2); },
  trick: ctx => { tone(ctx, 392, 0, 0.1, 'triangle', 0.06); tone(ctx, 294, 0.08, 0.16, 'triangle', 0.06); },
  made:  ctx => [523, 659, 784].forEach((f, i) => tone(ctx, f, i * 0.11, 0.22)),
  set:   ctx => [392, 330, 262].forEach((f, i) => tone(ctx, f, i * 0.13, 0.26, 'triangle')),
  win:   ctx => [523, 659, 784, 1047].forEach((f, i) => tone(ctx, f, i * 0.12, 0.3)),
  error: ctx => tone(ctx, 150, 0, 0.16, 'sawtooth', 0.04),
};

function playSound(name) {
  if (!uiPrefs().sound || !SOUNDS[name]) return;
  const ctx = soundContext();
  if (!ctx || ctx.state !== 'running') return;
  try { SOUNDS[name](ctx); } catch {}
}

// Browsers only allow audio after a gesture: wake the context on the first one
window.addEventListener('pointerdown', () => { if (uiPrefs().sound) soundContext(); }, { once: true, capture: true });
window.addEventListener('keydown',     () => { if (uiPrefs().sound) soundContext(); }, { once: true, capture: true });

// ── "Your turn" nudge while the tab is in the background ─────

const BASE_TITLE = document.title;
let nudging = false;

function setTurnNudge(on) {
  nudging = !!on;
  document.title = nudging && document.hidden ? '● Your turn — Pinochle' : BASE_TITLE;
}
document.addEventListener('visibilitychange', () => setTurnNudge(nudging));
