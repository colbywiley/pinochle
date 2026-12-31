// ══════════════════════════════════════════
//  bots.js — computer players
//  Pure decision functions: (state, pos) → choice.
//  Bots run on the host, which holds the full state, but they only
//  ever READ what their seat could legitimately know: their own hand,
//  the cards played so far, the bids, the melds shown on the table and
//  (for the two partners involved) the cards that were passed.
//
//  How they think:
//   • Memory — every played card is counted; failing to follow suit,
//     to trump or to head a trick reveals voids and "nothing higher
//     than X" limits for that seat; the meld display reveals holdings.
//   • Bidding / trump — Monte Carlo: deal the unseen cards at random,
//     play the hand out under the house rules in force, and bid what
//     the resulting distribution supports.
//   • Passing — try every possible set of cards against imagined
//     partner hands and keep the one worth the most meld and power.
//   • Play — the bid team draws trump, everyone cashes cards that
//     cannot be beaten, nobody leads an ace into a known void, counters
//     go on a partner's sure winner and junk on an opponent's.
//
//  The heavy decisions are written as generators so the browser can
//  run them in small slices (botPrepare) without stalling animation;
//  tests and simulations just run them to completion (botDecide).
// ══════════════════════════════════════════

const BOT_TUNING = {
  bidSamples: 20,        // random layouts per trump suit when valuing a hand
  trumpSamples: 28,      // layouts per suit when actually naming trump
  bidConfidence: 0.52,   // need this chance of making the bid to go on
  raisePartner: 0.82,    // …and this much to outbid our own partner
  maxSuitsTried: 3,      // only roll out the most promising trump suits
  passSamples: 30,       // partner hands imagined when choosing a pass / return
  passEvalBudget: 12000, // cap on meld evaluations per pass decision
  shortSuit: 1.5,        // quick return: pull toward emptying a short side suit
};

// ── Small helpers ────────────────────────────────────────────

const botTypeOf = c => c.r + c.s;

function botLowest(cards, valFn) {
  return cards.reduce((best, c) => (valFn(c) < valFn(best) ? c : best), cards[0]);
}
function botHighest(cards, valFn) {
  return cards.reduce((best, c) => (valFn(c) > valFn(best) ? c : best), cards[0]);
}

/** Is this seat the dealer who must open because everyone else passed? */
function botIsStuck(state, pos) {
  return state.rules.stickDealer && pos === state.dealer && state.highBid === 0 &&
    POSITIONS.filter(p => p !== state.dealer).every(p => state.bids[p] === 0);
}

/** Card types a seat must hold, as revealed by the meld it showed */
function botMeldHoldings(breakdown, trump) {
  const byClass = {};  // class -> type -> count
  const add = (cls, r, s, n = 1) => {
    const m = (byClass[cls] ||= {});
    m[r + s] = (m[r + s] || 0) + n;
  };
  for (const [label] of (breakdown || [])) {
    if (label === 'Double Run')        for (const r of ['A','10','K','Q','J']) add('run', r, trump, 2);
    else if (label === 'Run in Trump') for (const r of ['A','10','K','Q','J']) add('run', r, trump, 1);
    else if (label === 'Royal Marriage') { add('marr', 'K', trump); add('marr', 'Q', trump); }
    else if (label.startsWith('Marriage ')) {
      const s = SUITS.find(x => SUIT_SYM[x] === label.slice(9).trim());
      if (s) { add('marr', 'K', s); add('marr', 'Q', s); }
    }
    else if (label === 'Double Pinochle') { add('pin', 'J', 'D', 2); add('pin', 'Q', 'S', 2); }
    else if (label === 'Pinochle')        { add('pin', 'J', 'D', 1); add('pin', 'Q', 'S', 1); }
    else if (label.startsWith('Dix'))     add('dix', '9', trump);
    else {
      const around = { Aces: 'A', Kings: 'K', Queens: 'Q', Jacks: 'J' };
      for (const [name, r] of Object.entries(around)) {
        if (label === `Double ${name}`)      for (const s of SUITS) add('ar' + r, r, s, 2);
        else if (label === `${name} Around`) for (const s of SUITS) add('ar' + r, r, s, 1);
      }
    }
  }
  // Different meld classes can share a card, so take the largest need per
  // card — except a run and a separate royal marriage, which use different
  // kings and queens of trump and therefore add up.
  const out = {};
  const run = byClass.run || {}, marr = byClass.marr || {};
  for (const cls of Object.keys(byClass)) {
    for (const [t, n] of Object.entries(byClass[cls])) {
      let need = n;
      if (cls === 'marr' && run[t]) need = n + run[t];
      if (cls === 'run' && marr[t]) need = n + marr[t];
      out[t] = Math.max(out[t] || 0, Math.min(2, need));
    }
  }
  return out;
}

// ── What this seat knows ─────────────────────────────────────

function botKnowledge(state, pos) {
  const trump = state.trump;
  const mode  = state.rules.playRules;
  const others = POSITIONS.filter(p => p !== pos);

  const played   = {};                                   // type -> copies seen played
  const playedBy = { south:{}, west:{}, north:{}, east:{} };
  const voidIn   = { south:{}, west:{}, north:{}, east:{} };   // seat -> suit -> true
  const cap      = { south:{}, west:{}, north:{}, east:{} };   // seat -> suit -> highest rank they can still hold

  const limit = (seat, suit, rank) => {
    const cur = cap[seat][suit];
    if (cur === undefined || rank < cur) cap[seat][suit] = rank;
  };

  const scan = cards => {
    let win = 0;
    for (let i = 0; i < cards.length; i++) {
      const { seat, card } = cards[i];
      const t = botTypeOf(card);
      played[t] = (played[t] || 0) + 1;
      playedBy[seat][t] = (playedBy[seat][t] || 0) + 1;
      if (i === 0) continue;
      const led = cards[0].card.s;
      const winCard = cards[win].card;
      if (card.s !== led) {
        voidIn[seat][led] = true;
        if (led !== trump) {
          if (card.s !== trump) {
            if (mode !== 'follow_suit') voidIn[seat][trump] = true;   // had to trump, couldn't
          } else if (mode === 'must_head' && winCard.s === trump && !beats(card, winCard, trump)) {
            limit(seat, trump, RANK_ORDER[winCard.r]);                // couldn't over-trump
          }
        }
      } else if (mode === 'must_head' && winCard.s === led && !beats(card, winCard, trump)) {
        limit(seat, led, RANK_ORDER[winCard.r]);                      // couldn't head it
      }
      if (beats(card, winCard, trump)) win = i;
    }
  };
  for (const t of (state.trickHistory || [])) scan(t.cards);
  scan(state.currentTrick);

  const mine = {};
  for (const c of state.hands[pos]) mine[botTypeOf(c)] = (mine[botTypeOf(c)] || 0) + 1;

  // copies of each card type still hidden in the other three hands
  const unseen = {};
  for (const s of SUITS) for (const r of RANKS) {
    const t = r + s;
    unseen[t] = Math.max(0, 2 - (mine[t] || 0) - (played[t] || 0));
  }

  // cards we can place: shown in meld, or passed between the bidder and partner
  const known = { south:{}, west:{}, north:{}, east:{} };
  const place = (seat, t, n) => { known[seat][t] = Math.max(known[seat][t] || 0, n); };
  if (trump && state.meldBreak) {
    for (const p of others) {
      const req = botMeldHoldings(state.meldBreak[p], trump);
      for (const [t, n] of Object.entries(req)) {
        const left = n - (playedBy[p][t] || 0);
        if (left > 0) place(p, t, Math.min(left, unseen[t]));
      }
    }
  }
  const bidder = state.highBidder;
  if (bidder && state.phase === 'playing') {
    const partner = partnerOf(bidder);
    const returned = new Set(state.returnedIds || []);
    const placeIds = (seat, ids) => {
      const n = {};
      for (const id of ids) { const t = id.slice(0, -1); n[t] = (n[t] || 0) + 1; }   // 'AS0' -> 'AS'
      for (const [t, k] of Object.entries(n)) {
        const left = k - (playedBy[seat][t] || 0);
        if (left > 0) place(seat, t, Math.min(left, unseen[t]));
      }
    };
    if (pos === partner) placeIds(bidder, (state.passedIds || []).filter(id => !returned.has(id)));
    if (pos === bidder)  placeIds(partner, state.returnedIds || []);
  }

  const partner = partnerOf(pos);
  const opps = others.filter(p => p !== partner);

  /** Could `seat` still hold a card of `suit` with rank strictly above `rank`? */
  const mayHoldAbove = (seat, suit, rank) => {
    if (voidIn[seat][suit]) return false;
    const c = cap[seat][suit];
    for (const r of RANKS) {
      const ro = RANK_ORDER[r];
      if (ro <= rank) continue;
      if (c !== undefined && ro > c) continue;
      if (unseen[r + suit] > 0) return true;
    }
    return false;
  };
  const unseenInSuit = suit => RANKS.reduce((n, r) => n + unseen[r + suit], 0);
  const mayHoldSuit = (seat, suit) => mayHoldAbove(seat, suit, -1);

  /** Can `seat` (still to play) beat `card`, given the suit that was led? */
  const canBeat = (seat, card, ledSuit) => {
    // a trump can only be beaten by a higher trump, and only by someone
    // allowed to play trump: trump was led, or they are out of the led suit
    if (card.s === trump) return mayHoldAbove(seat, trump, RANK_ORDER[card.r]) &&
      (ledSuit === trump || !mayHoldSuit(seat, ledSuit));
    if (mayHoldAbove(seat, card.s, RANK_ORDER[card.r])) return true;
    // …or by trumping, which needs them out of the led suit
    return !!trump && mayHoldSuit(seat, trump) && !mayHoldSuit(seat, ledSuit);
  };

  return { trump, mode, mine, unseen, played, playedBy, voidIn, cap, known, partner, opps,
           mayHoldAbove, mayHoldSuit, unseenInSuit, canBeat };
}

// ── Card play ────────────────────────────────────────────────

const BOT_SMEAR = { K: 3, '10': 2, A: 1, Q: 0, J: 0, '9': 0 };   // what to throw on a sure winner
const BOT_JUNK  = { '9': 0, J: 1, Q: 2, K: 5, '10': 6, A: 8 };   // what we least mind losing

function botChooseLead(state, pos, K) {
  const hand  = state.hands[pos];
  const trump = K.trump;
  const bidTeam = teamOf(pos) === teamOf(state.highBidder);
  const trumps  = hand.filter(c => c.s === trump);
  const side    = hand.filter(c => c.s !== trump);
  const oppsHaveTrump   = K.opps.some(o => K.mayHoldSuit(o, trump));
  const partnerHasTrump = K.mayHoldSuit(K.partner, trump);
  const ruffedBy = c => K.opps.some(o => K.voidIn[o][c.s] && K.mayHoldSuit(o, trump));

  // a card nobody left can beat when led
  const safeBoss = c => !K.opps.some(o => K.canBeat(o, c, c.s));

  // 1. The bid team draws trump while the opponents still hold some
  if (bidTeam && oppsHaveTrump && trumps.length) {
    const bossTrumps = trumps.filter(safeBoss);
    if (bossTrumps.length) return botHighest(bossTrumps, c => RANK_ORDER[c.r]);
    if (pos === state.highBidder && trumps.length >= 4) {
      // long trump without the top: force the high ones out with a low one
      return botLowest(trumps, c => RANK_ORDER[c.r] + TRICK_PTS[c.r] * 3);
    }
  }

  // 2. Cash side-suit winners that cannot be beaten or ruffed —
  //    aces first, from the suit the opponents are least likely to be out of
  const cashable = side.filter(safeBoss);
  if (cashable.length) {
    return botHighest(cashable, c => RANK_ORDER[c.r] * 10 + K.unseenInSuit(c.s));
  }

  // 3. Give partner a ruff: a suit partner is out of while still holding trump
  if (partnerHasTrump && side.length) {
    const ruffs = side.filter(c => K.voidIn[K.partner][c.s] && !ruffedBy(c));
    if (ruffs.length) return botHighest(ruffs, c => BOT_SMEAR[c.r] * 3 - RANK_ORDER[c.r]);
  }

  // 4. Lead up to a winner partner is known to hold
  if (side.length) {
    const toPartner = side.filter(c => {
      const top = RANKS.find(r => (K.known[K.partner][r + c.s] || 0) > 0);
      return top && !K.opps.some(o => K.canBeat(o, { r: top, s: c.s }, c.s));
    });
    if (toPartner.length) return botHighest(toPartner, c => BOT_SMEAR[c.r] * 3 - RANK_ORDER[c.r]);
  }

  // 5. Otherwise get off lead cheaply, away from suits an opponent will ruff
  if (side.length) {
    const lenOf = s => hand.filter(c => c.s === s).length;
    return botLowest(side, c => BOT_JUNK[c.r] * 10 + (ruffedBy(c) ? 4 : 0) +
                                lenOf(c.s) * (bidTeam ? -0.2 : 0.2));
  }
  // only trump left
  const bossT = trumps.filter(safeBoss);
  if (bossT.length) return botHighest(bossT, c => RANK_ORDER[c.r]);
  return botLowest(trumps, c => BOT_JUNK[c.r]);
}

function botChooseFollow(state, pos, K, legal) {
  const trump   = K.trump;
  const trick   = state.currentTrick;
  const led     = state.trickLedSuit;
  const winIdx  = bestInTrick(trick, trump);
  const winCard = trick[winIdx].card;
  const partnerWinning = trick[winIdx].seat === K.partner;

  // opponents still to act after me
  const oppsAfter = [];
  for (let s = leftOf(pos), n = trick.length + 1; n < 4; n++, s = leftOf(s)) {
    if (K.opps.includes(s)) oppsAfter.push(s);
  }
  const holds = c => !oppsAfter.some(o => K.canBeat(o, c, led));
  const partnerHolds = partnerWinning && holds(winCard);

  const winners = legal.filter(c => beats(c, winCard, trump));
  if (winners.length && !(partnerHolds && winners.length < legal.length)) {
    // take it — with a card that survives the players behind us if we have one
    const sure = winners.filter(holds);
    if (sure.length) return botLowest(sure, c => RANK_ORDER[c.r]);
    // nothing is safe: don't spend a high card that may be overtaken
    return botLowest(winners, c => RANK_ORDER[c.r] + TRICK_PTS[c.r] * 2);
  }

  const losers = winners.length ? legal.filter(c => !winners.includes(c)) : legal;
  const lenOf  = s => state.hands[pos].filter(c => c.s === s).length;
  const dump   = () => botLowest(losers, c => BOT_JUNK[c.r] * 10 + (c.s === trump ? 30 : 0) + lenOf(c.s));
  if (partnerHolds) {
    // partner has it: feed counters — kings before tens, and an ace only
    // when it has no future of its own
    const fed = botHighest(losers, c => BOT_SMEAR[c.r] * 10 - (c.s === trump ? 5 : 0));
    const liveAce = fed.r === 'A' && fed.s !== trump && K.unseenInSuit(fed.s) > 2;
    if (BOT_SMEAR[fed.r] > 0 && !liveAce) return fed;
  }
  // otherwise lose as little as possible, keep trump, shorten a short suit
  return dump();
}

function botChoosePlay(state, pos) {
  const legal = legalPlays(state, pos);
  if (legal.length === 1) return legal[0];
  const K = botKnowledge(state, pos);
  return state.currentTrick.length === 0
    ? botChooseLead(state, pos, K)
    : botChooseFollow(state, pos, K, legal);
}

// ── Passing ──────────────────────────────────────────────────

/** How much this card contributes to the hand's meld (0 if removing it loses nothing) */
function botMeldDelta(hand, card, trump) {
  const without = hand.filter(c => c !== card);
  return calcMeld(hand, trump).score - calcMeld(without, trump).score;
}

/** Trick-taking worth of holding this card as (or alongside) the declarer */
function botCardPower(card, trump) {
  if (card.s === trump) return 1.2 + ({ A: 0.6, '10': 0.4, K: 0.2 }[card.r] || 0);
  return { A: 0.25, '10': 0.05 }[card.r] || 0;
}

/** Fast rule-of-thumb pass (used inside simulations) */
function botQuickPass(state, pos) {
  const hand = state.hands[pos], trump = state.trump;
  const scored = hand.map(card => ({
    card,
    v: (card.s === trump ? 20 + RANK_ORDER[card.r] : card.r === 'A' ? 12 : card.r === '10' ? 6 : RANK_ORDER[card.r])
       - botMeldDelta(hand, card, trump) * 2,
  }));
  scored.sort((a, b) => b.v - a.v);
  return scored.slice(0, state.rules.passCount).map(x => x.card);
}

/** Fast rule-of-thumb return (used inside simulations): give back one card
 *  at a time, each time the card the hand that is left will miss least */
function botQuickReturn(state, pos) {
  const trump = state.trump;
  let hand = state.hands[pos].slice();
  const out = [];
  for (let k = 0; k < state.rules.passCount; k++) {
    const meldNow = calcMeld(hand, trump).score;
    const len = {};
    for (const c of hand) len[c.s] = (len[c.s] || 0) + 1;
    let worst = null, least = Infinity;
    for (const card of hand) {
      const keep = (card.s === trump ? 30 + RANK_ORDER[card.r] : 0) +
        ({ A: 15, '10': 6, K: 2 }[card.r] || 0) + RANK_ORDER[card.r] * 0.5 +
        (meldNow - calcMeld(hand.filter(c => c !== card), trump).score) * 3 -
        // emptying a short side suit makes room to ruff
        (card.s !== trump && card.r !== 'A' ? Math.max(0, 3 - len[card.s]) * BOT_TUNING.shortSuit : 0);
      if (keep < least) { least = keep; worst = card; }
    }
    out.push(worst);
    hand = hand.filter(c => c !== worst);
  }
  return out;
}

/** All k-card subsets of `items` */
function botSubsets(items, k) {
  const out = [];
  const rec = (start, pick) => {
    if (pick.length === k) { out.push(pick.slice()); return; }
    for (let i = start; i <= items.length - (k - pick.length); i++) {
      pick.push(items[i]); rec(i + 1, pick); pick.pop();
    }
  };
  rec(0, []);
  return out;
}

/** Random hands another seat might hold, drawn from the cards `pos` can't see.
 *  With `asDeclarer`, prefer hands whose natural trump is the named suit. */
function botSampleSeatHands(state, pos, size, count, asDeclarer) {
  const mineIds = new Set(state.hands[pos].map(c => c.id));
  const pool = makeDeck().filter(c => !mineIds.has(c.id));
  const out = [];
  for (let tries = 0; out.length < count && tries < count * 12; tries++) {
    const hand = shuffle(pool).slice(0, size);
    if (asDeclarer && tries < count * 10 && botEvaluateHand(hand).suit !== state.trump) continue;
    out.push(hand);
  }
  return out;
}

/** Partner of the bidder: choose the pass that adds the most to the bidder's
 *  expected meld and trump strength, net of the meld it costs our own hand. */
function* botPassSteps(state, pos) {
  const n = state.rules.passCount;
  const hand  = state.hands[pos].slice();
  const trump = state.trump;
  const sets  = botSubsets(hand, n);
  const count = Math.max(10, Math.min(BOT_TUNING.passSamples, Math.floor(BOT_TUNING.passEvalBudget / sets.length)));
  const samples = botSampleSeatHands(state, pos, 12, count, true);
  const base = samples.map(h => calcMeld(h, trump).score);
  const myMeld = calcMeld(hand, trump).score;

  let best = null;
  for (let k = 0; k < sets.length; k++) {
    const set = sets[k];
    let gain = 0;
    for (let i = 0; i < samples.length; i++) {
      gain += calcMeld(samples[i].concat(set), trump).score - base[i];
    }
    gain /= Math.max(1, samples.length);
    const cost  = myMeld - calcMeld(hand.filter(c => !set.includes(c)), trump).score;
    const power = set.reduce((v, c) => v + botCardPower(c, trump), 0);
    const score = gain - cost + power;
    if (!best || score > best.score) best = { set, score };
    if (k % 16 === 15) yield;
  }
  return best.set;
}

/** Trick-taking shape of a declarer's hand: strong cards plus room to ruff */
function botHandPower(cards, trump) {
  let power = cards.reduce((v, c) => v + botCardPower(c, trump), 0);
  for (const s of SUITS) {
    if (s === trump) continue;
    const len = cards.filter(c => c.s === s).length;
    if (len === 0) power += 0.8; else if (len === 1) power += 0.25;   // room to ruff
  }
  return power;
}

/** Bidder: keep the dozen that melds and plays best; what goes back should
 *  cost us nothing and, where it can, help partner's meld.
 *  Under no-peek the cards partner passed are still face down, so every
 *  choice is weighed against the passes partner would plausibly have made. */
function* botReturnSteps(state, pos) {
  const n = state.rules.passCount;
  const hand  = state.hands[pos].slice();
  const trump = state.trump;
  const partner = partnerOf(pos);
  const blind = state.rules.passPeek === 'no_peek' && state.pendingPass.length > 0;

  // never consider returning the cards we most want — keeps the search small
  const keepRank = c => (c.s === trump ? 40 + RANK_ORDER[c.r] : c.r === 'A' ? 30 : 0) +
                        botMeldDelta(hand, c, trump) * 4 + RANK_ORDER[c.r] * 0.1;
  const pool = hand.slice().sort((a, b) => keepRank(a) - keepRank(b)).slice(0, Math.min(hand.length, n + 7));
  const sets = botSubsets(pool, n);
  const perSet = blind ? 2 : 1;
  const count = Math.max(10, Math.min(BOT_TUNING.passSamples, Math.floor(BOT_TUNING.passEvalBudget / (sets.length * perSet))));

  // What partner is left holding (card counts are public), and — when we
  // cannot look — what they would have sent us from a hand like that.
  let partnerLeft, incoming = null;
  if (blind) {
    const full = botSampleSeatHands(state, pos, state.hands[partner].length + n, count, false);
    incoming = full.map(h => botQuickPass({ hands: { [partner]: h }, trump, rules: state.rules }, partner));
    partnerLeft = full.map((h, i) => h.filter(c => !incoming[i].includes(c)));
  } else {
    partnerLeft = botSampleSeatHands(state, pos, state.hands[partner].length, count, false);
  }
  const base = partnerLeft.map(h => calcMeld(h, trump).score);

  let best = null;
  for (let k = 0; k < sets.length; k++) {
    const set = sets[k];
    const kept = hand.filter(c => !set.includes(c));
    let partnerGain = 0, mine = 0;
    for (let i = 0; i < partnerLeft.length; i++) {
      partnerGain += calcMeld(partnerLeft[i].concat(set), trump).score - base[i];
      if (blind) {
        const final = kept.concat(incoming[i]);
        mine += calcMeld(final, trump).score + botHandPower(final, trump);
      }
    }
    const m = Math.max(1, partnerLeft.length);
    const own = blind ? mine / m : calcMeld(kept, trump).score + botHandPower(kept, trump);
    const score = own + partnerGain / m;
    if (!best || score > best.score) best = { set, score };
    if (k % 16 === 15) yield;
  }
  return best.set;
}

// ── Hand valuation by simulation ─────────────────────────────

/** Quick static guess at the best trump suit (also orders the simulations) */
function botEvaluateHand(hand) {
  const ranked = SUITS.map(s => {
    const inSuit = hand.filter(c => c.s === s);
    const highs  = inSuit.reduce((n, c) => n + ({ A: 3, '10': 2, K: 1 }[c.r] || 0), 0);
    return { suit: s, value: calcMeld(hand, s).score + inSuit.length * 2 + highs };
  });
  ranked.sort((a, b) => b.value - a.value);
  return { suit: ranked[0].suit, value: ranked[0].value, ranked };
}

/** Play one hand out with `pos` as declarer in `suit`; returns the points
 *  the declaring side would count (meld + tricks, 0 if they may not score). */
function botRolloutOnce(rules, dealer, pos, suit, hands) {
  const st = newRound(null, rules);
  st.dealer = dealer;
  st.hands  = hands;
  st.bids   = { south: 0, west: 0, north: 0, east: 0 };
  st.bids[pos] = st.highBid = rules.minBid;
  st.highBidder = pos;
  st.phase = 'naming_trump';
  processTrump(st, pos, suit);
  // simulated hands use the quick rules of thumb for the pass, never the search
  for (let guard = 0; guard < 80 && st.phase !== 'round_over'; guard++) {
    if (st.phase === 'meld') { startPlaying(st); continue; }
    let res;
    if (st.phase === 'passing') {
      const p = partnerOf(pos);
      res = processPass(st, p, botQuickPass(st, p));
    } else if (st.phase === 'returning') {
      res = processReturn(st, pos, botQuickReturn(st, pos));
    } else {
      const p = nextToPlay(st);
      res = processPlayCard(st, p, botChoosePlay(st, p));
    }
    if (!res.ok) return null;
  }
  return st.lastRoundResult ? st.lastRoundResult.bidTotal : null;
}

/** Distribution of declarer-side totals for each promising trump suit */
function* botValueSteps(state, pos, samples) {
  const rules  = state.rules, dealer = state.dealer;
  const mine   = state.hands[pos].map(c => ({ ...c }));
  const mineIds = new Set(mine.map(c => c.id));
  const pool   = makeDeck().filter(c => !mineIds.has(c.id));
  const suits  = botEvaluateHand(mine).ranked.slice(0, BOT_TUNING.maxSuitsTried).map(x => x.suit);
  const bySuit = {};
  for (const s of suits) bySuit[s] = [];

  for (let n = 0; n < samples; n++) {
    // deal the cards this seat cannot see at random to the other three hands
    const rest = shuffle(pool);
    for (const suit of suits) {
      const hands = {};
      let i = 0;
      for (const p of POSITIONS) {
        if (p === pos) hands[p] = mine.map(c => ({ ...c }));
        else { hands[p] = rest.slice(i, i + 12).map(c => ({ ...c })); i += 12; }
      }
      const total = botRolloutOnce(rules, dealer, pos, suit, hands);
      if (total !== null) bySuit[suit].push(total);
      yield;
    }
  }

  let best = null;
  for (const suit of suits) {
    const totals = bySuit[suit];
    if (!totals.length) continue;
    const mean = totals.reduce((a, b) => a + b, 0) / totals.length;
    if (!best || mean > best.mean) best = { suit, totals, mean };
  }
  return best || { suit: suits[0], totals: [0], mean: 0 };
}

// ── Decision cache: each heavy decision is computed once ─────

const botCache = new Map();

/** The expensive computation (if any) this seat needs before it can act */
function botHeavyJob(state, pos) {
  const id = tag => `${tag}|${state.roundNum}|${pos}|${state.trump || ''}|` +
    state.hands[pos].map(c => c.id).sort().join('') + '|' + JSON.stringify(state.rules);
  switch (state.phase) {
    case 'bidding':
      if (state.currentBidder !== pos || botIsStuck(state, pos)) return null;
      return { key: id('bid'), make: () => botValueSteps(state, pos, BOT_TUNING.bidSamples) };
    case 'naming_trump':
      if (state.highBidder !== pos) return null;
      return { key: id('trump'), make: () => botValueSteps(state, pos, BOT_TUNING.trumpSamples) };
    case 'passing':
      if (partnerOf(state.highBidder) !== pos) return null;
      return { key: id('pass'), make: () => botPassSteps(state, pos) };
    case 'returning':
      if (state.highBidder !== pos) return null;
      return { key: id('return'), make: () => botReturnSteps(state, pos) };
  }
  return null;
}

function botRemember(key, value) {
  if (botCache.size > 48) botCache.clear();
  botCache.set(key, value);
  return value;
}

/** Run this seat's heavy decision to completion (tests, simulations) */
function botThink(state, pos) {
  const job = botHeavyJob(state, pos);
  if (!job) return null;
  if (botCache.has(job.key)) return botCache.get(job.key);
  const gen = job.make();
  let step;
  do { step = gen.next(); } while (!step.done);
  return botRemember(job.key, step.value);
}

/** Browser: do the same thinking in short slices so animation never stalls.
 *  Resolves once botDecide(state, pos) will answer instantly. */
async function botPrepare(state, pos) {
  const job = botHeavyJob(state, pos);
  if (!job || botCache.has(job.key)) return;
  const gen = job.make();
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  let step, t0 = now();
  while (!(step = gen.next()).done) {
    if (now() - t0 > 8) { await botYield(); t0 = now(); }
  }
  botRemember(job.key, step.value);
}

/** Give the event loop a turn (a MessageChannel is not throttled in
 *  background tabs the way timers are) */
function botYield() {
  return new Promise(resolve => {
    if (typeof MessageChannel !== 'undefined') {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => { ch.port1.close(); resolve(); };
      ch.port2.postMessage(0);
    } else setTimeout(resolve, 0);
  });
}

// ── Bidding / trump / pass decisions ─────────────────────────

/** Returns the bid amount (0 = pass) */
function botChooseBid(state, pos) {
  const minBid = state.rules.minBid;
  if (botIsStuck(state, pos)) return minBid;       // stuck dealer must open
  const minAllowed = Math.max(minBid, state.highBid + 1);
  if (minAllowed > MAX_BID) return 0;              // engine's hard bid ceiling

  const val = botThink(state, pos);
  const chance = val.totals.filter(t => t >= minAllowed).length / val.totals.length;
  const need = state.highBidder === partnerOf(pos) ? BOT_TUNING.raisePartner
                                                    : BOT_TUNING.bidConfidence;
  return chance >= need ? minAllowed : 0;
}

function botChooseTrump(state, pos) {
  return botThink(state, pos).suit;
}

function botChoosePassCards(state, pos)   { return botThink(state, pos); }
function botChooseReturnCards(state, pos) { return botThink(state, pos); }

// ── Dispatch: what would the bot in seat `pos` do right now? ─

/** Last-resort action that is legal by construction — used by the host
 *  if a bot's chosen action is ever rejected, so the game cannot freeze. */
function botFallback(state, pos) {
  switch (state.phase) {
    case 'bidding':
      return { action:'bid', amount: botIsStuck(state, pos) ? state.rules.minBid : 0 };
    case 'naming_trump':
      return { action:'name_trump', suit: (state.hands[pos][0] || { s: SUITS[0] }).s };
    case 'passing':
      return { action:'pass_cards', cards: state.hands[pos].slice(0, state.rules.passCount) };
    case 'returning':
      return { action:'return_cards', cards: state.hands[pos].slice(0, state.rules.passCount) };
    case 'playing': {
      const legal = legalPlays(state, pos);
      return legal.length ? { action:'play_card', card: legal[0] } : null;
    }
  }
  return null;
}

function botDecide(state, pos) {
  switch (state.phase) {
    case 'bidding':
      if (state.currentBidder !== pos) return null;
      return { action:'bid', amount: botChooseBid(state, pos) };
    case 'naming_trump':
      if (state.highBidder !== pos) return null;
      return { action:'name_trump', suit: botChooseTrump(state, pos) };
    case 'passing':
      if (partnerOf(state.highBidder) !== pos) return null;
      return { action:'pass_cards', cards: botChoosePassCards(state, pos) };
    case 'returning':
      if (state.highBidder !== pos) return null;
      return { action:'return_cards', cards: botChooseReturnCards(state, pos) };
    case 'playing':
      if (nextToPlay(state) !== pos) return null;
      return { action:'play_card', card: botChoosePlay(state, pos) };
  }
  return null;
}
