// ══════════════════════════════════════════
//  meld.js — single-deck meld scoring
// ══════════════════════════════════════════
// A 48-card pinochle deck has TWO copies of every card,
// so a hand can hold doubles of any combination.
//
// Values (25-points-in-play scale, game to 150):
//   Run (A 10 K Q J of trump) ... 15    Double run ........ 150
//   Royal marriage (K+Q trump) ..  4    (extra K+Q beyond a run counts)
//   Marriage (K+Q off suit) .....  2    (each)
//   Pinochle (J♦ + Q♠) ..........  4    Double pinochle ...  30
//   Dix (9 of trump) ............  1    (each)
//   Aces around ................. 10    Double aces ....... 100
//   Kings around ................  8    Double kings ......  80
//   Queens around ...............  6    Double queens .....  60
//   Jacks around ................  4    Double jacks ......  40

const MELD_VALUES = {
  run: 15,        doubleRun: 150,
  royalMarriage: 4,
  marriage: 2,
  pinochle: 4,    doublePinochle: 30,
  dix: 1,
  acesAround: 10,   doubleAces: 100,
  kingsAround: 8,   doubleKings: 80,
  queensAround: 6,  doubleQueens: 60,
  jacksAround: 4,   doubleJacks: 40,
};

function calcMeld(hand, trump) {
  const count = (r, s) => hand.reduce((n, c) => n + (c.r === r && c.s === s ? 1 : 0), 0);
  let score = 0;
  const breakdown = [];
  // The cards a player lays on the table to show this meld. One card may
  // serve melds of different kinds (the K♠ of a marriage also counts toward
  // kings around) but never two of the same kind, so the cards laid down are,
  // card by card, the most that any one kind needs.
  const laid = {};          // kind → { 'KS': copies }
  const add = (label, pts, kind, cards, copies = 1) => {
    score += pts; breakdown.push([label, pts]);
    const k = laid[kind] || (laid[kind] = {});
    for (const c of cards) k[c] = (k[c] || 0) + copies;
  };

  // ── Run in trump (A 10 K Q J) ─────────────
  // runCount = how many complete runs the hand holds (0, 1 or 2)
  const runCount = trump
    ? Math.min(...['A','10','K','Q','J'].map(r => count(r, trump)))
    : 0;
  const runCards = ['A','10','K','Q','J'].map(r => r + trump);
  if (runCount === 2)      add('Double Run', MELD_VALUES.doubleRun, 'run', runCards, 2);
  else if (runCount === 1) add('Run in Trump', MELD_VALUES.run, 'run', runCards);

  // ── Marriages ─────────────────────────────
  for (const s of SUITS) {
    let pairs = Math.min(count('K', s), count('Q', s));
    if (s === trump) {
      // K+Q pairs consumed by run(s) don't count again as royal marriages
      pairs -= runCount;
      for (let i = 0; i < pairs; i++) add('Royal Marriage', MELD_VALUES.royalMarriage, 'run', ['K' + s, 'Q' + s]);
    } else {
      for (let i = 0; i < pairs; i++) add(`Marriage ${SUIT_SYM[s]}`, MELD_VALUES.marriage, 'run', ['K' + s, 'Q' + s]);
    }
  }

  // ── Pinochle (J♦ + Q♠) ────────────────────
  const pin = Math.min(count('J','D'), count('Q','S'));
  if (pin === 2)      add('Double Pinochle', MELD_VALUES.doublePinochle, 'pinochle', ['JD', 'QS'], 2);
  else if (pin === 1) add('Pinochle', MELD_VALUES.pinochle, 'pinochle', ['JD', 'QS']);

  // ── Arounds (one of each suit) ────────────
  const around = (rank, single, double, label) => {
    const n = Math.min(...SUITS.map(s => count(rank, s)));
    const cards = SUITS.map(s => rank + s);
    if (n === 2)      add(`Double ${label}`, double, 'around', cards, 2);
    else if (n === 1) add(`${label} Around`, single, 'around', cards);
  };
  around('A', MELD_VALUES.acesAround,   MELD_VALUES.doubleAces,   'Aces');
  around('K', MELD_VALUES.kingsAround,  MELD_VALUES.doubleKings,  'Kings');
  around('Q', MELD_VALUES.queensAround, MELD_VALUES.doubleQueens, 'Queens');
  around('J', MELD_VALUES.jacksAround,  MELD_VALUES.doubleJacks,  'Jacks');

  // ── Dix (9 of trump, each) ────────────────
  const dix = trump ? count('9', trump) : 0;
  for (let i = 0; i < dix; i++) add('Dix (9 of Trump)', MELD_VALUES.dix, 'dix', ['9' + trump]);

  // 'KS' → copies, then the cards themselves in hand order
  const need = {};
  for (const kind of Object.values(laid)) {
    for (const c in kind) need[c] = Math.max(need[c] || 0, kind[c]);
  }
  const cards = [];
  for (const c in need) {
    for (let i = 0; i < need[c]; i++) cards.push({ r: c.slice(0, -1), s: c.slice(-1) });
  }
  if (typeof sortHand === 'function') sortHand(cards, trump);

  return { score, breakdown, cards };
}
