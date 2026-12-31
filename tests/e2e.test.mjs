// ══════════════════════════════════════════════════════════════
//  e2e.test.mjs — browser end-to-end tests of "Play vs Computer"
//  Run: node tests/e2e.test.mjs [case-name ...]
//
//  A real human seat is driven through complete hands the way
//  people actually play: by mouse (hovering first, then clicking
//  the visible part of a card), by keyboard only, and by touch on
//  a phone-sized screen — plus house-rule variants, game over,
//  "play again", and resuming a game after a page reload.
// ══════════════════════════════════════════════════════════════

import { requirePlaywright, serve, blockExternal, watchErrors, snapshot, act, activateCard,
         startPractice, reporter } from './driver.mjs';

const { chromium, devices } = requirePlaywright();
const site = await serve();
const rep = reporter();
const { ok, fail } = rep;
const only = process.argv.slice(2);
const browser = await chromium.launch();

/** Drive the human seat until `done(s)` is true. Returns the last snapshot. */
async function playUntil(page, done, opts = {}) {
  const deadline = Date.now() + (opts.timeout || 240000);
  let stall = 0, last = '';
  const counts = {};
  while (Date.now() < deadline) {
    const s = await snapshot(page);
    if (await done(s)) return { s, counts };
    const sig = JSON.stringify(s);
    stall = sig === last ? stall + 1 : 0; last = sig;
    if (stall > 160) throw new Error(`stalled: ${sig}`);
    const a = await act(page, s, opts);
    if (a) {
      const kind = a.split(':')[0];
      counts[kind] = (counts[kind] || 0) + 1;
      if (opts.onAct) await opts.onAct(a, s);
    }
    await page.waitForTimeout(a ? 150 : 120);
  }
  throw new Error('timed out');
}

async function newPage(ctxOpts = {}, media) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...ctxOpts });
  await blockExternal(context);
  const page = await context.newPage();
  if (media) await page.emulateMedia(media);
  const errors = [];
  watchErrors(page, errors);
  await page.goto(site.url);
  return { page, context, errors };
}

const CASES = {
  // Full animations, default rules: one hand bidding to win, one hand passing
  async 'default rules, animated'() {
    const { page, context, errors } = await newPage();
    await startPractice(page);
    // nothing may ask for input before the cards are on the table
    const early = await page.evaluate(() => ({
      bid: !!document.getElementById('bid-input'),
      cards: document.querySelectorAll('.anim-card.my-card').length,
    }));
    if (early.bid && early.cards < 12) fail('bid dialog shown before the hand was dealt');

    let r = await playUntil(page, s => s.roundModal || s.overModal, { bid: 'min' });
    ok(`hand 1 played (bidding) — actions ${JSON.stringify(r.counts)}`);
    const text = await page.evaluate(() => ({
      log: logHistory.join(' | '),
      rows: document.getElementById('round-content').textContent,
      history: V.history.length, tricks: V.trickHistory.length,
    }));
    if (/\b(south|west|north|east)\b/.test(text.log)) fail(`log still names compass seats: ${text.log.slice(0, 200)}`);
    if (!/You|Ruby|Ace|Jasper/.test(text.log)) fail('log does not use player names');
    if (text.history !== 1) fail(`score sheet should have 1 hand, has ${text.history}`);
    if (text.tricks !== 12) fail(`trick history should hold 12 tricks, has ${text.tricks}`);
    if (!r.s.overModal) {
      await page.click('#next-round-btn');
      r = await playUntil(page, s => (s.roundModal || s.overModal) && s.dealNum > 1, { bid: 'pass' });
      ok(`hand 2 played (passing) — actions ${JSON.stringify(r.counts)}`);
    }
    if (errors.length) fail('page errors:\n  ' + errors.join('\n  '));
    await context.close();
  },

  // A real mouse: move onto the card (hover lift), then click its visible part.
  // Every card that lands in the trick must be the one that was aimed at.
  async 'real mouse hits the intended card'() {
    const { page, context, errors } = await newPage({}, { reducedMotion: 'no-preference' });
    await startPractice(page, { pace: 'fast' });
    let aimed = 0, wrong = 0;
    await playUntil(page, s => s.roundModal || s.overModal, {
      how: 'mouse', bid: 'min',
      onAct: async a => {
        if (!a.startsWith('play:')) return;
        const key = a.slice(5);
        aimed++;
        const played = await page.waitForFunction(k =>
          G.currentTrick.some(t => t.seat === 'south' && t.card.id === k) ||
          G.trickHistory.some(t => t.cards.some(c => c.seat === 'south' && c.card.id === k)),
          key, { timeout: 4000 }).catch(() => null);
        if (!played) wrong++;
      },
    });
    if (aimed < 12) fail(`only ${aimed} cards played by mouse`);
    if (wrong) fail(`${wrong} of ${aimed} mouse clicks did not play the card aimed at`);
    else ok(`${aimed} of ${aimed} mouse clicks played the intended card`);

    if (errors.length) fail('page errors:\n  ' + errors.join('\n  '));
    await context.close();
  },

  // No pointer at all: every card selected and played from the keyboard
  async 'keyboard only'() {
    const { page, context, errors } = await newPage({}, { reducedMotion: 'reduce' });
    await startPractice(page, { pace: 'fast' });
    const r = await playUntil(page, s => s.roundModal || s.overModal, { how: 'keyboard', bid: 'min' });
    if ((r.counts.play || 0) < 12) fail(`keyboard played only ${r.counts.play || 0} cards`);
    else ok(`a whole hand played from the keyboard (${r.counts.play} cards)`);
    // the result dialog holds focus on its main action; Enter deals the next hand
    const roundFocus = await page.evaluate(() => document.activeElement?.id);
    if (roundFocus !== 'next-round-btn') fail(`result dialog should focus "Next Hand", focused: ${roundFocus}`);
    await page.keyboard.press('Enter');
    const dealt = await page.waitForFunction(n => V.dealNum > n && V.phase === 'bidding', r.s.dealNum, { timeout: 15000 }).catch(() => null);
    if (!dealt) fail('Enter on the result dialog did not deal the next hand');
    else if (roundFocus === 'next-round-btn') ok('result dialog takes focus; Enter deals the next hand');
    // M opens the menu with focus inside it, and Escape closes it again
    await page.waitForFunction(() => !document.querySelector('.modal.visible'));
    await page.keyboard.press('m');
    const menuFocus = await page.evaluate(() => document.getElementById('menu-modal').contains(document.activeElement));
    await page.keyboard.press('Escape');
    const menuClosed = await page.evaluate(() => !document.getElementById('menu-modal').classList.contains('visible'));
    if (!menuFocus) fail('menu did not take keyboard focus');
    if (!menuClosed) fail('Escape did not close the menu');
    if (menuFocus && menuClosed) ok('menu opens from the keyboard, takes focus and closes on Escape');
    if (errors.length) fail('page errors:\n  ' + errors.join('\n  '));
    await context.close();
  },

  // Arrow keys walk the hand; cards carry accessible names
  async 'hand is navigable and labelled'() {
    const { page, context } = await newPage({}, { reducedMotion: 'reduce' });
    await startPractice(page, { pace: 'fast' });
    await playUntil(page, s => s.phase === 'playing' && s.myTurn, { bid: 'pass' });
    await page.keyboard.press('h');
    const a = await page.evaluate(() => ({ key: document.activeElement.dataset.key, label: document.activeElement.getAttribute('aria-label'), role: document.activeElement.getAttribute('role') }));
    // H lands on the first playable card, which may be the last in the hand
    const arrow = await page.evaluate(() => HAND.order.indexOf(document.activeElement.dataset.key) === HAND.order.length - 1 ? 'ArrowLeft' : 'ArrowRight');
    await page.keyboard.press(arrow);
    const b = await page.evaluate(() => document.activeElement.dataset.key);
    if (!a.key || a.role !== 'button' || !/ of (Spades|Hearts|Diamonds|Clubs)/.test(a.label || '')) fail(`focused card lacks a name/role: ${JSON.stringify(a)}`);
    else if (b === a.key) fail(`${arrow} did not move to the neighbouring card`);
    else ok(`cards are focusable and named ("${a.label}")`);
    await context.close();
  },

  // Phone, touch: the first tap raises a card, the second plays it
  async 'touch on a phone'() {
    const { page, context, errors } = await newPage({ ...devices['iPhone 13'] }, { reducedMotion: 'reduce' });
    await startPractice(page, { pace: 'fast' });
    await playUntil(page, s => s.phase === 'playing' && s.myTurn && s.legalCards > 0, { how: 'touch', bid: 'pass' });
    const geo = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.anim-card.my-card')].map(e => e.getBoundingClientRect());
      return { n: cards.length, minLeft: Math.min(...cards.map(r => r.left)), maxRight: Math.max(...cards.map(r => r.right)),
               maxBottom: Math.max(...cards.map(r => r.bottom)), w: innerWidth, h: innerHeight };
    });
    if (geo.minLeft < -2 || geo.maxRight > geo.w + 2 || geo.maxBottom > geo.h + 2) fail(`hand does not fit the phone screen: ${JSON.stringify(geo)}`);
    else ok(`all ${geo.n} cards fit a ${geo.w}×${geo.h} phone screen`);
    const key = await page.evaluate(() => document.querySelector('.anim-card.my-card.legal-anim').dataset.key);
    await activateCard(page, key, 'touch');
    await page.waitForTimeout(250);
    const afterOne = await page.evaluate(k => ({
      armed: document.querySelector(`.anim-card[data-key="${k}"]`)?.classList.contains('armed-anim'),
      played: G.currentTrick.some(t => t.card.id === k) || G.trickHistory.some(t => t.cards.some(c => c.card.id === k)),
    }), key);
    if (afterOne.played || !afterOne.armed) fail(`one tap should raise the card, not play it: ${JSON.stringify(afterOne)}`);
    await activateCard(page, key, 'touch');
    const played = await page.waitForFunction(k => G.currentTrick.some(t => t.card.id === k) ||
      G.trickHistory.some(t => t.cards.some(c => c.card.id === k)), key, { timeout: 4000 }).catch(() => null);
    if (!played) fail('second tap did not play the raised card');
    else if (!afterOne.played && afterOne.armed) ok('first tap raises a card, second tap plays it');
    const r = await playUntil(page, s => s.roundModal || s.overModal, { how: 'touch', bid: 'pass' });
    ok(`hand finished by touch — actions ${JSON.stringify(r.counts)}`);
    if (errors.length) fail('page errors:\n  ' + errors.join('\n  '));
    await context.close();
  },

  // House-rule variants through to game over, then "Play again"
  async 'variants to game over and play again'() {
    const { page, context, errors } = await newPage({}, { reducedMotion: 'reduce' });
    const rules = { passCount: 4, passPeek: 'no_peek', playRules: 'follow_suit', goal: 100, pace: 'fast', needTrickToScore: 'false' };
    await startPractice(page, rules);
    const applied = await page.evaluate(() => G.rules);
    for (const [k, v] of Object.entries(rules)) {
      if (String(applied[k]) !== String(v)) fail(`rule ${k} not applied (got ${applied[k]}, want ${v})`);
    }
    const firstGame = await page.evaluate(() => G.gameId);
    let hands = 0, r;
    const hints = new Set();
    for (;;) {
      r = await playUntil(page, s => s.roundModal || s.overModal, { bid: hands % 2 ? 'pass' : 'min',
        onAct: async (a, s) => { if (a.startsWith('play')) hints.add(s.hint.replace(/[♠♥♦♣]|\d+|[AKQJ]/g, '·')); } });
      hands++;
      if (r.s.overModal) break;
      if (hands > 40) { fail('game did not end within 40 hands'); break; }
      await page.click('#next-round-btn');
      await page.waitForFunction(n => V.dealNum > n, r.s.dealNum, { timeout: 15000 });
    }
    if ([...hints].some(h => /beat|head|trump it/.test(h))) fail(`follow-suit rules still show must-head wording: ${[...hints].join(' / ')}`);
    else ok(`hints follow the house rules (${[...hints].slice(0, 2).join(' / ')})`);
    const over = await page.evaluate(() => ({
      winner: V.winner, title: document.getElementById('winner-text').textContent,
      breakdown: document.querySelectorAll('#gameover-hand .round-row').length,
    }));
    if (!over.winner || over.breakdown < 5) fail(`game over lacks the deciding hand's breakdown: ${JSON.stringify(over)}`);
    else ok(`game over after ${hands} hands — "${over.title}", deciding hand shown`);
    await page.click('#play-again-btn');
    await page.waitForFunction(id => V && V.gameId !== id && V.phase === 'bidding', firstGame, { timeout: 15000 });
    const fresh = await page.evaluate(() => ({ scores: V.scores, round: V.roundNum, over: document.getElementById('gameover-modal').classList.contains('visible') }));
    if (fresh.scores.ns !== 0 || fresh.scores.ew !== 0 || fresh.round !== 1 || fresh.over) fail(`play again did not start clean: ${JSON.stringify(fresh)}`);
    else ok('"Play Again" starts a fresh game at the same table');
    if (errors.length) fail('page errors:\n  ' + errors.join('\n  '));
    await context.close();
  },

  // A refresh mid-game: the same game is offered back and continues
  async 'resume after reload'() {
    const { page, context, errors } = await newPage({}, { reducedMotion: 'reduce' });
    await startPractice(page, { pace: 'fast' });
    await playUntil(page, s => s.phase === 'playing' && s.myTurn && s.handLen <= 9, { bid: 'pass' });
    await page.waitForTimeout(500);
    const before = await page.evaluate(() => ({ deal: G.dealNum, hand: G.hands.south.map(c => c.id).sort().join(), trump: G.trump }));
    await page.reload();
    await page.waitForSelector('#resume-banner', { state: 'visible' });
    await page.click('[data-action="resumeHostGame"]');
    await page.waitForSelector('#game.active');
    await page.waitForFunction(() => typeof V !== 'undefined' && V && V.phase === 'playing');
    const after = await page.evaluate(() => ({ deal: G.dealNum, hand: G.hands.south.map(c => c.id).sort().join(), trump: G.trump }));
    if (JSON.stringify(before) !== JSON.stringify(after)) fail(`resumed game differs: ${JSON.stringify(before)} vs ${JSON.stringify(after)}`);
    else ok('a reloaded practice game resumes exactly where it was');
    await playUntil(page, s => s.roundModal || s.overModal, { bid: 'pass' });
    ok('…and plays on to the end of the hand');
    if (errors.length) fail('page errors:\n  ' + errors.join('\n  '));
    await context.close();
  },

  // Small laptop + resize mid-trick: nothing is stranded off its slot
  async 'layout survives small screens and resizing'() {
    const { page, context } = await newPage({ viewport: { width: 1280, height: 610 } }, { reducedMotion: 'reduce' });
    await startPractice(page, { pace: 'relaxed' });
    await playUntil(page, s => s.phase === 'playing' && s.trickLen >= 2 && s.trickLen < 4, { bid: 'pass' });
    const overlap = () => page.evaluate(() => {
      const hand = [...document.querySelectorAll('.anim-card.my-card')].map(e => e.getBoundingClientRect());
      const trick = [...document.querySelectorAll('.anim-card.trick-card-anim')].map(e => e.getBoundingClientRect());
      const handTop = Math.min(...hand.map(r => r.top));
      const cx = innerWidth / 2;
      return { handTop, trickBottom: Math.max(...trick.map(r => r.bottom)), trickN: trick.length,
               centred: trick.every(r => Math.abs((r.left + r.right) / 2 - cx) < r.width * 1.6) };
    });
    let g = await overlap();
    if (g.trickBottom > g.handTop + 2) fail(`trick cards overlap the hand at 1280×610: ${JSON.stringify(g)}`);
    else ok('trick and hand are clear of each other at 1280×610');
    await page.setViewportSize({ width: 820, height: 1100 });
    await page.waitForTimeout(500);
    g = await overlap();
    if (!g.centred || g.trickBottom > g.handTop + 2) fail(`after a resize the trick cards are stranded: ${JSON.stringify(g)}`);
    else ok('cards on the table follow a resize / rotation');
    await context.close();
  },
};

for (const [name, run] of Object.entries(CASES)) {
  if (only.length && !only.some(o => name.includes(o))) continue;
  console.log(`\n── ${name} ──`);
  try { await run(); }
  catch (e) { fail(`${name}: ${e.message.split('\n')[0]}`); }
}

await browser.close();
site.close();
console.log(rep.failures ? `\n${rep.failures} FAILURES` : '\nE2E PASSED');
process.exit(rep.failures ? 1 : 0);
