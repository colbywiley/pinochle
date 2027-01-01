// ══════════════════════════════════════════
//  ui.js — renders V, the redacted view received from the host.
//  V is never the authoritative state (that's G, host-only).
//
//  Anything that originates from another machine (names, log lines,
//  meld labels, cards) is written with textContent or built as DOM
//  nodes — never interpolated into HTML.
// ══════════════════════════════════════════

// ── Position helpers ──────────────────────────────────────────
// Rotate so myPos always displays at south
const DISPLAY_ORDER = ['south', 'west', 'north', 'east'];
function absToDisplay(absPos) {
  if (!myPos) return absPos;
  return DISPLAY_ORDER[(POSITIONS.indexOf(absPos) - POSITIONS.indexOf(myPos) + 4) % 4];
}
function displayToAbs(dispPos) {
  if (!myPos) return dispPos;
  return POSITIONS[(POSITIONS.indexOf(myPos) + DISPLAY_ORDER.indexOf(dispPos)) % 4];
}

// ── State tracking ────────────────────────────────────────────
let V = null;                 // current view
let viewQueue = [];           // views waiting to be shown
let applying  = false;
let lastLogSeq = 0;
let logHistory = [];          // every log line this screen has seen
let meldBoardKey = '';        // the deal whose meld is laid out on the table
let meldTimers = [];          // the sounds of a meld being laid down
let applyInstant = false;     // the view being shown arrived without animation
let raisedFor = '';           // the cards I was last handed…
let raiseUntil = 0;           // …and until when they stand proud of my hand
let raiseTimer = null;
let selectedKeys = [];        // selected card keys (pass / return phases)
let bidDialogKey = '';        // what the bid dialog was last built for
let turnKey = '';             // the turn we last chimed for
let lastFocus = null;         // element to refocus when a dialog closes
let resultSoundFor = '';      // hand whose result cue has already played

function $(id) { return document.getElementById(id); }

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
}

function handArr(state, pos) {
  const h = state?.hands?.[pos];
  return Array.isArray(h) ? h.filter(isCardShape) : [];
}
function handCount(state, pos) {
  const h = state?.hands?.[pos];
  if (Array.isArray(h)) return h.length;
  const n = Number(h?.count);
  return Number.isFinite(n) ? clampNum(Math.floor(n), 0, 20) : 0;
}

/** A player's name as others see it */
function seatName(pos) {
  const info = V?.players?.[pos] || playerMap[pos];
  return (info && typeof info.name === 'string' && info.name) || pos;
}
/** …or "You" for the viewer */
function who(pos) { return pos === myPos ? 'You' : seatName(pos); }
function teamNames(team) {
  return POSITIONS.filter(p => teamOf(p) === team).map(who).join(' & ');
}
function myTeam()    { return teamOf(myPos || 'south'); }
function otherTeam() { return myTeam() === 'ns' ? 'ew' : 'ns'; }
function num(x) { const n = Number(x); return Number.isFinite(n) ? n : 0; }
/** A score for display: a true minus sign, never a hyphen */
function pts(x) { const n = num(x); return n < 0 ? '−' + (-n) : String(n); }

/** A small card chip (review, last trick, meld notes) */
function miniCard(card) {
  if (!isCardShape(card)) return el('span', 'review-card', '?');
  return el('span', 'review-card suit-' + card.s, card.r + SUIT_SYM[card.s]);
}
/** 'AS0' → { r:'A', s:'S' } (null if it isn't a card id) */
function cardFromId(id) {
  if (typeof id !== 'string' || id.length < 3) return null;
  const c = { r: id.slice(0, -2), s: id.slice(-2, -1), id };
  return isCardShape(c) ? c : null;
}

// ── Top-level state application ───────────────────────────────

/** Views are shown one at a time, in order. If this screen has fallen
 *  behind (tab was hidden, slow device) it jumps to the newest view
 *  instead of replaying every animation. */
function applyGameState(view, resync) {
  if (!view || typeof view !== 'object' || !view.hands || !view.scores) return;
  // after a reconnect the table may differ arbitrarily from what is on
  // screen (even be a step behind it): redraw it rather than animate a change
  if (resync) { viewQueue = []; view = Object.assign({}, view, { _resync: true }); }
  viewQueue.push(view);
  if (!applying) drainViews();
}

async function drainViews() {
  applying = true;
  while (viewQueue.length) {
    let instant = false;
    if (viewQueue.length > 3) { viewQueue = viewQueue.slice(-1); instant = true; }
    const view = viewQueue.shift();
    try { await doApplyState(view, instant || document.hidden || !!view._resync); }
    catch (e) { console.error('applyGameState failed', e); }
  }
  applying = false;
}

async function doApplyState(view, instant) {
  const prev = V;
  V = view;
  if (!animLayer) initAnimLayer();

  const newGame = !prev || prev.gameId !== V.gameId;
  const newDeal = newGame || prev.dealNum !== V.dealNum;
  if (newGame) resetGameUi();
  applyInstant = !!instant;

  renderTopBar();
  renderSeats();
  renderTracker();
  renderLog(!prev);
  // the bar may be taller or shorter for what it now says: measure before placing anything
  const layoutWas = LAYOUT.version;
  computeLayout();

  if (newDeal) {
    selectedKeys = [];
    closeTablePanels();
    checkModals();                      // clear the last hand's dialogs first
    const untouched = V.phase === 'bidding' && POSITIONS.every(p => V.bids?.[p] == null);
    if (untouched && !instant) await doNewDeal();
    else layoutEverything();
  } else if (instant) {
    layoutEverything();
  } else {
    await animateChange(prev);
    refreshAllHands();
    if (LAYOUT.version !== layoutWas) relayoutTable();
  }

  checkModals();
  renderActionArea();                   // only now may anything ask for input
  notifyTurn();
}

function resetGameUi() {
  meldBoardKey = '';
  raisedFor = ''; raiseUntil = 0;
  bidDialogKey = '';
  turnKey = '';
  selectedKeys = [];
  for (const id of ['round-modal', 'review-modal', 'gameover-modal', 'scores-modal', 'info-modal', 'menu-modal']) {
    $(id)?.classList.remove('visible');
  }
  closeTablePanels();
  if (animLayer) clearAllCards();
}

/** Animate the difference between the previous view and this one */
async function animateChange(prev) {
  const cur  = V.currentTrick || [];
  const old  = prev.currentTrick || [];
  const curKeys = cur.map(t => cardKey(t.card));
  const oldKeys = old.map(t => cardKey(t.card));
  const continues = oldKeys.every((k, i) => curKeys[i] === k);

  // the old trick is gone: gather it to its winner
  let from = old.length;
  if (!continues) {
    if (old.length === 4) {
      const last = V.trickHistory?.[V.trickHistory.length - (cur.length === 4 ? 2 : 1)];
      const winner = last?.winner || V.trickLeader;
      const winIdx = bestInTrick(old, prev.trump);
      await animTrickSweep(absToDisplay(winner), oldKeys, oldKeys[winIdx]);
      playSound('trick');
    } else {
      for (const k of oldKeys) { CARD_REGISTRY[k]?.el.remove(); delete CARD_REGISTRY[k]; }
    }
    from = 0;
  }
  // cards played since
  for (let i = from; i < cur.length; i++) {
    if (!isCardShape(cur[i].card)) continue;
    playSound('card');
    await animPlayCard(cur[i].card, absToDisplay(cur[i].seat));
  }
  markTrickWinner(cur.length ? curKeys[bestInTrick(cur, V.trump)] : null);

  // a pass I can only watch: cards fly between the two partners
  const n = num(V.rules?.passCount) || 3;
  if (prev.phase === 'passing' && V.phase === 'returning' && myPos !== partnerOf(V.highBidder)) {
    await animFlyBacks(absToDisplay(partnerOf(V.highBidder)), absToDisplay(V.highBidder), n);
  }
  if (prev.phase === 'returning' && V.phase === 'meld' && myPos !== V.highBidder) {
    await animFlyBacks(absToDisplay(V.highBidder), absToDisplay(partnerOf(V.highBidder)), n);
  }
  if (!prev.trump && V.trump && SUITS.includes(V.trump)) animTrumpBurst(V.trump);

  // bids made by others
  if (V.phase === 'bidding' && prev.phase === 'bidding' &&
      JSON.stringify(prev.bids) !== JSON.stringify(V.bids)) playSound('bid');
}

// ── NEW DEAL SEQUENCE ─────────────────────────────────────────

async function doNewDeal() {
  $('action-panel').classList.remove('visible');
  $('hint-pill').classList.remove('visible');
  clearAllCards();
  await animWait(150);
  await animShuffle();
  const mine = [...handArr(V, myPos)];
  sortHand(mine, V.trump);
  await animDeal(mine);
  refreshAllHands();
  await animWait(320);
}

/** Put every card where the current view says it is, with no animation */
function layoutEverything() {
  for (const t of (V.currentTrick || [])) {
    if (isCardShape(t.card)) animPlayCard(t.card, absToDisplay(t.seat), true);
  }
  refreshAllHands(true);
  const cur = V.currentTrick || [];
  markTrickWinner(cur.length ? cardKey(cur[bestInTrick(cur, V.trump)].card) : null);
}

/** Called by anim.js after the window was resized or rotated */
function relayoutTable() {
  if (!V) return;
  refreshAllHands(true);
  placeTrickCards((V.currentTrick || []).filter(t => isCardShape(t.card)), absToDisplay);
}

// ── HAND REFRESH ─────────────────────────────────────────────

function refreshAllHands(instant) {
  if (!V) return;
  noteNewCards();
  rebuildMyHandFan(instant);
  for (const disp of ['west', 'north', 'east']) {
    rebuildOppStubs(disp, handCount(V, displayToAbs(disp)), instant);
  }
  // Remove any card elements that are no longer mine or on the table
  const valid = new Set(handArr(V, myPos).map(cardKey));
  for (const t of (V.currentTrick || [])) if (isCardShape(t.card)) valid.add(cardKey(t.card));
  cleanupRegistry(valid);
}

/** Cards I was handed in the exchange, while it still helps to see them */
function receivedCardKeys() {
  if (!V.highBidder) return [];
  const ids = myPos === V.highBidder ? V.passedIds
            : myPos === partnerOf(V.highBidder) ? V.returnedIds : null;
  if (!Array.isArray(ids)) return [];
  const fresh = (V.phase === 'returning' && myPos === V.highBidder) || V.phase === 'meld' ||
                (V.phase === 'playing' && handArr(V, myPos).length === 12);
  return fresh ? ids.filter(id => typeof id === 'string') : [];
}

/** Cards that have just come my way stand proud of the hand for a few
 *  seconds, so nobody has to hunt for what their partner sent. */
const RAISE_MS = 4500;
function noteNewCards() {
  const ids = receivedCardKeys();
  const key = ids.length ? `${V.gameId}:${V.dealNum}:${ids.join(',')}` : '';
  if (key === raisedFor) return;
  raisedFor = key;
  clearTimeout(raiseTimer);
  raiseUntil = key ? Date.now() + RAISE_MS : 0;
  if (key) raiseTimer = setTimeout(settleNewCards, RAISE_MS);
}
function settleNewCards() {
  clearTimeout(raiseTimer);
  if (!raiseUntil) return;
  raiseUntil = 0;
  if (V) rebuildMyHandFan();
}
function raisedCardKeys() {
  return raiseUntil && Date.now() < raiseUntil && V.phase !== 'playing' ? receivedCardKeys() : [];
}

function rebuildMyHandFan(instant) {
  const hand = [...handArr(V, myPos)];
  sortHand(hand, V.trump);

  const isPassPhase   = V.phase === 'passing'   && partnerOf(V.highBidder) === myPos;
  const isReturnPhase = V.phase === 'returning' && V.highBidder === myPos;
  const myTurn        = isMyTurn();
  const selecting     = isPassPhase || isReturnPhase;

  let legalKeys = [];
  if (myTurn) legalKeys = legalPlays(V, myPos).map(cardKey);
  else if (selecting) legalKeys = hand.map(cardKey);

  rebuildHandFan('south', hand, {
    selKeys: selecting ? selectedKeys : [],
    legalKeys,
    receivedKeys: receivedCardKeys(),
    raisedKeys: raisedCardKeys(),
    clickable: selecting || myTurn,
    mode: selecting ? 'select' : myTurn ? 'play' : 'idle',
    instant,
    onCardClick: card => {
      if (selecting) { toggleSelect(card); return; }
      if (isMyTurn() && legalPlays(V, myPos).some(c => cardKey(c) === cardKey(card))) {
        sendMove({ action: 'play_card', card });
      }
    }
  });
}

/** Send a move that can only be made once per turn. A guest's second click
 *  lands before the host's answer does; it must not come back as an error. */
let movedOn = null;
function sendMove(msg) {
  if (!isHost) {
    if (movedOn === V) return;
    movedOn = V;
  }
  sendToHost(msg);
}

function isMyTurn() {
  if (!V || V.phase !== 'playing' || amBenched()) return false;
  if ((V.currentTrick?.length ?? 0) >= 4) return false; // trick on display
  return nextToPlay(V) === myPos;
}

/** The host handed my seat to the computer while I was away */
function amBenched() { return !!(V?.players?.[myPos]?.away); }

// ── TOP BAR ──────────────────────────────────────────────────

const PHASE_LABELS = {
  bidding:'Bidding', naming_trump:'Naming trump', passing:'Passing',
  returning:'Passing back', meld:'Meld', playing:'Play', round_over:'Hand over'
};

function renderTopBar() {
  const us = myTeam(), them = otherTeam();
  const goal = num(V.rules?.goal) || GOAL;
  $('score-us').textContent   = pts(V.scores[us]);
  $('score-them').textContent = pts(V.scores[them]);
  $('score-us-wrap').className   = 'score-team' + (V.scores[us] >= goal ? ' winning' : V.scores[us] < 0 ? ' at-risk' : '');
  $('score-them-wrap').className = 'score-team' + (V.scores[them] >= goal ? ' winning' : V.scores[them] < 0 ? ' at-risk' : '');
  $('score-us-wrap').title   = teamNames(us);
  $('score-them-wrap').title = teamNames(them);
  $('score-goal').textContent = `to ${goal}`;

  const td = $('trump-display');
  if (SUITS.includes(V.trump)) {
    td.textContent = SUIT_SYM[V.trump];
    td.appendChild(el('span', 'trump-word', ' trump'));
    td.setAttribute('aria-label', `${SUIT_NAME[V.trump]} is trump`);
    td.className = 'suit-' + V.trump;
    td.style.display = '';
  } else td.style.display = 'none';

  $('last-trick-btn').disabled = !lastCompletedTrick();
}

/** Bidder, contract and how the hand is going */
function renderTracker() {
  // built aside and swapped in only when it reads differently, so a screen
  // reader is not handed the same status again with every card played
  const live = $('tracker');
  const t = el('div');
  fillTracker(t);
  if (t.innerHTML !== live.innerHTML) live.replaceChildren(...t.childNodes);
}
function fillTracker(t) {
  const add = (text, cls) => t.appendChild(el('span', cls || 'tk', text));
  const bidder = V.highBidder;

  if (V.phase === 'bidding') {
    add(V.highBid > 0 && bidder ? `Bidding — ${who(bidder)} ${bidder === myPos ? 'have' : 'has'} ${V.highBid}`
                                : `Bidding — opens at ${num(V.rules?.minBid) || MIN_BID}`, 'tk tk-main');
    return;
  }
  if (!bidder) { add(PHASE_LABELS[V.phase] || ''); return; }

  add(`${who(bidder)} bid ${num(V.highBid)}`, 'tk tk-main');
  if (V.phase === 'naming_trump' || V.phase === 'passing' || V.phase === 'returning') {
    add(PHASE_LABELS[V.phase], 'tk tk-dim');
    return;
  }
  const bidTeam  = teamOf(bidder);
  const teamMeld = POSITIONS.filter(p => teamOf(p) === bidTeam).reduce((s, p) => s + num(V.meld?.[p]), 0);
  if (V.phase === 'meld' || V.phase === 'playing') {
    const taken  = num(V.trickPts?.[bidTeam]);
    const total  = (24 + (num(V.rules?.lastTrickBonus) || 1));
    const left   = total - num(V.trickPts?.ns) - num(V.trickPts?.ew);
    const need   = num(V.highBid) - teamMeld - taken;
    const tricks = num(V.tricksWon?.[bidTeam]);
    let text, cls = 'tk';
    if (need <= 0) {
      if (tricks > 0 || V.rules?.needTrickToScore === false) { text = 'bid covered ✓'; cls = 'tk tk-good'; }
      else text = 'needs one trick';
    } else if (need > left) { text = `${need} short — can't make it`; cls = 'tk tk-bad'; }
    else text = `needs ${need} more`;
    add(text, cls);
    if (V.phase === 'playing') {
      const pts = add('', 'tk tk-dim');
      pts.appendChild(el('span', 'tk-label', 'Points taken: '));
      pts.appendChild(document.createTextNode(`us ${num(V.trickPts?.[myTeam()])} · them ${num(V.trickPts?.[otherTeam()])}`));
      pts.title = 'Points taken in tricks so far';
    }
  } else if (V.phase === 'round_over') {
    add(V.lastRoundResult?.bidMet ? 'made it' : 'set', V.lastRoundResult?.bidMet ? 'tk tk-good' : 'tk tk-bad');
  }
}

// ── SEATS ────────────────────────────────────────────────────

function renderSeats() {
  const activeSeat = (V.currentTrick?.length ?? 0) >= 4 ? null : currentActor(V);
  const showMeld = V.phase === 'meld' || V.phase === 'playing';

  for (const pos of POSITIONS) {
    const disp = absToDisplay(pos);
    const info = V.players?.[pos] || playerMap[pos];
    const seat = $('seat-' + disp);
    if (!seat) continue;
    $('name-' + disp).textContent = pos === myPos ? 'You' : (info?.bot && !info?.away ? '🤖 ' : '') + seatName(pos);
    seat.classList.toggle('active-turn', pos === activeSeat);
    seat.classList.toggle('partner', pos === partnerOf(myPos || 'south'));
    seat.classList.toggle('away', !!info?.away);

    const chips = $('chips-' + disp);
    chips.textContent = '';
    const chip = (text, cls, label) => {
      const c = el('span', 'chip ' + cls, text);
      if (label) c.setAttribute('aria-label', label);
      chips.appendChild(c);
    };
    if (info?.away) chip('away', 'chip-away', 'away — the computer is playing this seat');
    if (pos === V.dealer) chip('D', 'chip-dealer', 'dealer');
    const b = V.bids?.[pos];
    if (V.phase === 'bidding' && b != null) {
      chip(b === 0 ? 'Pass' : String(num(b)), b === 0 ? 'chip-pass' : 'chip-bid', b === 0 ? 'passed' : `bid ${num(b)}`);
    } else if (V.phase !== 'bidding' && pos === V.highBidder) {
      chip(`Bid ${num(V.highBid)}`, 'chip-bid');
    }
    if (showMeld) chip(`Meld ${num(V.meld?.[pos])}`, 'chip-meld');
    if (V.phase === 'meld' && (info?.bot || V.meldReady?.[pos])) chip('✓', 'chip-ready', 'ready');
  }
}

// ── ACTION AREA: bid dialog, trump picker, pass panels, hint ──

function renderActionArea() {
  renderActionPanel();
  renderPassPanels();
  renderMeldBoard();
  renderHint();
}

function closeTablePanels() {
  for (const id of ['pass-panel', 'return-panel', 'last-trick-panel']) $(id).style.display = 'none';
  const ap = $('action-panel');
  ap.classList.remove('visible'); ap.textContent = ''; bidDialogKey = '';
  eyeSuit(null);
  hideMeldBoard();
  $('hint-pill').classList.remove('visible');
}

function renderActionPanel() {
  const panel = $('action-panel');
  const myBid   = V.phase === 'bidding' && V.currentBidder === myPos && V.bids?.[myPos] !== 0 && !amBenched();
  const myTrump = V.phase === 'naming_trump' && V.highBidder === myPos && !amBenched();

  if (!myBid && !myTrump) {
    panel.classList.remove('visible');
    panel.textContent = '';
    bidDialogKey = '';
    eyeSuit(null);
    return;
  }
  const key = `${V.gameId}|${V.dealNum}|${V.phase}|${V.highBid}|${JSON.stringify(V.bids)}`;
  if (key === bidDialogKey && panel.classList.contains('visible')) return;   // keep what the player typed
  bidDialogKey = key;
  panel.textContent = '';
  panel.classList.add('visible');
  if (myBid) buildBidDialog(panel); else buildTrumpPicker(panel);
}

/** My own meld under each possible trump — the sum every bidder does in their head */
function meldBySuit() {
  const hand = handArr(V, myPos);
  return SORT_SUITS.map(s => ({ suit: s, meld: calcMeld(hand, s).score, count: hand.filter(c => c.s === s).length }));
}

function buildBidDialog(panel) {
  const ruleMin = num(V.rules?.minBid) || MIN_BID;
  const minBid  = Math.max(ruleMin, num(V.highBid) + 1);
  const allOthersPassed = POSITIONS.filter(p => p !== V.dealer).every(p => V.bids[p] === 0);
  const isStuck = V.rules?.stickDealer !== false && V.dealer === myPos && allOthersPassed && V.highBid === 0;

  panel.appendChild(el('div', 'ap-status', isStuck
    ? `Everyone passed — as dealer you must take it at ${ruleMin}`
    : V.highBid > 0 ? `High bid: ${num(V.highBid)} by ${V.highBidder === myPos ? 'you' : seatName(V.highBidder)}`
                    : `No bids yet — the minimum is ${ruleMin}`));

  const row = el('div', 'ap-row');
  const mkBtn = (text, cls, label) => { const b = el('button', cls, text); b.type = 'button'; if (label) b.setAttribute('aria-label', label); return b; };
  const minus = mkBtn('−', 'btn btn-outline step-btn', 'Lower bid by one');
  const plus  = mkBtn('+', 'btn btn-outline step-btn', 'Raise bid by one');
  const plus5 = mkBtn('+5', 'btn btn-outline step-btn', 'Raise bid by five');
  const inp = el('input');
  inp.type = 'number'; inp.id = 'bid-input'; inp.inputMode = 'numeric';
  inp.min = minBid; inp.max = MAX_BID; inp.value = minBid;
  inp.setAttribute('aria-label', 'Your bid');
  const bidBtn  = mkBtn(`Bid ${minBid}`, 'btn'); bidBtn.id = 'bid-btn';
  const err = el('div', 'ap-error'); err.setAttribute('role', 'alert');

  let confirming = 0;
  const amount = () => { const x = parseInt(inp.value, 10); return Number.isFinite(x) ? x : NaN; };
  const sync = () => {
    confirming = 0; err.textContent = '';
    const a = amount();
    bidBtn.textContent = Number.isFinite(a) ? `Bid ${a}` : 'Bid';
    minus.disabled = !(a > minBid);
  };
  const step = d => { const a = amount(); inp.value = clampNum((Number.isFinite(a) ? a : minBid) + d, minBid, MAX_BID); sync(); };
  const submit = () => {
    const a = amount();
    if (!Number.isFinite(a) || a < minBid) { err.textContent = `The lowest bid you can make is ${minBid}.`; playSound('error'); return; }
    if (a > MAX_BID) { err.textContent = `Bids stop at ${MAX_BID}.`; playSound('error'); return; }
    // a slip of the finger (250 for 25) must not cost the game
    if (a >= minBid + 10 && confirming !== a) {
      confirming = a;
      bidBtn.textContent = `Really bid ${a}?`;
      err.textContent = `That is ${a - minBid} more than you need to bid. Press again to confirm.`;
      return;
    }
    sendMove({ action: 'bid', amount: a });
  };
  minus.onclick = () => step(-1);
  plus.onclick  = () => step(1);
  plus5.onclick = () => step(5);
  inp.addEventListener('input', sync);
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
  bidBtn.onclick = submit;
  row.append(minus, inp, plus, plus5, bidBtn);
  if (isStuck) for (const c of [minus, inp, plus, plus5]) c.style.display = 'none';   // only the minimum is legal
  if (!isStuck) {
    const passBtn = mkBtn('Pass', 'btn btn-outline'); passBtn.id = 'pass-btn';
    passBtn.onclick = () => sendMove({ action: 'bid', amount: 0 });
    row.appendChild(passBtn);
  }
  panel.appendChild(row);
  panel.appendChild(err);

  const help = el('div', 'ap-help');
  help.appendChild(el('span', 'ap-help-label', 'Your meld if trump is'));
  for (const m of meldBySuit()) help.appendChild(el('span', 'meld-pill suit-' + m.suit, `${SUIT_SYM[m.suit]} ${m.meld}`));
  panel.appendChild(help);
  sync();
  // focus the action, not the number box — on phones that would pop the keyboard
  setTimeout(() => { if (bidBtn.isConnected && !document.querySelector('.modal.visible')) bidBtn.focus({ preventScroll: true }); }, 60);
}

function buildTrumpPicker(panel) {
  panel.appendChild(el('div', 'ap-status', `You won the bid at ${num(V.highBid)} — name trump`));
  const row = el('div', 'trump-opts');
  for (const m of meldBySuit()) {
    const b = el('button', 'trump-btn suit-' + m.suit);
    b.type = 'button';
    b.dataset.suit = m.suit;
    b.appendChild(el('span', 'trump-sym', SUIT_SYM[m.suit]));
    const txt = el('span', 'trump-txt');
    txt.appendChild(el('span', 'trump-name', SUIT_NAME[m.suit]));
    txt.appendChild(el('span', 'trump-info', `${m.count} card${m.count === 1 ? '' : 's'} · meld ${m.meld}`));
    b.appendChild(txt);
    b.onclick = () => selectTrump(m.suit);
    // looking at a suit lifts those cards out of the hand
    b.addEventListener('pointerenter', e => { if (e.pointerType === 'mouse') eyeSuit(m.suit); });
    b.addEventListener('pointerleave', () => eyeSuit(null));
    b.addEventListener('focus', () => { if (b.matches(':focus-visible')) eyeSuit(m.suit); });
    b.addEventListener('blur', () => eyeSuit(null));
    row.appendChild(b);
  }
  panel.appendChild(row);
  setTimeout(() => { if (row.isConnected && !document.querySelector('.modal.visible')) row.querySelector('button')?.focus({ preventScroll: true }); }, 60);
}

/** Lift one suit out of my hand while I weigh it up as trump (null: none) */
function eyeSuit(suit) {
  const t = $('table');
  if (!t) return;
  if (suit && SUITS.includes(suit)) t.dataset.eye = suit; else delete t.dataset.eye;
}

function selectTrump(suit) {
  if (!SUITS.includes(suit)) return;
  sendMove({ action: 'name_trump', suit });
}

/** What the rules ask of me on this trick, in plain words */
function playGuidance() {
  const trick = V.currentTrick || [];
  if (!trick.length) return 'Your lead — play any card';
  const hand  = handArr(V, myPos);
  const led   = V.trickLedSuit;
  const mode  = V.rules?.playRules || 'must_head';
  const sym   = SUIT_SYM[led] || '';
  const legal = legalPlays(V, myPos);
  const winCard = trick[bestInTrick(trick, V.trump)].card;
  const mustBeat = mode === 'must_head' && legal.length < hand.length &&
                   legal.every(c => beats(c, winCard, V.trump));
  if (hand.some(c => c.s === led)) {
    return mustBeat ? `Your turn — follow ${sym} and beat the ${winCard.r}${SUIT_SYM[winCard.s]}`
                    : `Your turn — follow ${sym}`;
  }
  const hasTrump = hand.some(c => c.s === V.trump);
  if (mode !== 'follow_suit' && led !== V.trump && hasTrump) {
    return mustBeat && winCard.s === V.trump ? `Your turn — you're out of ${sym}: trump it, and over-trump`
                    : `Your turn — you're out of ${sym}: you must trump`;
  }
  return `Your turn — you're out of ${sym}: play anything`;
}

function renderHint() {
  const pill = $('hint-pill');
  pill.textContent = '';
  let text = '', mine = false, action = null;
  const bidder = V.highBidder;
  const n = num(V.rules?.passCount) || 3;

  if (amBenched()) {
    text = 'The computer is playing your seat.'; action = ['Take my seat back', 'unbench'];
  } else if (V.phase === 'bidding') {
    if (V.currentBidder !== myPos) text = `${seatName(V.currentBidder)} is bidding…`;
  } else if (V.phase === 'naming_trump') {
    if (bidder !== myPos) text = `${seatName(bidder)} won the bid at ${num(V.highBid)} and is naming trump…`;
  } else if (V.phase === 'passing') {
    if (partnerOf(bidder) !== myPos) text = `${seatName(partnerOf(bidder))} is passing ${n} cards to ${bidder === myPos ? 'you' : seatName(bidder)}…`;
  } else if (V.phase === 'returning') {
    if (bidder !== myPos) text = `${seatName(bidder)} is sending ${n} cards back…`;
  } else if (V.phase === 'meld') {
    // the meld lying on the table says it all
  } else if (V.phase === 'playing' || (V.phase === 'round_over' && (V.currentTrick?.length ?? 0) >= 4)) {
    const trick = V.currentTrick || [];
    if (trick.length >= 4) {
      const w = trick[bestInTrick(trick, V.trump)].seat;
      text = `${who(w)} ${w === myPos ? 'take' : 'takes'} the trick`;
    } else if (isMyTurn()) { text = playGuidance(); mine = true; }
    else { const a = currentActor(V); if (a) text = `Waiting for ${seatName(a)}…`; }
  }

  pill.classList.toggle('visible', !!text);
  pill.classList.toggle('mine', mine);
  if (!text) return;
  pill.appendChild(el('span', 'hint-text', text));
  if (action) {
    const b = el('button', 'btn btn-sm', action[0]);
    b.type = 'button'; b.dataset.action = action[1];
    pill.appendChild(b);
  }
}

// ── PASS / RETURN PANELS ──────────────────────────────────────

function renderPassPanels() {
  const passP = $('pass-panel'), retP = $('return-panel');
  const showPass = V.phase === 'passing'   && partnerOf(V.highBidder) === myPos && !amBenched();
  const showRet  = V.phase === 'returning' && V.highBidder === myPos && !amBenched();
  const n      = num(V.rules?.passCount) || 3;
  const noPeek = V.rules?.passPeek === 'no_peek';

  passP.style.display = showPass ? 'flex' : 'none';
  retP.style.display  = showRet  ? 'flex' : 'none';
  if (!showPass && !showRet) return;

  const prefix = showPass ? 'pass' : 'return';
  const title  = showPass
    ? `Your partner ${seatName(V.highBidder)} won the bid — pass ${n} cards that will help most`
    : noPeek ? `${seatName(partnerOf(V.highBidder))} passed you ${n} cards, face down — choose ${n} to send back before you see them`
             : `${seatName(partnerOf(V.highBidder))} passed you ${n} cards (marked NEW) — send any ${n} back`;
  $(prefix + '-title').textContent = title;

  const disp = $(prefix + '-selected-display');
  disp.textContent = '';
  const hand = handArr(V, myPos);
  const picked = selectedKeys.map(k => hand.find(c => cardKey(c) === k)).filter(Boolean);
  if (!picked.length) disp.textContent = `Choose ${n} cards from your hand`;
  else {
    for (const c of picked) disp.appendChild(miniCard(c));
    if (picked.length < n) disp.appendChild(el('span', 'selected-more', `${n - picked.length} more`));
  }
  const btn = $(prefix + '-confirm-btn');
  btn.textContent = showPass ? `Pass ${n} Cards →` : `Send ${n} Back →`;
  btn.disabled = picked.length !== n;
}

function toggleSelect(card) {
  const key = cardKey(card);
  const idx = selectedKeys.indexOf(key);
  const n = num(V.rules?.passCount) || 3;
  if (idx >= 0) selectedKeys.splice(idx, 1);
  else if (selectedKeys.length < n) selectedKeys.push(key);
  else { showToast(`You can only choose ${n} — tap a chosen card to put it back.`); return; }
  raiseUntil = 0;                       // choosing has begun: the new cards settle
  rebuildMyHandFan();
  renderPassPanels();
}

function selectedCards() {
  const hand = handArr(V, myPos);
  return selectedKeys.map(k => hand.find(c => cardKey(c) === k)).filter(Boolean);
}

async function confirmPass() {
  const cards = selectedCards();
  if (V.phase !== 'passing' || cards.length !== (num(V.rules?.passCount) || 3)) return;
  selectedKeys = [];
  $('pass-panel').style.display = 'none';
  await animPassCards(cards, absToDisplay(V.highBidder));
  sendToHost({ action: 'pass_cards', cards });
}

async function confirmReturn() {
  const cards = selectedCards();
  if (V.phase !== 'returning' || cards.length !== (num(V.rules?.passCount) || 3)) return;
  selectedKeys = [];
  $('return-panel').style.display = 'none';
  await animPassCards(cards, absToDisplay(partnerOf(myPos)));
  sendToHost({ action: 'return_cards', cards });
}

// ── DIALOGS ───────────────────────────────────────────────────

function openModal(id) {
  const m = $(id);
  if (!m || m.classList.contains('visible')) return;
  if (!document.querySelector('.modal.visible')) lastFocus = document.activeElement;
  m.classList.add('visible');
  const target = m.querySelector('.modal-actions .btn:not(.btn-outline):not([style*="display: none"])') ||
                 m.querySelector('button');
  try { target?.focus({ preventScroll: true }); } catch {}
}
function closeModal(id) {
  const m = $(id);
  if (!m || !m.classList.contains('visible')) return;
  m.classList.remove('visible');
  if (!document.querySelector('.modal.visible') && lastFocus?.isConnected) {
    try { lastFocus.focus({ preventScroll: true }); } catch {}
  }
}

function checkModals() {
  const settled = V.phase === 'round_over' && (V.currentTrick?.length ?? 0) === 0;
  const reviewing = ['review-modal', 'scores-modal'].some(id => $(id).classList.contains('visible'));

  if (settled && !V.winner) { if (!reviewing && !$('round-modal').classList.contains('visible')) showRoundModal(); }
  else closeModal('round-modal');

  if (settled && V.winner) { if (!reviewing && !$('gameover-modal').classList.contains('visible')) showGameOver(); }
  else closeModal('gameover-modal');

  // the host may deal the next hand while someone is still reviewing this one
  if (!settled) closeModal('review-modal');
}

/** Per-player meld, as a grid of name / total / combinations */
function meldGrid() {
  const grid = el('div', 'meld-grid');
  for (const pos of [myPos, partnerOf(myPos), leftOf(myPos), rightOf(myPos)]) {
    const box = el('div', 'meld-modal-player' + (teamOf(pos) === myTeam() ? ' ours' : ''));
    box.appendChild(el('div', 'meld-modal-name', who(pos) + (pos === V.highBidder ? ' · bidder' : '')));
    box.appendChild(el('div', 'meld-modal-total', num(V.meld?.[pos])));
    const lines = el('div', 'meld-modal-breakdown');
    const brk = Array.isArray(V.meldBreak?.[pos]) ? V.meldBreak[pos] : [];
    if (!brk.length) lines.textContent = 'No meld';
    for (const row of brk) lines.appendChild(el('div', null, `${String(row?.[0] ?? '').slice(0, 40)} ${num(row?.[1])}`));
    box.appendChild(lines);
    grid.appendChild(box);
  }
  return grid;
}

// ── MELD, LAID OUT ON THE TABLE ───────────────────────────────
// Before the first trick everyone lays their meld face up and it is counted
// aloud: the bid winner first, then round the table. Each player's cards are
// spread in front of their name with every score on a line of its own.

/** The order meld is laid down: the bid winner, then clockwise */
function meldOrder() {
  const out = [POSITIONS.includes(V.highBidder) ? V.highBidder : (myPos || 'south')];
  while (out.length < 4) out.push(leftOf(out[out.length - 1]));
  return out;
}

/** A small face-up card lying on the table */
function meldCard(card) {
  const slot = el('span', 'mslot');
  const c = el('span', 'mcard suit-' + card.s + (card.s === V.trump ? ' trump' : ''));
  c.setAttribute('role', 'img');
  c.setAttribute('aria-label', cardLabel(card) + (card.s === V.trump ? ', trump' : ''));
  c.dataset.sym = SUIT_SYM[card.s];
  c.appendChild(el('span', 'mc-rank', card.r));
  c.appendChild(el('span', 'mc-suit', SUIT_SYM[card.s]));
  slot.appendChild(c);
  return slot;
}

/** One player's meld. `at` is when (ms) it starts to appear, `step` the beat
 *  of the recital (0: everything is simply there). Returns the box and when
 *  it has finished appearing. */
function meldSpread(pos, at, step) {
  const brk   = (Array.isArray(V.meldBreak?.[pos]) ? V.meldBreak[pos] : []).slice(0, 14);
  const cards = (Array.isArray(V.meldCards?.[pos]) ? V.meldCards[pos] : []).filter(isCardShape).slice(0, 24);
  const total = num(V.meld?.[pos]);
  const later = (node, ms) => { if (step) node.style.animationDelay = Math.round(ms) + 'ms'; return node; };
  let t = at;

  const box = el('div', 'spread' + (teamOf(pos) === myTeam() ? ' ours' : '') + (pos === V.highBidder ? ' bidder' : '') +
                        (cards.length ? '' : ' empty'));
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', `${who(pos)}: ${total} meld`);
  const head = el('div', 'spread-head');
  head.appendChild(el('span', 'spread-name', who(pos) + (pos === V.highBidder ? ' · bidder' : '')));
  const sum = el('span', 'spread-total', total);
  head.appendChild(sum);
  box.appendChild(later(head, t));
  t += step * 0.5;

  const row = el('div', 'spread-cards');
  if (!cards.length) row.appendChild(later(el('span', 'spread-none', 'No meld'), t));
  cards.forEach((c, i) => row.appendChild(later(meldCard(c), t + i * step * 0.1)));
  box.appendChild(row);
  t += step * (0.5 + cards.length * 0.1);

  const lines = el('ol', 'spread-lines');
  for (const r of brk) {
    const li = el('li');
    li.appendChild(el('span', 'sl-name', String(r?.[0] ?? '').slice(0, 40)));
    li.appendChild(el('span', 'sl-pts', num(r?.[1])));
    lines.appendChild(later(li, t));
    t += step * 0.55;
  }
  box.appendChild(lines);
  later(sum, t);                         // the total lands once everything is counted
  return { box, end: t + step * 0.9 };
}

/** What the meld means for the bid */
function meldNote() {
  const bidder = V.highBidder;
  if (!bidder) return '';
  const bidTeam  = teamOf(bidder);
  const teamMeld = POSITIONS.filter(p => teamOf(p) === bidTeam).reduce((s, p) => s + num(V.meld?.[p]), 0);
  const inPlay   = 24 + (num(V.rules?.lastTrickBonus) || 1);
  const need     = num(V.highBid) - teamMeld;
  const ours     = bidTeam === myTeam();
  let note = `${ours ? 'Your side' : 'Their side'} bid ${num(V.highBid)} and melds ${teamMeld}. `;
  if (need <= 0) {
    note += V.rules?.needTrickToScore === false ? 'The bid is already covered.'
          : `The bid is covered — ${ours ? 'you' : 'they'} just need to win a trick.`;
  } else if (need > inPlay) {
    note += `That leaves ${need} to find with only ${inPlay} points in play — the bid cannot be made.`;
  } else {
    note += `${ours ? 'You need' : 'They need'} ${need} of the ${inPlay} points in play.`;
  }
  return note;
}

function hideMeldBoard() {
  for (const t of meldTimers) clearTimeout(t);
  meldTimers = [];
  $('meld-board')?.classList.remove('visible');
}

function renderMeldBoard() {
  const board = $('meld-board');
  if (V.phase !== 'meld') { if (board.classList.contains('visible')) hideMeldBoard(); return; }

  const key = `${V.gameId}:${V.dealNum}`;
  if (key !== meldBoardKey || !board.classList.contains('visible')) {
    const replay = key === meldBoardKey;           // (a redraw of what was already laid out)
    meldBoardKey = key;
    hideMeldBoard();
    const step = applyInstant || replay ? 0 : Math.round(480 * animScale());
    $('meld-title').textContent = 'Meld';
    $('meld-title').appendChild(el('span', 'mt-trump', ` · ${SUIT_SYM[V.trump] || ''} ${SUIT_NAME[V.trump] || ''} trump`));
    const wrap = $('meld-spreads');
    wrap.textContent = '';
    board.classList.toggle('reveal', step > 0);
    let t = step * 0.6;
    for (const pos of meldOrder()) {
      const s = meldSpread(pos, t, step);
      wrap.appendChild(s.box);
      if (step) meldTimers.push(setTimeout(() => playSound('card'), t));
      t = s.end;
    }
    const note = $('meld-note');
    note.textContent = meldNote();
    note.style.animationDelay = step ? Math.round(t) + 'ms' : '';
    board.classList.add('visible');
    board.scrollTop = 0;                 // (only a box that is on show can be scrolled)
    setTimeout(() => {
      const btn = $('meld-ready-btn');
      if (btn.offsetParent && !document.querySelector('.modal.visible')) btn.focus({ preventScroll: true });
    }, 60);
  }

  // who the table is waiting for
  const ready   = !!V.meldReady?.[myPos];
  const waiting = POSITIONS.filter(p => p !== myPos && !V.players?.[p]?.bot && !V.meldReady?.[p]).map(seatName);
  $('meld-ready-btn').style.display = ready || amBenched() ? 'none' : '';
  $('meld-wait').textContent = amBenched() ? '' : !ready ? ''
    : waiting.length ? `Waiting for ${waiting.join(' and ')}…` : 'Starting play…';
}

/** I have seen the meld: play can begin as soon as everyone has */
function meldReady() {
  if (V?.phase !== 'meld' || amBenched() || V.meldReady?.[myPos]) return;
  $('meld-ready-btn').style.display = 'none';
  if (!$('meld-wait').textContent) $('meld-wait').textContent = 'Ready…';
  sendToHost({ action: 'meld_ready' });
}

/** The lines of a hand's result */
function roundRows(r) {
  const wrap = el('div', 'round-rows');
  const row = (label, value, cls) => {
    const d = el('div', 'round-row' + (cls ? ' ' + cls : ''));
    d.appendChild(el('span', 'rl', label));
    d.appendChild(el('span', 'rv', value));
    wrap.appendChild(d);
  };
  const bidT = teamNames(r.bidTeam), defT = teamNames(r.otherTeam);
  const needTrick = V.rules?.needTrickToScore !== false;
  row('Contract', `${who(r.highBidder)} bid ${num(r.highBid)} · ${SUIT_SYM[r.trump] || ''} ${SUIT_NAME[r.trump] || ''} trump`);
  row(`${bidT} — meld`, num(r.teamMeld));
  row(`${bidT} — tricks`, `${num(r.bidTrickPts)} (${num(r.bidTricksWon)} trick${r.bidTricksWon === 1 ? '' : 's'})`);
  if (needTrick && r.bidTricksWon === 0) row('', 'No tricks won, so nothing counts', 'note');
  row(`${bidT} — this hand`, r.bidMet ? `+${num(r.bidTotal)}` : `−${num(r.highBid)}`, r.bidMet ? 'good' : 'bad');
  row(`${defT} — meld`, num(r.enemMeld));
  row(`${defT} — tricks`, `${num(r.enemTrickPts)} (${num(r.enemTricksWon)} trick${r.enemTricksWon === 1 ? '' : 's'})`);
  if (needTrick && r.enemTricksWon === 0 && r.enemMeld > 0) row('', 'No tricks won, so their meld does not count', 'note');
  row(`${defT} — this hand`, `+${num(r.enemTotal)}`);
  row('Score', `${teamNames(myTeam())} ${pts(V.scores[myTeam()])}  ·  ${teamNames(otherTeam())} ${pts(V.scores[otherTeam()])}`, 'total');
  return wrap;
}

function showRoundModal() {
  const r = V.lastRoundResult;
  if (!r) return;
  const spare = num(r.bidTotal) - num(r.highBid);
  const short = num(r.highBid) - num(r.teamMeld) - num(r.bidTrickPts);
  const title = $('round-title');
  title.textContent = '';
  title.appendChild(el('span', r.bidMet ? 'round-made' : 'round-missed',
    r.bidMet ? (spare > 0 ? `Bid made with ${spare} to spare` : 'Bid made exactly')
             : (short > 0 ? `Set — ${short} short of the bid` : 'Set — no tricks won')));
  const content = $('round-content');
  content.textContent = '';
  content.appendChild(roundRows(r));
  $('next-round-btn').style.display = isHost ? '' : 'none';
  $('round-wait-note').style.display = isHost ? 'none' : 'block';
  openModal('round-modal');
  const key = `${V.gameId}:${V.dealNum}`;
  if (resultSoundFor !== key) { resultSoundFor = key; playSound(r.bidMet === (r.bidTeam === myTeam()) ? 'made' : 'set'); }
}

function showGameOver() {
  const r = V.lastRoundResult;
  const won = V.winner === myTeam();
  $('winner-text').textContent = won ? `${teamNames(V.winner)} win!`.replace('You &', 'You and')
                                     : `${teamNames(V.winner)} win`;
  const goal = num(V.rules?.goal) || GOAL;
  let msg = `Final score — ${teamNames(myTeam())} ${pts(V.scores[myTeam()])}, ${teamNames(otherTeam())} ${pts(V.scores[otherTeam()])}.`;
  if (r?.bothOut) msg += ` Both sides reached ${goal}; the side that won the bid goes out first.`;
  $('gameover-msg').textContent = msg;
  const hand = $('gameover-hand');
  hand.textContent = '';
  if (r) { hand.appendChild(el('div', 'field-label', 'The deciding hand')); hand.appendChild(roundRows(r)); }
  $('play-again-btn').style.display = isHost ? '' : 'none';
  $('gameover-wait-note').style.display = isHost ? 'none' : 'block';
  openModal('gameover-modal');
  const key = `${V.gameId}:${V.dealNum}`;
  if (resultSoundFor !== key) { resultSoundFor = key; playSound(won ? 'win' : 'set'); }
}

function showDealReview() {
  closeModal('round-modal'); closeModal('gameover-modal');
  $('review-round-num').textContent = num(V.lastRoundResult?.roundNum ?? V.roundNum);
  const content = $('review-content');
  content.textContent = '';
  for (const pos of [myPos, partnerOf(myPos), leftOf(myPos), rightOf(myPos)]) {
    const block = el('div', 'review-hand-block');
    block.appendChild(el('div', 'review-hand-name', who(pos)));
    const cards = el('div', 'review-cards');
    const hand = V.dealtHands?.[pos];
    if (Array.isArray(hand)) {
      const sorted = hand.filter(isCardShape); sortHand(sorted, V.trump);
      for (const c of sorted) cards.appendChild(miniCard(c));
    } else cards.appendChild(el('em', 'dim', 'hidden'));
    block.appendChild(cards);
    content.appendChild(block);
  }
  openModal('review-modal');
}
function closeReviewModal() {
  closeModal('review-modal');
  checkModals();     // back to whichever summary is still current
}

function nextRound() { closeModal('round-modal'); sendToHost({ action: 'next_round' }); }
function playAgain() { sendToHost({ action: 'new_game' }); }

// ── LAST TRICK ────────────────────────────────────────────────

function lastCompletedTrick() {
  const h = V?.trickHistory;
  if (!Array.isArray(h) || !h.length) return null;
  // while a finished trick is still on the table, "last" means the one before it
  const onTable = (V.currentTrick?.length ?? 0) === 4;
  return h[h.length - (onTable ? 2 : 1)] || null;
}

function toggleLastTrick() {
  closeModal('menu-modal');
  const panel = $('last-trick-panel');
  if (panel.style.display !== 'none') { panel.style.display = 'none'; return; }
  const t = lastCompletedTrick();
  if (!t) { showToast('No trick has been played yet this hand.'); return; }
  $('last-trick-title').textContent = `Last trick — ${who(t.winner)} took it` + (t.points ? ` (+${num(t.points)})` : '');
  const box = $('last-trick-cards');
  box.textContent = '';
  for (const p of (Array.isArray(t.cards) ? t.cards : [])) {
    const item = el('div', 'lt-item' + (p.seat === t.winner ? ' winner' : ''));
    item.appendChild(miniCard(p.card));
    item.appendChild(el('span', 'lt-name', who(p.seat) + (p.seat === t.leader ? ' (led)' : '')));
    box.appendChild(item);
  }
  panel.style.display = 'flex';
  panel.querySelector('button')?.focus({ preventScroll: true });
}

// ── MENU, SCORE SHEET, RULES, LOG ─────────────────────────────

function openMenu() {
  applyPrefs();
  const seats = $('menu-seats');
  seats.textContent = '';
  if (isHost && !soloMode && V) {
    // the host can hand an absent player's chair to the computer
    for (const pos of POSITIONS) {
      const info = playerMap[pos];
      if (pos === myPos || !info || info.bot) continue;
      const b = el('button', 'menu-item', `Let the computer play for ${info.name}`);
      b.type = 'button'; b.dataset.action = 'benchSeat'; b.dataset.arg = pos;
      seats.appendChild(b);
    }
  }
  openModal('menu-modal');
}
function closeMenu() { closeModal('menu-modal'); }
function togglePref(name) { setPref(name, !uiPrefs()[name]); }
function benchSeat(pos) { closeMenu(); sendToHost({ action: 'bench', seat: pos }); }
function unbench() { sendToHost({ action: 'unbench' }); }

function openScores() {
  closeModal('menu-modal'); closeModal('round-modal'); closeModal('gameover-modal');
  const box = $('scores-content');
  box.textContent = '';
  const us = myTeam(), them = otherTeam();
  const hist = Array.isArray(V.history) ? V.history : [];
  const table = el('table', 'score-table');
  const head = el('tr');
  for (const h of ['Hand', 'Contract', 'Us', 'Them']) head.appendChild(el('th', null, h));
  table.appendChild(head);
  for (const h of hist) {
    const tr = el('tr');
    const d = x => (num(x) > 0 ? '+' : '') + pts(x);
    tr.appendChild(el('td', null, num(h.roundNum)));
    tr.appendChild(el('td', h.bidMet ? '' : 'bad', `${who(h.bidder)} ${num(h.bid)}${SUIT_SYM[h.trump] || ''} ${h.bidMet ? '✓' : '✗'}`));
    // each side: what the hand was worth, then the running total
    for (const t of [us, them]) {
      const td = el('td');
      td.appendChild(el('span', 'sd' + (num(h.delta?.[t]) < 0 ? ' bad' : ''), d(h.delta?.[t])));
      td.appendChild(el('span', 'st', pts(h.total?.[t])));
      tr.appendChild(td);
    }
    table.appendChild(tr);
  }
  if (!hist.length) {
    const tr = el('tr'); const td = el('td', 'dim', 'No hands finished yet'); td.colSpan = 4; tr.appendChild(td); table.appendChild(tr);
  }
  box.appendChild(el('div', 'field-label', `Us: ${teamNames(us)}  ·  Them: ${teamNames(them)}  ·  playing to ${num(V.rules?.goal) || GOAL}`));
  box.appendChild(table);
  if (V.trump && ['meld', 'playing', 'round_over'].includes(V.phase)) {
    box.appendChild(el('div', 'field-label', `Meld this hand (${SUIT_NAME[V.trump] || ''} trump)`));
    box.appendChild(meldGrid());
  }
  openModal('scores-modal');
}

const RULE_TEXT = {
  goal: r => ['Game to', `${r.goal} points`],
  minBid: r => ['Minimum bid', `${r.minBid}, then raise by at least 1`],
  stickDealer: r => ['Stick the dealer', r.stickDealer ? 'On — the dealer must bid if everyone else passes' : 'Off — four passes throw the hand in'],
  passCount: r => ['Card passing', r.passCount ? `The bidder's partner passes ${r.passCount}, the bidder sends ${r.passCount} back` : 'None'],
  passPeek: r => ['Passed cards', !r.passCount ? '—' : r.passPeek === 'no_peek' ? 'No peek — the bidder chooses what to return before seeing them' : 'Peek — the bidder sees them before returning'],
  playRules: r => ['Play', r.playRules === 'must_head' ? 'Follow suit and beat the winning card if you can; trump when out, and over-trump if you can'
                         : r.playRules === 'must_trump' ? 'Follow suit; trump when you are out of the suit led'
                         : 'Follow suit; otherwise play anything'],
  lastTrickBonus: r => ['Last trick', `+${r.lastTrickBonus}`],
  needTrickToScore: r => ['A side with no tricks', r.needTrickToScore ? 'scores nothing that hand, meld included' : 'still scores its meld'],
};
const MELD_TABLE = [
  ['Run in trump (A 10 K Q J)', '15', '150'], ['Aces around', '10', '100'], ['Kings around', '8', '80'],
  ['Queens around', '6', '60'], ['Jacks around', '4', '40'], ['Pinochle (J♦ + Q♠)', '4', '30'],
  ['Royal marriage (K + Q of trump)', '4', 'each'], ['Marriage (K + Q, other suit)', '2', 'each'], ['Dix (9 of trump)', '1', 'each'],
];

function openRules() {
  closeModal('menu-modal');
  $('info-title').textContent = 'Rules at This Table';
  const box = $('info-content');
  box.textContent = '';
  const r = normalizeRules(V?.rules || {});
  const list = el('div', 'round-rows');
  for (const key of Object.keys(RULE_TEXT)) {
    const [label, value] = RULE_TEXT[key](r);
    const d = el('div', 'round-row');
    d.appendChild(el('span', 'rl', label)); d.appendChild(el('span', 'rv', value));
    list.appendChild(d);
  }
  box.appendChild(list);
  box.appendChild(el('div', 'field-label', 'Meld'));
  const table = el('table', 'score-table');
  const head = el('tr');
  for (const h of ['Combination', 'Points', 'Double']) head.appendChild(el('th', null, h));
  table.appendChild(head);
  for (const row of MELD_TABLE) { const tr = el('tr'); for (const c of row) tr.appendChild(el('td', null, c)); table.appendChild(tr); }
  box.appendChild(table);
  box.appendChild(el('p', 'modal-note', 'In tricks, every ace, ten and king is worth 1 point. Make your bid and you score meld plus tricks; miss it and you lose the bid. If both sides pass the goal in one hand, the bidding side wins.'));
  openModal('info-modal');
}

function openLog() {
  closeModal('menu-modal');
  $('info-title').textContent = 'Table Log';
  const box = $('info-content');
  box.textContent = '';
  const list = el('div', 'log-full');
  for (const line of logHistory.slice(-120)) list.appendChild(el('div', null, line));
  if (!logHistory.length) list.textContent = 'Nothing yet.';
  box.appendChild(list);
  openModal('info-modal');
  list.scrollTop = list.scrollHeight;
}
function closeInfo() { closeModal('info-modal'); closeModal('scores-modal'); checkModals(); }

// ── LOG, TOAST, TURN CUES ─────────────────────────────────────

/** {south} → a name (or "You"), {plays|play} → the verb that agrees */
function formatLog(msg) {
  let you = false;
  return String(msg).slice(0, 240).replace(/\{(south|west|north|east)\}|\{([^{}|]*)\|([^{}|]*)\}/g,
    (m, seat, verb, verbYou, offset, str) => {
      if (seat) {
        you = seat === myPos;
        if (!you) return seatName(seat);
        return offset === 0 || /[—.:]\s*$/.test(str.slice(0, offset)) ? 'You' : 'you';
      }
      return you ? verbYou : verb;
    });
}

function renderLog(first) {
  const lines = Array.isArray(V.log) ? V.log : [];
  for (const line of lines) {
    if (!line || !(line.seq > lastLogSeq)) continue;
    lastLogSeq = line.seq;
    const text = formatLog(line.msg);
    logHistory.push(text);
    if (logHistory.length > 400) logHistory = logHistory.slice(-300);
    if (!first || line === lines[lines.length - 1]) log(text);
  }
  // a host restart begins numbering again
  if (lines.length && lines[lines.length - 1].seq < lastLogSeq - 50) lastLogSeq = 0;
}

function log(text) {
  const box = $('log');
  if (!box) return;
  box.appendChild(el('div', null, text));
  while (box.children.length > 5) box.removeChild(box.firstChild);
}

let toastTimer = null;
function showToast(text) {
  const t = $('toast');
  if (!t || !text) return;
  t.textContent = text;
  t.classList.add('visible');
  playSound('error');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('visible'), 3800);
}

/** Chime (and nudge the tab title) when the table starts waiting on me */
function notifyTurn() {
  let mine = false;
  if (!amBenched()) {
    if (V.phase === 'playing') mine = isMyTurn();
    else if (V.phase === 'meld') mine = false;
    else mine = currentActor(V) === myPos;
  }
  const key = mine ? `${V.gameId}|${V.dealNum}|${V.phase}|${V.trickHistory?.length}|${V.currentTrick?.length}|${V.highBid}` : '';
  if (mine && key !== turnKey) playSound('turn');
  turnKey = key;
  setTurnNudge(mine);
}

// ── INPUT WIRING ──────────────────────────────────────────────
// No inline handlers anywhere: buttons carry data-action="name".

const ACTIONS = {
  createRoom: () => createRoom(),
  joinRoom: () => joinRoom(),
  startPracticeSetup: () => startPracticeSetup(),
  startPracticeGame: () => startPracticeGame(),
  hostStartGame: () => hostStartGame(),
  resumeHostGame: () => resumeHostGame(),
  discardHostSave: () => discardHostSave(),
  cancelRejoin: () => cancelRejoin(),
  retryReconnect: () => retryReconnect(),
  leaveTable: () => leaveTable(),
  toggleMute: () => toggleMute(),
  toggleCam: () => toggleCam(),
  confirmPass: () => confirmPass(),
  confirmReturn: () => confirmReturn(),
  meldReady: () => meldReady(),
  nextRound: () => nextRound(),
  playAgain: () => playAgain(),
  showDealReview: () => showDealReview(),
  closeReviewModal: () => closeReviewModal(),
  toggleLastTrick: () => toggleLastTrick(),
  openMenu: () => openMenu(),
  closeMenu: () => closeMenu(),
  openScores: () => openScores(),
  openRules: () => openRules(),
  openLog: () => openLog(),
  closeInfo: () => closeInfo(),
  togglePref: arg => togglePref(arg),
  benchSeat: arg => benchSeat(arg),
  unbench: () => unbench(),
  answerKnock: arg => answerKnock(arg),
  toggleKnocks: () => toggleKnocks(),
};

document.addEventListener('click', e => {
  const target = e.target.closest?.('[data-action]');
  if (target && !target.disabled) {
    const fn = ACTIONS[target.dataset.action];
    if (fn) { e.preventDefault(); fn(target.dataset.arg, target); return; }
  }
  // a click on the dimmed backdrop closes dialogs that are safe to dismiss
  if (e.target.classList?.contains('modal') && e.target.dataset.dismiss) ACTIONS[e.target.dataset.dismiss]?.();
});

document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    // whatever is on top goes first: a dialog, then the last-trick panel under it
    const open = [...document.querySelectorAll('.modal.visible[data-dismiss]')].pop();
    if (open) { ACTIONS[open.dataset.dismiss]?.(); return; }
    if ($('review-modal').classList.contains('visible')) { closeReviewModal(); return; }
    if ($('last-trick-panel').style.display !== 'none') $('last-trick-panel').style.display = 'none';
    return;
  }
  // keep Tab inside an open dialog
  if (e.key === 'Tab') {
    const modal = [...document.querySelectorAll('.modal.visible')].pop();
    if (!modal) return;
    // (the host's "let them in?" bar sits above every dialog and stays reachable)
    const bar = $('knock-bar');
    // The two are far apart in the page, so the browser's own Tab order would
    // wander through everything between them: step through the list by hand.
    const usable = x => !x.disabled && (x.offsetParent !== null || getComputedStyle(x).position === 'fixed');
    const items = [...modal.querySelectorAll('button, [href], input, select, [tabindex]:not([tabindex="-1"])'),
                   ...bar.querySelectorAll('button')].filter(usable);
    if (!items.length) return;
    e.preventDefault();
    const i = items.indexOf(document.activeElement);
    const next = i < 0 ? (e.shiftKey ? items.length - 1 : 0)
                       : (i + (e.shiftKey ? -1 : 1) + items.length) % items.length;
    items[next].focus();
    return;
  }
  // table shortcuts (not while typing, not under a dialog)
  if (!V || e.ctrlKey || e.metaKey || e.altKey) return;
  if (/^(input|select|textarea)$/i.test(e.target.tagName) || document.querySelector('.modal.visible')) return;
  const k = e.key.toLowerCase();
  if (k === 'l') toggleLastTrick();
  else if (k === 'm') openMenu();
  else if (k === 'h') focusHand();
});
