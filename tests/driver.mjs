// ══════════════════════════════════════════════════════════════
//  driver.mjs — shared helpers for the browser tests
//  A tiny static server, a Playwright loader, and a generic
//  "player" that can drive any seat through a game.
// ══════════════════════════════════════════════════════════════

import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize, sep } from 'node:path';

export const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Load a dev dependency from the project, NODE_PATH or a global install (null if absent) */
export function requireDev(name) {
  for (const base of [
    join(root, 'node_modules'),
    ...(process.env.NODE_PATH || '').split(':').filter(Boolean),
    '/opt/node22/lib/node_modules',
    '/usr/local/lib/node_modules',
    '/usr/lib/node_modules',
  ]) {
    try { return createRequire(join(base, 'x.js'))(name); } catch {}
  }
  return null;
}

export function requirePlaywright() {
  const pw = requireDev('playwright');
  if (!pw) throw new Error('playwright not found (npm install, or npm i -g playwright)');
  return pw;
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

/** Serve the app. With stubPeer, the vendored PeerJS is replaced by the
 *  BroadcastChannel stub so several pages of one browser can form a table. */
export async function serve({ stubPeer = false } = {}) {
  const server = createServer(async (req, res) => {
    try {
      let path = req.url.split('?')[0];
      if (path === '/') path = '/index.html';
      if (stubPeer && path === '/js/vendor/peerjs.min.js') path = '/tests/peer-stub.js';
      // only this checkout, only this machine
      const file = normalize(join(root, decodeURIComponent(path)));
      if (!file.startsWith(root + sep)) throw new Error('outside the project');
      const data = await readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
      res.end(data);
    } catch { res.writeHead(404); res.end(); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() };
}

/** Keep pages hermetic: nothing outside localhost is ever requested */
export async function blockExternal(target) {
  await target.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, r => r.abort());
}

/** Collect real page errors (blocked font requests are expected) */
export function watchErrors(page, list, tag = '') {
  const benign = /favicon|net::ERR_FAILED|Failed to load resource/;
  page.on('pageerror', e => list.push(`${tag}pageerror: ${e.message}`));
  page.on('console', m => { if (m.type() === 'error' && !benign.test(m.text())) list.push(`${tag}console: ${m.text()}`); });
}

/** Everything a driver needs to know about one screen */
export const snapshot = page => page.evaluate(() => {
  const vis = id => document.getElementById(id).classList.contains('visible');
  const shown = id => document.getElementById(id).style.display !== 'none';
  const hasV = typeof V !== 'undefined' && V;
  return {
    phase: hasV ? V.phase : null,
    gameId: hasV ? V.gameId : 0,
    dealNum: hasV ? V.dealNum : 0,
    roundNum: hasV ? V.roundNum : 0,
    myPos: typeof myPos !== 'undefined' ? myPos : null,
    myTurn: hasV && typeof isMyTurn === 'function' ? isMyTurn() : false,
    scores: hasV ? { ...V.scores } : null,
    winner: hasV ? V.winner : null,
    passCount: hasV ? V.rules.passCount : 3,
    handLen: hasV && Array.isArray(V.hands[myPos]) ? V.hands[myPos].length : -1,
    trickLen: hasV ? V.currentTrick.length : 0,
    bidPanel: !!document.getElementById('bid-input'),
    stuck: !!document.getElementById('bid-input') && !document.getElementById('pass-btn'),
    trumpPanel: !!document.querySelector('#action-panel .trump-btn'),
    passPanel: shown('pass-panel'),
    returnPanel: shown('return-panel'),
    meldBoard: vis('meld-board') && !!document.getElementById('meld-ready-btn')?.offsetParent,
    roundModal: vis('round-modal'),
    overModal: vis('gameover-modal'),
    reconnecting: vis('reconnect-overlay'),
    selCount: document.querySelectorAll('.anim-card.selected-anim').length,
    legalCards: document.querySelectorAll('.anim-card.my-card.legal-anim').length,
    hint: document.getElementById('hint-pill').textContent,
  };
});

/** A point where a real pointer would hit this card (its visible part) */
async function visiblePoint(page, key) {
  return page.evaluate(k => {
    const el = document.querySelector(`.anim-card.my-card[data-key="${k}"]`);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    for (const fy of [0.16, 0.3, 0.5, 0.75]) for (const fx of [0.12, 0.2, 0.3, 0.5, 0.8]) {
      const x = r.left + r.width * fx, y = r.top + r.height * fy;
      if (document.elementFromPoint(x, y)?.closest('.anim-card') === el) return { x, y };
    }
    return null;
  }, key);
}

/** Activate a card in my hand the way a human would */
export async function activateCard(page, key, how = 'script') {
  if (how === 'mouse' || how === 'touch') {
    // a card still gliding into the fan can be covered for a moment: a person
    // would wait for it to land, so the pointer does too
    let pt = null;
    for (let tries = 0; tries < 30 && !(pt = await visiblePoint(page, key)); tries++) await page.waitForTimeout(100);
    if (!pt) throw new Error(`card ${key} has no reachable point`);
    if (how === 'mouse') { await page.mouse.move(pt.x, pt.y); await page.waitForTimeout(160); await page.mouse.click(pt.x, pt.y); }
    else await page.touchscreen.tap(pt.x, pt.y);
    return;
  }
  if (how === 'keyboard') {
    // key presses only: H moves focus into the hand, Home and the arrows walk it
    const focused = () => page.evaluate(() => document.activeElement?.dataset?.key || null);
    await page.keyboard.press('h');
    await page.keyboard.press('Home');
    for (let i = 0; i < 24 && await focused() !== key; i++) await page.keyboard.press('ArrowRight');
    if (await focused() !== key) throw new Error(`card ${key} cannot be reached from the keyboard`);
    await page.keyboard.press('Enter');
    return;
  }
  await page.evaluate(k => document.querySelector(`.anim-card.my-card[data-key="${k}"]`)?.click(), key);
}

const firstKeys = (page, n, extra = '') => page.evaluate(([n, extra]) =>
  [...document.querySelectorAll(`.anim-card.my-card.legal-anim${extra}`)].slice(0, n).map(e => e.dataset.key), [n, extra]);

/**
 * Do whatever this screen is being asked to do. Returns the action taken
 * (or null). opts.bid: 'pass' (default; bids only when stuck) | 'min' (always
 * bid the minimum).  opts.how: 'script' | 'mouse' | 'keyboard' | 'touch'.
 * Modals can be closed by another player between snapshot and click, so
 * every click is guarded by what is on screen now.
 */
/** Reach a control with Tab alone, then press Enter on it (false if it is not on screen) */
async function pressButton(page, sel) {
  const state = () => page.evaluate(q => { const b = document.querySelector(q);
    return !b || b.disabled || b.offsetParent === null ? 'absent' : document.activeElement === b ? 'focused' : 'there'; }, sel);
  for (let i = 0; i < 80; i++) {
    const st = await state();
    if (st === 'absent') return false;
    if (st === 'focused') { await page.keyboard.press('Enter'); return true; }
    await page.keyboard.press('Tab');
  }
  throw new Error(`${sel} cannot be reached with Tab`);
}

export async function act(page, s, opts = {}) {
  const how = opts.how || 'script';
  const click = how === 'keyboard' ? sel => pressButton(page, sel)
    : sel => page.evaluate(q => { const b = document.querySelector(q); if (b && !b.disabled && b.offsetParent !== null) { b.click(); return true; } return false; }, sel);

  if (s.meldBoard)  return (await click('#meld-board.visible #meld-ready-btn')) ? 'meld' : null;
  if (s.trumpPanel) return (await click('#action-panel .trump-btn')) ? 'trump' : null;
  if (s.bidPanel) {
    const wantBid = opts.bid === 'min' || s.stuck;
    return (await click(wantBid ? '#bid-btn' : '#pass-btn')) ? (wantBid ? 'bid' : 'pass-bid') : null;
  }
  if (s.passPanel || s.returnPanel) {
    const need = s.passCount - s.selCount;
    for (const key of await firstKeys(page, need, ':not(.selected-anim)')) {
      await activateCard(page, key, how === 'keyboard' ? 'keyboard' : how);
      await page.waitForTimeout(120);
    }
    const ok = await click(s.passPanel ? '#pass-confirm-btn' : '#return-confirm-btn');
    return ok ? (s.passPanel ? 'pass' : 'return') : null;
  }
  if (s.phase === 'playing' && s.myTurn && s.legalCards > 0) {
    const [key] = await firstKeys(page, 1);
    if (!key) return null;
    await activateCard(page, key, how);
    if (how === 'touch') {             // first tap raises the card, second plays it
      await page.waitForTimeout(120);
      const armed = await page.evaluate(k => document.querySelector(`.anim-card[data-key="${k}"]`)?.classList.contains('armed-anim'), key);
      if (armed) await activateCard(page, key, 'touch');
    }
    return 'play:' + key;
  }
  return null;
}

/** Start a practice game from the lobby (optionally with house rules) */
export async function startPractice(page, rules) {
  for (const [k, v] of Object.entries(rules || {})) await page.selectOption('#hr-' + k, String(v));
  await page.click('[data-action="startPracticeSetup"]');
  await page.click('[data-action="startPracticeGame"]');
  await page.waitForSelector('#game.active');
}

export function reporter() {
  let failures = 0;
  return {
    ok: msg => console.log('✓', msg),
    fail: msg => { failures++; console.error('✗ FAIL:', msg); },
    get failures() { return failures; },
  };
}
