// ══════════════════════════════════════════════════════════════
//  e2e-multi.test.mjs — a real table of several browsers
//  Run: node tests/e2e-multi.test.mjs
//
//  The vendored PeerJS is swapped for tests/peer-stub.js, so a host
//  page and guest pages of one browser context form a table with no
//  network. Covers the lobby (invite link, read-only host rules,
//  duplicate names, kick, seat swap, wrong code), per-seat hand
//  redaction on every state of a hand, a guest refreshing, a guest
//  dropping silently, the host refreshing and resuming, hostile and
//  malformed messages, game over and "Play Again".
// ══════════════════════════════════════════════════════════════

import { requirePlaywright, serve, blockExternal, watchErrors, snapshot, act, reporter } from './driver.mjs';

const { chromium } = requirePlaywright();
const site = await serve({ stubPeer: true });
const rep = reporter();
const { ok, fail } = rep;

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
await blockExternal(context);
const errors = [];

async function open(tag, query = '') {
  const page = await context.newPage();
  watchErrors(page, errors, tag + ' ');
  page.on('dialog', d => d.accept().catch(() => {}));   // "leave this page?" on a host refresh
  await page.goto(site.url + query);
  return page;
}
const text = (page, sel) => page.evaluate(s => document.querySelector(s)?.textContent || '', sel);
const check = (cond, good, bad) => cond ? ok(good) : fail(bad || good);

// What no seat may ever be sent: cards still hidden in other hands, ids, tokens.
const leakCheck = host => host.evaluate(() => {
  const problems = [];
  if (!G) return problems;
  for (const pos of POSITIONS) {
    const view = buildPlayerView(G, pos);
    const json = JSON.stringify(view);
    const team = G.highBidder && (pos === G.highBidder || pos === partnerOf(G.highBidder));
    const allowed = new Set(team ? [...(view.passedIds || []), ...(view.returnedIds || [])] : []);
    const hidden = [];
    for (const q of POSITIONS) if (q !== pos) for (const c of G.hands[q]) hidden.push(c.id);
    if (G.highBidder && pos !== partnerOf(G.highBidder)) for (const c of (G.pendingPass || [])) hidden.push(c.id);
    for (const id of hidden) {
      if (!allowed.has(id) && json.includes('"' + id + '"')) problems.push(`${pos} is sent ${id}, a card hidden in another hand (${G.phase})`);
    }
    if (/token|anon-|pinochle-/.test(json)) problems.push(`${pos}'s view carries a peer id or seat token`);
    if (G.phase === 'returning' && G.rules.passPeek === 'no_peek' && pos === G.highBidder && (view.passedIds || []).length) {
      problems.push('no-peek: the bidder was told which cards were passed before returning');
    }
  }
  return problems;
});

/** Drive every page until done() — and audit the host's outgoing views throughout */
async function driveUntil(pages, done, { timeout = 240000, bid = 'pass', label = '' } = {}) {
  const deadline = Date.now() + timeout;
  let quiet = 0;
  while (Date.now() < deadline) {
    if (await done().catch(() => false)) return true;
    let acted = false;
    for (const [i, p] of pages.entries()) {
      const s = await snapshot(p).catch(() => null);
      if (!s) continue;
      if (await act(p, s, { bid: typeof bid === 'function' ? bid(i, s) : bid }).catch(() => null)) acted = true;
    }
    for (const leak of await leakCheck(pages[0]).catch(() => [])) fail(leak);
    quiet = acted ? 0 : quiet + 1;
    if (quiet > 400) break;
    await pages[0].waitForTimeout(acted ? 90 : 120);
  }
  const state = await pages[0].evaluate(() => G && ({ phase: G.phase, bidder: G.currentBidder, next: G.phase === 'playing' ? nextToPlay(G) : null, hold: animHold })).catch(() => null);
  fail(`${label || 'table'} stalled or timed out — host state ${JSON.stringify(state)}`);
  return false;
}

const hostHand = (host, pos) => host.evaluate(p => G.hands[p].map(c => c.id).sort().join(','), pos);
const myHand = page => page.evaluate(() => Array.isArray(V?.hands?.[myPos]) ? V.hands[myPos].map(c => c.id).sort().join(',') : null);
const seated = (host, pos) => host.evaluate(p => { const i = playerMap[p]; return !!i && !i.bot && !i.away && !!dataConns[p]; }, pos);

// ═════════════ 1. LOBBY ═════════════
console.log('\n── lobby ──');
const alice = await open('alice');
await alice.fill('#host-name', 'Alice');
await alice.selectOption('#hr-passPeek', 'no_peek');
await alice.selectOption('#hr-pace', 'fast');
await alice.click('[data-action="createRoom"]');
await alice.waitForFunction(() => /^[A-Z0-9]{5}$/.test(document.getElementById('room-code-display').textContent.trim()));
const code = (await text(alice, '#room-code-display')).trim();
check(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{5}$/.test(code), `table created with a 5-character code (${code})`, `bad room code ${code}`);

// an invite link pre-fills the code and leads with the join form
const bob = await open('bob', `?room=${code}`);
check(await bob.inputValue('#room-input') === code, 'invite link pre-fills the room code');
await bob.fill('#join-name', 'Bob');
await bob.click('#join-btn');
await bob.waitForFunction(() => document.getElementById('join-status').textContent.includes("You're in"), null, { timeout: 15000 });
await alice.waitForFunction(() => document.getElementById('lobby-players-list').textContent.includes('Bob'));
ok('Bob joined and shows on the host\'s seat list');

// guests see the host's rules, read-only — and see changes as the host makes them
let r = await bob.evaluate(() => ({ peek: document.getElementById('hr-passPeek').value, disabled: [...document.querySelectorAll('#house-rules select')].every(s => s.disabled) }));
check(r.peek === 'no_peek' && r.disabled, 'guest sees the host\'s house rules, read-only', `guest rules panel wrong: ${JSON.stringify(r)}`);
await alice.selectOption('#hr-goal', '300');
await bob.waitForFunction(() => document.getElementById('hr-goal').value === '300', null, { timeout: 5000 })
  .then(() => ok('a rule changed by the host updates on the guest\'s screen'), () => fail('host rule change did not reach the guest'));

// a second "Bob" gets a distinct name; the host can remove a guest
const dup = await open('dup');
await dup.fill('#join-name', 'Bob');
await dup.fill('#room-input', code.toLowerCase());          // codes are case-insensitive
await dup.click('#join-btn');
await alice.waitForFunction(() => playerMap.west && playerMap.west.name === 'Bob 2', null, { timeout: 15000 })
  .then(() => ok('two players cannot share a name (second becomes "Bob 2")'), () => fail('duplicate name was not made distinct'));
await alice.click('#lobby-players-list .lobby-player-slot:nth-child(2) .slot-btn[aria-label^="Remove"]');
await dup.waitForFunction(() => document.getElementById('join-status').textContent.includes('removed'), null, { timeout: 8000 })
  .then(() => ok('the host can remove a guest, who is told so'), () => fail('kicked guest was not told'));
check(await alice.evaluate(() => playerMap.west === null), 'the removed guest\'s seat is free again');
await dup.close();

const cara = await open('cara');
await cara.fill('#join-name', 'Cara');
await cara.fill('#room-input', code);
await cara.click('#join-btn');
await cara.waitForFunction(() => document.getElementById('join-status').textContent.includes("You're in"), null, { timeout: 15000 });
check(await cara.evaluate(() => myPos) === 'west', 'third player takes the next free seat');

// the host chooses the partnerships by swapping seats
await alice.click('#lobby-players-list .slot-btn[aria-label="Swap Bob\'s seat"]');
await alice.click('#lobby-players-list .slot-btn[aria-label="Swap Cara\'s seat"]');
await cara.waitForFunction(() => myPos === 'north', null, { timeout: 5000 }).catch(() => {});
r = { bob: await bob.evaluate(() => myPos), cara: await cara.evaluate(() => myPos), host: await alice.evaluate(() => [playerMap.north?.name, playerMap.west?.name]) };
check(r.bob === 'west' && r.cara === 'north' && r.host.join() === 'Cara,Bob', 'host swapped seats: Cara is now the host\'s partner', `seat swap wrong: ${JSON.stringify(r)}`);

// a wrong code fails cleanly and leaves the form usable
const lost = await open('lost');
await lost.fill('#join-name', 'Lost');
await lost.fill('#room-input', 'ZZZZZ');
await lost.click('#join-btn');
await lost.waitForFunction(() => document.getElementById('join-status').textContent.includes('No table found'), null, { timeout: 20000 })
  .then(() => ok('a wrong room code is reported plainly'), () => fail('wrong room code gave no clear message'));
check(await lost.evaluate(() => peer === null && !lobbyBusy), 'the join form can be retried after a wrong code');
await lost.close();

// ═════════════ 2. A HAND, THREE HUMANS + ONE COMPUTER ═════════════
console.log('\n── first hand ──');
const pages = [alice, bob, cara];
await alice.click('#start-btn');
await Promise.all(pages.map(p => p.waitForSelector('#game.active')));
await Promise.all(pages.map(p => p.waitForFunction(() => typeof V !== 'undefined' && V && V.phase)));
r = await bob.evaluate(() => ({ mine: Array.isArray(V.hands[myPos]) && V.hands[myPos].length, others: POSITIONS.filter(p => p !== myPos).map(p => JSON.stringify(V.hands[p])), rules: V.rules.passPeek, goal: V.rules.goal }));
check(r.mine === 12 && r.others.every(o => o === '{"count":12}'), 'a guest holds its own 12 cards and only a count of everyone else\'s', `redaction wrong: ${JSON.stringify(r)}`);
check(r.rules === 'no_peek' && r.goal === 300, 'the game runs on the host\'s house rules');

// Bob (west) bids so the humans exercise pass / no-peek return too
const bobBids = i => i === 1 ? 'min' : 'pass';
await driveUntil(pages, async () => (await Promise.all(pages.map(p => snapshot(p)))).every(s => s.roundModal || s.overModal),
  { bid: bobBids, label: 'hand 1' });
const views = await Promise.all(pages.map(p => p.evaluate(() => ({ scores: V.scores, hist: V.history.length, log: logHistory.join(' | '),
  next: document.getElementById('next-round-btn').offsetParent !== null }))));
check(views.every(v => JSON.stringify(v.scores) === JSON.stringify(views[0].scores)), `all three screens agree on the score (${JSON.stringify(views[0].scores)})`);
check(views[0].next && !views[1].next && !views[2].next, 'only the host is offered "Next Hand"');
check(/\bYou\b/.test(views[1].log) && /Alice/.test(views[1].log) && !/\b(south|west|north|east)\b/.test(views[1].log),
  'the log names players ("You", "Alice"), never compass seats', `guest log: ${views[1].log.slice(0, 240)}`);

// ═════════════ 3. HOSTILE AND MALFORMED INPUT ═════════════
console.log('\n── hostile input ──');
const before = await alice.evaluate(() => JSON.stringify(G));
await bob.evaluate(() => {
  const send = m => dataConns.host.send(m);
  for (const m of [
    { action: 'next_round' }, { action: 'new_game' }, { action: 'bench', seat: 'south' }, { action: 'bench', seat: 'north' },
    { action: 'bid', amount: 500 }, { action: 'bid', amount: '26; drop' }, { action: 'name_trump', suit: 'S' },
    { action: 'play_card', card: null }, { action: 'play_card', card: { r: 'A', s: 'S', id: 'AS0' } }, { action: 'play_card' },
    { action: 'pass_cards', cards: 'AS0' }, { action: 'return_cards', cards: [null, 3, {}] }, { action: 'meld_ready' },
    { action: 'toString' }, { action: '__proto__' }, { action: 'constructor', seat: 'south' }, { action: 42 },
    { type: 'game_state', state: { hands: {}, scores: { ns: 999, ew: 0 } } }, { type: 'welcome', pos: 'south' },
    null, 7, 'play_card', [], { nested: { action: 'bid' } },
  ]) { try { send(m); } catch {} }
});
// a stranger who knows the code cannot act (the game is under way and has no free chair)
const mallory = await open('mallory');
r = await mallory.evaluate(async code => {
  await loadPeerJS();
  const p = new Peer();
  await new Promise(res => p.on('open', res));
  const c = p.connect('pinochle-' + code, { metadata: { name: 'Alice', token: 'guess' } });
  const got = [];
  c.on('data', m => got.push(m));
  await new Promise(res => c.on('open', res));
  for (const m of [{ action: 'next_round' }, { action: 'bid', amount: 30 }, { action: 'play_card', card: { r: 'A', s: 'S', id: 'AS0' } }, { type: 'ping' }]) c.send(m);
  await new Promise(res => setTimeout(res, 1200));
  return got.map(m => m.type + ':' + (m.error || ''));
}, code);
check(r.length === 1 && /^error:.*under way/.test(r[0]), 'a stranger with the code is turned away from a full game', `stranger got: ${JSON.stringify(r)}`);
await mallory.close();
await alice.waitForTimeout(400);
const after = await alice.evaluate(() => ({ g: JSON.stringify(G), names: POSITIONS.map(p => playerMap[p].name).join() }));
check(after.g === before, 'forged, out-of-turn and malformed messages leave the game untouched', 'hostile messages changed the host\'s game state');
check(after.names === 'Alice,Bob,Cara,Ace', 'nobody was unseated or renamed');

// a failed video call to some other peer must not end a guest's session
await bob.evaluate(() => peer.emit('error', Object.assign(new Error('Could not connect to peer anon-nobody'), { type: 'peer-unavailable' })));
await bob.waitForTimeout(300);
check(await bob.evaluate(() => joined && !!dataConns.host && !document.getElementById('reconnect-overlay').classList.contains('visible')),
  'a failed call to another player does not disturb a guest\'s seat');
// a dropped broker socket is repaired
await alice.evaluate(() => __peerStub.dropBroker());
await alice.waitForFunction(() => peer && !peer.disconnected, null, { timeout: 8000 })
  .then(() => ok('a lost connection to the broker is re-established'), () => fail('host did not reconnect to the broker'));

// ═════════════ 4. A GUEST REFRESHES ═════════════
console.log('\n── guest refresh ──');
await alice.click('#next-round-btn');
await driveUntil(pages, async () => { const s = await snapshot(alice); return s.dealNum >= 2 && s.phase === 'playing' && s.handLen <= 10; }, { label: 'hand 2 (opening)' });
await bob.reload();
await bob.waitForSelector('#game.active', { timeout: 20000 })
  .then(() => ok('a refreshed guest goes straight back into the game'), () => fail('refreshed guest did not rejoin'));
await bob.waitForFunction(() => typeof V !== 'undefined' && V && Array.isArray(V.hands[myPos]), null, { timeout: 10000 }).catch(() => {});
await alice.waitForFunction(() => playerMap.west && !playerMap.west.away && !!dataConns.west, null, { timeout: 10000 }).catch(() => {});
await bob.waitForTimeout(500);
r = { pos: await bob.evaluate(() => myPos), same: await myHand(bob) === await hostHand(alice, 'west'), seated: await seated(alice, 'west') };
check(r.pos === 'west' && r.same && r.seated, 'same seat, same cards, and the computer hands the chair back', `rejoin state wrong: ${JSON.stringify(r)}`);
await cara.waitForFunction(() => /Bob lost connection/.test(logHistory.join('|')) && /Bob is back/.test(logHistory.join('|')), null, { timeout: 8000 })
  .then(() => ok('the table is told when a player drops and returns'),
        async () => fail('drop/return was not announced — log: ' + (await cara.evaluate(() => logHistory.slice(-8).join(' | ')))));

// ═════════════ 5. A GUEST VANISHES WITHOUT A WORD ═════════════
console.log('\n── silent drop ──');
await cara.evaluate(() => { __peerStub.blackhole = true; });
const t0 = Date.now();
await driveUntil([alice, bob], () => alice.evaluate(() => !!playerMap.north.away), { timeout: 30000, label: 'waiting for the drop to be noticed' });
const noticed = ((Date.now() - t0) / 1000).toFixed(1);
check(await alice.evaluate(() => playerMap.north.bot && playerMap.north.away), `a silent drop is noticed by heartbeat (after ${noticed}s) and the computer takes over`);
await cara.waitForFunction(() => document.getElementById('reconnect-overlay').classList.contains('visible'), null, { timeout: 20000 })
  .then(() => ok('the dropped player sees "Reconnecting…"'), () => fail('dropped player was not told'));
// the game does not wait for her
const trickBefore = await alice.evaluate(() => G.trickHistory.length + G.dealNum * 100);
await driveUntil([alice, bob], () => alice.evaluate(n => G.trickHistory.length + G.dealNum * 100 > n + 1 || G.phase === 'round_over', trickBefore), { timeout: 60000, label: 'play with a computer stand-in' });
ok('play carries on with the computer in her chair');
if (await alice.evaluate(() => G.phase === 'round_over' && !G.winner)) { await alice.click('#next-round-btn').catch(() => {}); }
await cara.evaluate(() => { __peerStub.blackhole = false; });
await alice.waitForFunction(() => playerMap.north && !playerMap.north.away && !!dataConns.north, null, { timeout: 30000 })
  .then(() => ok('when her connection returns she is reseated automatically'), () => fail('dropped player was not reseated'));
await cara.waitForFunction(() => !document.getElementById('reconnect-overlay').classList.contains('visible') && typeof V !== 'undefined' && V, null, { timeout: 10000 }).catch(() => {});
await cara.waitForTimeout(600);
check(await myHand(cara) === await hostHand(alice, 'north'), 'her screen shows the table as it is now');

// ═════════════ 6. THE HOST REFRESHES ═════════════
console.log('\n── host refresh ──');
await driveUntil(pages, async () => { const s = await snapshot(alice); return s.phase === 'playing' && s.handLen <= 9 && s.handLen >= 2 && s.trickLen > 0; }, { label: 'mid-hand' });
const saved = await alice.evaluate(() => ({ deal: G.dealNum, scores: JSON.stringify(G.scores), tricks: G.trickHistory.length, room: roomCode }));
await alice.reload();
await alice.waitForSelector('#resume-banner', { state: 'visible', timeout: 10000 });
await bob.waitForFunction(() => document.getElementById('reconnect-overlay').classList.contains('visible'), null, { timeout: 25000 })
  .then(() => ok('guests are told the table went away and keep trying'), () => fail('guest did not notice the host leaving'));
await alice.click('[data-action="resumeHostGame"]');
await alice.waitForSelector('#game.active', { timeout: 20000 });
r = await alice.evaluate(() => ({ deal: G.dealNum, scores: JSON.stringify(G.scores), tricks: G.trickHistory.length, room: roomCode }));
check(r.room === saved.room && r.deal === saved.deal && r.scores === saved.scores && r.tricks >= saved.tricks,
  `the host resumes the same table (${r.room}) mid-hand`, `resumed state differs: ${JSON.stringify({ saved, r })}`);
await alice.waitForFunction(() => ['west', 'north'].every(p => playerMap[p] && !playerMap[p].away && dataConns[p]), null, { timeout: 40000 })
  .then(() => ok('both guests find the resumed table and get their own seats back'), () => fail('guests did not all return after the host resumed'));
await bob.waitForTimeout(800);
r = { bob: await bob.evaluate(() => myPos), cara: await cara.evaluate(() => myPos),
      bobHand: await myHand(bob) === await hostHand(alice, 'west'), caraHand: await myHand(cara) === await hostHand(alice, 'north'),
      overlays: await Promise.all([bob, cara].map(p => p.evaluate(() => document.getElementById('reconnect-overlay').classList.contains('visible')))) };
check(r.bob === 'west' && r.cara === 'north' && r.bobHand && r.caraHand && !r.overlays.some(Boolean), 'everyone holds the right cards again', `after resume: ${JSON.stringify(r)}`);

// ═════════════ 7. GAME OVER AND PLAY AGAIN ═════════════
console.log('\n── game over / play again ──');
await alice.evaluate(() => { G.scores.ns = G.rules.goal - 1; G.scores.ew = G.rules.goal - 1; });
for (let hands = 0; hands < 6; hands++) {
  await driveUntil(pages, async () => (await Promise.all(pages.map(p => snapshot(p)))).every(s => s.roundModal || s.overModal), { label: 'final hands' });
  if ((await snapshot(alice)).overModal) break;
  await alice.click('#next-round-btn');
  await alice.waitForFunction(() => V.phase !== 'round_over');
}
r = await Promise.all(pages.map(p => p.evaluate(() => ({ over: document.getElementById('gameover-modal').classList.contains('visible'), winner: V.winner,
  again: document.getElementById('play-again-btn').offsetParent !== null, rows: document.querySelectorAll('#gameover-hand .round-row').length }))));
check(r.every(v => v.over && v.winner === r[0].winner && v.rows >= 5), `every screen shows the result (${r[0].winner} win) with the deciding hand`, `game over state: ${JSON.stringify(r)}`);
check(r[0].again && !r[1].again && !r[2].again, 'only the host can start the next game');
const oldGame = await alice.evaluate(() => G.gameId);
await bob.evaluate(() => sendToHost({ action: 'new_game' }));
await alice.waitForTimeout(300);
check(await alice.evaluate(id => G.gameId === id, oldGame), 'a guest cannot restart the game');
await alice.click('#play-again-btn');
await Promise.all(pages.map(p => p.waitForFunction(id => V && V.gameId !== id && V.phase === 'bidding' &&
  !document.getElementById('gameover-modal').classList.contains('visible'), oldGame, { timeout: 15000 })))
  .then(() => ok('"Play Again" deals a fresh game to the same table, seats and rules kept'), () => fail('play again did not reach every screen'));
r = await bob.evaluate(() => ({ scores: V.scores, pos: myPos, peek: V.rules.passPeek, hand: V.hands[myPos].length }));
check(r.scores.ns === 0 && r.scores.ew === 0 && r.pos === 'west' && r.peek === 'no_peek' && r.hand === 12, 'scores are back to zero', `new game state: ${JSON.stringify(r)}`);

// ═════════════ 8. LEAVING ═════════════
console.log('\n── leaving ──');
await cara.evaluate(() => leaveTable());
await cara.waitForSelector('#lobby', { state: 'visible', timeout: 10000 }).catch(() => {});
await alice.waitForFunction(() => playerMap.north.away === true, null, { timeout: 10000 }).catch(() => {});
r = { away: await alice.evaluate(() => !!playerMap.north.away), forgot: await cara.evaluate(() => sessionStorage.getItem('pinochle-client') === null),
      rejoinBanner: await cara.evaluate(() => document.getElementById('rejoin-banner').style.display !== 'none') };
check(r.away && r.forgot && !r.rejoinBanner, 'a player who leaves is not dragged back in, and the computer covers the seat', `leave state: ${JSON.stringify(r)}`);

if (errors.length) fail('page errors:\n  ' + [...new Set(errors)].join('\n  '));
await browser.close();
site.close();
console.log(rep.failures ? `\n${rep.failures} FAILURES` : '\nMULTIPLAYER E2E PASSED');
process.exit(rep.failures ? 1 : 0);
