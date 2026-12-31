// ══════════════════════════════════════════════════════════════
//  arena.mjs — is a change to the computer players an improvement?
//
//    git show main:js/bots.js > /tmp/old-bots.js
//    node tests/arena.mjs --b /tmp/old-bots.js [--pairs 200] [--seed 1]
//                         [--rules '{"passPeek":"no_peek"}'] [--a other-bots.js]
//
//  Plays full games with bot set A (default: js/bots.js) as one
//  partnership and bot set B as the other. Every seeded sequence of
//  deals is played twice with the partnerships swapped, so the luck of
//  the cards cancels and what remains is skill. |z| above 2 is a
//  result worth believing; a few hundred pairs are usually needed.
// ══════════════════════════════════════════════════════════════

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { root } from './driver.mjs';

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : dflt;
}
if (!arg('b')) {
  console.error('usage: node tests/arena.mjs --b <other bots.js> [--a <bots.js>] [--pairs 200] [--rules <json>] [--seed 1] [--quiet]');
  process.exit(2);
}
const ENGINE = resolve(arg('engine', root));
const BOTS_A = resolve(arg('a', join(root, 'js/bots.js')));
const BOTS_B = resolve(arg('b'));
const PAIRS  = parseInt(arg('pairs', '200'), 10);   // each pair = 2 games (sides swapped)
const RULES  = JSON.parse(arg('rules', '{}'));
const SEED0  = parseInt(arg('seed', '1'), 10);
const QUIET  = process.argv.includes('--quiet');

const engineSrc = ['js/cards.js', 'js/meld.js', 'js/rules.js']
  .map(f => readFileSync(join(ENGINE, f), 'utf8')).join('\n;\n');

function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

/** A realm holding the engine (+ optionally one bots file) with a seedable Math.random */
function makeRealm(botsFile) {
  const m = Object.create(Math);
  let rng = Math.random;
  m.random = () => rng();
  const ctx = { console, Math: m, JSON };
  vm.createContext(ctx);
  vm.runInContext(engineSrc, ctx, { filename: 'engine.js' });
  if (botsFile) vm.runInContext(readFileSync(botsFile, 'utf8'), ctx, { filename: botsFile });
  const api = vm.runInContext(`({
    POSITIONS, newRound, dealCards, processBid, processTrump, processPass, processReturn,
    processPlayCard, startPlaying, legalPlays, nextToPlay, checkWinner, teamOf, partnerOf, cardKey,
    botDecide: (typeof botDecide !== 'undefined' ? botDecide : null),
    botFallback: (typeof botFallback !== 'undefined' ? botFallback : null),
  })`, ctx);
  api.seed = s => { rng = mulberry32(s); };
  return api;
}

const E  = makeRealm(null);     // authoritative engine + dealing
const RA = makeRealm(BOTS_A);
const RB = makeRealm(BOTS_B);

function actorOf(state) {
  switch (state.phase) {
    case 'bidding':      return state.currentBidder;
    case 'naming_trump': return state.highBidder;
    case 'passing':      return E.partnerOf(state.highBidder);
    case 'returning':    return state.highBidder;
    case 'playing':      return E.nextToPlay(state);
    default:             return null;
  }
}

function apply(state, actor, act) {
  switch (act.action) {
    case 'bid':          return E.processBid(state, actor, act.amount);
    case 'name_trump':   return E.processTrump(state, actor, act.suit);
    case 'pass_cards':   return E.processPass(state, actor, act.cards);
    case 'return_cards': return E.processReturn(state, actor, act.cards);
    case 'play_card':    return E.processPlayCard(state, actor, act.card);
  }
  return { ok: false, error: 'unknown action' };
}

/** Play one full game. teamA = 'ns' | 'ew' (which partnership uses bot set A). */
function playGame(seed, teamA, tally) {
  E.seed(seed); RA.seed(seed ^ 0x5bd1e995); RB.seed(seed ^ 0x1b873593);
  let state = E.newRound(null, RULES);
  E.dealCards(state);
  let steps = 0;
  while (true) {
    if (++steps > 60000) throw new Error('runaway game');
    if (state.phase === 'meld') { E.startPlaying(state); continue; }
    if (state.phase === 'round_over') {
      const r = state.lastRoundResult;
      const side = r.bidTeam === teamA ? tally.A : tally.B;
      side.bidsWon++; side.bidSum += r.highBid;
      if (r.bidMet) { side.made++; side.madeTotal += r.bidTotal; } else side.set++;
      tally.rounds++;
      const w = E.checkWinner(state);
      if (w) return { winner: w === teamA ? 'A' : 'B', margin: (state.scores[teamA] - state.scores[teamA === 'ns' ? 'ew' : 'ns']) };
      state = E.newRound(state); E.dealCards(state);
      continue;
    }
    const actor = actorOf(state);
    const R = E.teamOf(actor) === teamA ? RA : RB;
    const who = R === RA ? tally.A : tally.B;
    let act = R.botDecide(state, actor);
    let res = act ? apply(state, actor, act) : { ok: false, error: 'no action' };
    if (!res.ok) {
      who.illegal++;
      if (!QUIET && who.illegal <= 3) console.error(`illegal ${act && act.action} by ${actor}: ${res.error}`);
      act = R.botFallback ? R.botFallback(state, actor) : null;
      res = act ? apply(state, actor, act) : res;
      if (!res.ok) throw new Error('bot stuck: ' + res.error);
    }
    if (res.redeal) { tally.redeals++; state = E.newRound(state); E.dealCards(state); }
  }
}

const mk = () => ({ bidsWon: 0, bidSum: 0, made: 0, madeTotal: 0, set: 0, illegal: 0 });
const tally = { A: mk(), B: mk(), rounds: 0, redeals: 0 };
let winsA = 0, winsB = 0, marginSum = 0, pairSplit = 0, pairA = 0, pairB = 0;
const t0 = Date.now();
for (let i = 0; i < PAIRS; i++) {
  const seed = SEED0 * 1000003 + i * 7919;
  const g1 = playGame(seed, 'ns', tally);
  const g2 = playGame(seed, 'ew', tally);
  for (const g of [g1, g2]) { if (g.winner === 'A') winsA++; else winsB++; marginSum += g.margin; }
  if (g1.winner === 'A' && g2.winner === 'A') pairA++;
  else if (g1.winner === 'B' && g2.winner === 'B') pairB++;
  else pairSplit++;
}
const n = winsA + winsB;
const p = winsA / n;
const se = Math.sqrt(0.25 / n);
const z = (p - 0.5) / se;
const pct = x => (100 * x).toFixed(1) + '%';
const side = s => `bids won ${s.bidsWon} (avg ${(s.bidSum / Math.max(1, s.bidsWon)).toFixed(1)}) · made ${pct(s.made / Math.max(1, s.bidsWon))} · set ${pct(s.set / Math.max(1, s.bidsWon))} · avg made total ${(s.madeTotal / Math.max(1, s.made)).toFixed(1)}` + (s.illegal ? ` · ILLEGAL ${s.illegal}` : '');
console.log(`A = ${BOTS_A}\nB = ${BOTS_B}\nrules = ${JSON.stringify(RULES)}`);
console.log(`games ${n} (${PAIRS} mirrored pairs) · rounds ${tally.rounds} · redeals ${tally.redeals} · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log(`A wins ${winsA} (${pct(p)})  ·  B wins ${winsB} (${pct(1 - p)})  ·  z = ${z.toFixed(2)}  ·  avg final margin A−B = ${(marginSum / n).toFixed(1)}`);
console.log(`mirrored pairs: A swept ${pairA} · B swept ${pairB} · split ${pairSplit}`);
console.log(`A: ${side(tally.A)}`);
console.log(`B: ${side(tally.B)}`);
console.log(JSON.stringify({ winRateA: +p.toFixed(4), z: +z.toFixed(2), games: n, marginA: +(marginSum / n).toFixed(2),
  setRateA: +(tally.A.set / Math.max(1, tally.A.bidsWon)).toFixed(4), setRateB: +(tally.B.set / Math.max(1, tally.B.bidsWon)).toFixed(4),
  illegalA: tally.A.illegal, illegalB: tally.B.illegal }));
