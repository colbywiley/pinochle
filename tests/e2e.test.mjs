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

  // What the table shows around the exchange and the meld
  async 'the table: trump picker, new cards, meld laid out'() {
    const { page, context, errors } = await newPage();
    await startPractice(page, { pace: 'fast', passPeek: 'no_peek' });
    const SIZES = [[1440, 900], [844, 390], [390, 700], [1024, 600]];
    /** Is my whole hand on screen, and clear of the panel in the middle of the table? */
    const handClear = panelId => page.evaluate(id => {
      const p = document.getElementById(id).getBoundingClientRect();
      const cards = [...document.querySelectorAll('.anim-card.my-card')].map(e => e.getBoundingClientRect());
      return {
        cards: cards.length,
        panel: p.width > 0 && p.left >= -1 && p.right <= innerWidth + 1 && p.top >= -1 && p.bottom <= innerHeight + 1,
        covered: cards.filter(r => !(r.right <= p.left || r.left >= p.right || r.bottom <= p.top || r.top >= p.bottom)).length,
        off: cards.filter(r => r.top < 0 || r.left < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1).length,
      };
    }, panelId);
    const atEachSize = async (panelId, what) => {
      const bad = [];
      for (const [w, h] of SIZES) {
        await page.setViewportSize({ width: w, height: h });
        await page.waitForTimeout(450);
        const r = await handClear(panelId);
        if (r.cards !== 12 || !r.panel || r.covered || r.off) bad.push(`${w}×${h} ${JSON.stringify(r)}`);
      }
      await page.setViewportSize({ width: SIZES[0][0], height: SIZES[0][1] });
      await page.waitForTimeout(450);
      if (bad.length) fail(`${what}: ${bad.join('; ')}`);
      else ok(`${what} at ${SIZES.map(z => z.join('×')).join(', ')}`);
    };
    /** No card is ever see-through, and nothing is laid over a card to dim it */
    const solid = () => page.evaluate(() => [...document.querySelectorAll('.anim-card')].filter(c => {
      const parts = [c, c.querySelector('.anim-card-inner'), c.querySelector('.anim-card-front, .anim-card-back-flat')].filter(Boolean);
      const front = c.querySelector('.anim-card-front');
      return parts.some(x => getComputedStyle(x).opacity !== '1') ||
             (front && getComputedStyle(front, '::after').content !== 'none');
    }).length);

    // bidding the minimum every time wins the auction sooner or later
    let { s } = await playUntil(page, s => s.trumpPanel || s.roundModal, { bid: 'min' });
    if (!s.trumpPanel) { fail('could not win the bid to name trump'); await context.close(); return; }
    await atEachSize('action-panel', 'while naming trump the whole hand is on show, clear of the picker');
    const lit = await page.evaluate(() => document.querySelectorAll('.anim-card.my-card.disabled-anim').length);
    if (lit) fail(`${lit} cards are shaded while naming trump`);
    const suit = await page.evaluate(() => { const c = V.hands[myPos][0].s; return c; });
    await page.hover(`.trump-btn[data-suit="${suit}"]`);
    const eyed = await page.evaluate(q => ({ eye: document.getElementById('table').dataset.eye,
      lifted: getComputedStyle(document.querySelector(`.anim-card.my-card.suit-${q} .anim-card-inner`)).transform !== 'none' }), suit);
    if (eyed.eye !== suit || !eyed.lifted) fail(`pointing at a suit does not lift its cards: ${JSON.stringify(eyed)}`);
    else ok('pointing at a suit in the picker lifts those cards out of the hand');
    await page.mouse.move(5, 5);
    // Name the suit at the far end of my hand: the driver sends back the three
    // cards at the front of it, so some trump is always left to look at below.
    const keep = await page.evaluate(() => [...document.querySelectorAll('.anim-card.my-card')].at(-1).dataset.key.slice(-2, -1));
    await page.click(`.trump-btn[data-suit="${keep}"]`);

    // on to the meld: partner passes face down, I send three back unseen
    ({ s } = await playUntil(page, s => s.phase === 'meld' || s.roundModal, { bid: 'min' }));
    if (s.phase !== 'meld') { fail('the hand never reached the meld'); await context.close(); return; }
    await page.waitForSelector('#meld-board.visible', { timeout: 5000 });
    const meldAt = Date.now();
    const fresh = await page.evaluate(() => ({
      raised: document.querySelectorAll('.anim-card.my-card.raised-anim').length,
      marked: [...document.querySelectorAll('.anim-card.my-card.received-anim')].map(e => e.dataset.key).sort().join(),
      passed: [...V.passedIds].sort().join(), n: V.rules.passCount,
      staged: document.getElementById('meld-board').classList.contains('reveal') &&
              [...document.querySelectorAll('#meld-board .spread-total')].some(x => getComputedStyle(x).visibility === 'hidden'),
    }));
    await page.waitForTimeout(450);                                            // (the lift is a 0.34 s transition)
    fresh.lift = await page.evaluate(() => { const e = document.querySelector('.anim-card.my-card.raised-anim .anim-card-inner');
      return e ? new DOMMatrix(getComputedStyle(e).transform).m42 / e.offsetHeight : 0; });
    if (fresh.raised !== fresh.n || fresh.marked !== fresh.passed || !(fresh.lift < -0.15)) fail(`the cards I was passed are not raised and marked: ${JSON.stringify(fresh)}`);
    else ok(`no peek: once the exchange is over the ${fresh.n} new cards stand up out of the hand, marked NEW`);
    if (!fresh.staged) fail('the meld is all on the table at once instead of being laid down player by player');

    // (nothing else redraws my hand during the meld, so only the 4.5 s timer can lower the new cards:
    // this has to be read before the screen is resized below, which lays the hand out afresh)
    await page.waitForTimeout(Math.max(0, 5200 - (Date.now() - meldAt)));
    const settled = await page.evaluate(() => ({ raised: document.querySelectorAll('.raised-anim').length, marked: document.querySelectorAll('.received-anim').length }));
    if (settled.raised || settled.marked !== fresh.n) fail(`new cards should settle back but keep their mark: ${JSON.stringify(settled)}`);
    else ok('after a few seconds the new cards settle back into the hand, still marked');

    // the recital: one player at a time, until everything is on the table
    await page.waitForFunction(() => [...document.querySelectorAll('#meld-board .spread-total, #meld-note')]
      .every(x => getComputedStyle(x).visibility === 'visible'), null, { timeout: 15000 }).catch(() => {});
    const meld = await page.evaluate(() => {
      const order = [V.highBidder]; while (order.length < 4) order.push(leftOf(order[order.length - 1]));
      const boxes = [...document.querySelectorAll('#meld-board .spread')];
      const key = c => c.r + c.s;
      return {
        mine: V.highBidder === myPos, boxes: boxes.length, phase: V.phase,
        ready: !!document.getElementById('meld-ready-btn').offsetParent,
        rows: boxes.map((b, i) => {
          const pos = order[i];
          const laid = [...b.querySelectorAll('.mcard')].map(c => c.getAttribute('aria-label'));
          const hand = G.hands[pos].map(key), want = V.meldCards[pos].map(key);
          const held = want.every(k => { const at = hand.indexOf(k); if (at < 0) return false; hand.splice(at, 1); return true; });
          return {
            name: b.querySelector('.spread-name').textContent, expect: who(pos) + (i === 0 ? ' · bidder' : ''),
            total: +b.querySelector('.spread-total').textContent, meld: V.meld[pos],
            lines: [...b.querySelectorAll('.sl-pts')].reduce((n, x) => n + +x.textContent, 0),
            nLines: b.querySelectorAll('.spread-lines li').length, nBreak: V.meldBreak[pos].length,
            cards: laid.length, want: want.length, held,
            shown: [...b.querySelectorAll('.spread-head, .mslot, .spread-lines li, .spread-total')].every(x => getComputedStyle(x).visibility === 'visible'),
          };
        }),
      };
    });
    const wrong = meld.rows.filter(r => r.name !== r.expect || r.total !== r.meld || r.lines !== r.meld || r.nLines !== r.nBreak ||
                                        r.cards !== r.want || !r.held || !r.shown || (r.meld > 0) !== (r.cards > 0));
    if (meld.boxes !== 4 || !meld.mine || wrong.length) fail(`the meld on the table is wrong: ${JSON.stringify({ ...meld, rows: wrong })}`);
    else ok(`meld is laid out on the table, bid winner first then clockwise: each player's cards, every score on its own line (${meld.rows.map(r => r.meld).join(' / ')})`);
    if (meld.phase !== 'meld' || !meld.ready) fail('play began before I said I was ready');
    else ok('the meld stays on the table until I am ready');
    await atEachSize('meld-board', 'the meld leaves my own hand in view');

    // when the meld has to scroll (squeezed here so that it must, whatever was dealt): the way on stays
    // in reach at the bottom, and a board put away scrolled down comes back at the top, as at the next hand
    const scrolled = await page.evaluate(() => {
      const board = document.getElementById('meld-board'), btn = document.getElementById('meld-ready-btn');
      board.style.maxHeight = '170px';
      board.scrollTop = board.scrollHeight;
      const b = btn.getBoundingClientRect();
      const r = { room: board.scrollHeight - board.clientHeight, at: board.scrollTop,
        hit: document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2) === btn,
        over: +getComputedStyle(document.getElementById('hint-pill')).zIndex > +getComputedStyle(board).zIndex };
      hideMeldBoard(); renderMeldBoard();
      r.again = board.classList.contains('visible') ? board.scrollTop : -1;
      board.style.maxHeight = '';
      return r;
    });
    if (!(scrolled.room > 20) || !(scrolled.at > 20)) fail(`could not scroll the meld to test it: ${JSON.stringify(scrolled)}`);
    else if (!scrolled.hit || scrolled.again !== 0 || !scrolled.over) fail(`a scrolled meld loses its way on: ${JSON.stringify(scrolled)}`);
    else ok('scrolled to the bottom, "Ready to Play" is still in reach; put away and laid out again, the meld opens at the top');

    const trump = await page.evaluate(() => {
      const mine = [...document.querySelectorAll('.anim-card.my-card')];
      const isTrump = e => e.dataset.key.slice(-2, -1) === V.trump;
      const tint = e => getComputedStyle(e.querySelector('.anim-card-front')).backgroundImage;
      const plain = mine.find(e => !isTrump(e) && !e.querySelector('.face-card'));
      return { n: mine.filter(isTrump).length,
               classed: mine.every(e => e.classList.contains('trump-suit') === isTrump(e)),
               tinted: mine.filter(isTrump).every(e => tint(e).includes('gradient') && (!plain || tint(e) !== tint(plain))) };
    });
    if (!trump.n || !trump.classed || !trump.tinted) fail(`trump cards in my hand are not highlighted: ${JSON.stringify(trump)}`);
    else ok(`all ${trump.n} trump cards in my hand are tinted`);
    if (await solid()) fail('a card is see-through or has something laid over it (meld)');

    await page.click('#meld-ready-btn');
    await page.waitForFunction(() => V.phase === 'playing' && !document.getElementById('meld-board').classList.contains('visible'), null, { timeout: 8000 })
      .then(() => ok('Ready clears the meld away and play begins'), () => fail('play did not begin after Ready'));

    // I won the bid, so I lead: one of the new cards, which must lose its mark on the table
    await activateCard(page, await page.evaluate(() => V.passedIds[0]));

    // play the hand out: shaded cards stay solid, and a played card carries no hand markings
    let shaded = 0, lowered = 0, marks = 0, stale = 0, seeThrough = 0;
    await playUntil(page, async s => {
      const r = await page.evaluate(() => {
        const off = [...document.querySelectorAll('.anim-card.my-card.disabled-anim')];
        return {
          shaded: off.filter(c => getComputedStyle(c.querySelector('.anim-card-front')).filter.includes('brightness')).length,
          lowered: off.filter(c => new DOMMatrix(getComputedStyle(c.querySelector('.anim-card-inner')).transform).m42 > 0).length,
          marks: document.querySelectorAll('.trick-card-anim.trump-suit, .trick-card-anim.received-anim, .trick-card-anim.raised-anim').length,
          // (V is ahead of the screen while a view is being animated in: only look once it has been drawn)
          stale: !applying && V.phase === 'playing' && V.hands[myPos].length < 12 ? document.querySelectorAll('.anim-card.my-card.received-anim').length : 0,
        };
      });
      shaded += r.shaded; lowered += r.lowered; marks += r.marks; stale += r.stale;
      if (r.shaded) seeThrough += await solid();
      return s.roundModal || s.overModal;
    }, { bid: 'min' });
    if (marks) fail('a card on the table still carries its trump tint or NEW mark');
    else ok('once played, a card loses the trump tint and the NEW mark');
    if (stale) fail('cards in my hand are still marked NEW after the first card was played');
    else ok('the NEW marks are gone once the first card is played');
    if (!shaded) fail('no unplayable card was ever shaded');
    else if (seeThrough) fail('a shaded card is see-through or has an overlay');
    else if (!lowered) fail('shaded cards do not sit lower in the hand');
    else ok('cards that cannot be played are shaded, sit a little lower, and stay solid: nothing shows through, nothing is laid over them');
    if (errors.length) fail('page errors: ' + errors.join(' | '));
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
    if ([...hints].some(h => /beat|head|trump it|must trump/.test(h))) fail(`follow-suit rules still show must-head wording: ${[...hints].join(' / ')}`);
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

let ran = 0;
for (const [name, run] of Object.entries(CASES)) {
  if (only.length && !only.some(o => name.includes(o))) continue;
  ran++;
  console.log(`\n── ${name} ──`);
  try { await run(); }
  catch (e) { fail(`${name}: ${e.message.split('\n')[0]}`); }
}

if (!ran) fail(`no test case matches ${only.join(', ')} (cases: ${Object.keys(CASES).join(', ')})`);
await browser.close();
site.close();
console.log(rep.failures ? `\n${rep.failures} FAILURES` : '\nE2E PASSED');
process.exit(rep.failures ? 1 : 0);
