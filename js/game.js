// ══════════════════════════════════════════
//  game.js — host-side game loop + client message handling
//  G is the single authoritative state and lives ONLY on the
//  host. Every player (host included) renders from a redacted
//  view applied via applyGameState() in ui.js — G is never
//  overwritten by a view.
// ══════════════════════════════════════════

let G = null;             // authoritative game state (host only)
let hostLogLines = [];    // rolling table log: [{ seq, msg }]
let logSeq = 0;
let animHold = false;     // true while clients are showing a completed trick
let holdTimer = null;
let botTimer = null;      // pending bot action
let botTicket = 0;        // invalidates a bot that is still thinking
let meldTimer = null;     // safety net that ends the meld display
let dealHoldUntil = 0;    // bots wait for the deal animation to finish

// Pacing (a house setting): how long things stay on screen and how
// quickly the computer players act. All times in milliseconds.
const PACE = {
  relaxed: { trick: 2400, botPlay: [1000, 1700], botOther: [1300, 2100], deal: 5400, meldMax: 90000 },
  normal:  { trick: 1700, botPlay: [650, 1200],  botOther: [900, 1600],  deal: 4700, meldMax: 60000 },
  fast:    { trick: 1000, botPlay: [300, 600],   botOther: [450, 850],   deal: 2500, meldMax: 30000 },
};
function pace() { return PACE[G && G.rules && G.rules.pace] || PACE.normal; }

// A player whose connection dropped is usually on their way back (a refresh,
// a wifi blip, the host resuming). The computer waits this long before it
// makes a move for them, so it never plays their hand out from under them.
let awayGraceMs = 15000;

// ── Host receive ──────────────────────────────────────────────

function onHostReceive(msg, fromPos) {
  if (!isHost || !G || !fromPos || !msg) return;
  try {
    handleHostAction(msg, fromPos);
  } catch (e) {
    // A malformed message must never take down the host game
    console.error('host action failed', msg && msg.action, e);
    sendError(fromPos, 'That action could not be processed');
  }
}

function handleHostAction(msg, fromPos) {
  let result;

  switch (msg.action) {
    case 'bid':
      result = processBid(G, fromPos, msg.amount);
      if (!result.ok) { sendError(fromPos, result.error); return; }
      hostLog(result.log);
      if (result.redeal) { startNextRound(true); return; } // four passes — throw it in
      broadcastGameState();
      break;

    case 'name_trump':
      result = processTrump(G, fromPos, msg.suit);
      if (!result.ok) { sendError(fromPos, result.error); return; }
      hostLog(result.log);
      if (G.phase === 'meld') enterMeld();   // no passing: hands are already final
      broadcastGameState();
      break;

    case 'pass_cards':
      result = processPass(G, fromPos, msg.cards);
      if (!result.ok) { sendError(fromPos, result.error); return; }
      hostLog(result.log);
      broadcastGameState();
      break;

    case 'return_cards':
      result = processReturn(G, fromPos, msg.cards);
      if (!result.ok) { sendError(fromPos, result.error); return; }
      hostLog(result.log);
      enterMeld();
      broadcastGameState();
      break;

    case 'meld_ready':
      // Play starts when every human has looked at the meld (or the timer runs out)
      if (G.phase !== 'meld') return;
      G.meldReady[fromPos] = true;
      if (meldAllReady()) hostBeginPlay();
      else broadcastGameState();
      break;

    case 'play_card':
      if (animHold) return; // trick still on display — ignore stray clicks
      result = processPlayCard(G, fromPos, msg.card);
      if (!result.ok) { sendError(fromPos, result.error); return; }
      hostLog(result.log);
      if (result.trickDone) {
        // Settle the outcome immediately (so no message racing the display
        // window can act on a stale state), then broadcast the completed
        // 4-card trick, and after a pause the resolved state.
        if (result.roundOver) G.winner = checkWinner(G);
        const snap = result.trickSnapshot;
        const savedTrick   = G.currentTrick;
        const savedLedSuit = G.trickLedSuit;
        G.currentTrick = snap.cards;
        G.trickLedSuit = snap.ledSuit;
        broadcastGameState();
        G.currentTrick = savedTrick;
        G.trickLedSuit = savedLedSuit;
        animHold = true; // defer further broadcasts while the trick shows
        clearTimeout(holdTimer);
        holdTimer = setTimeout(() => {
          animHold = false;
          broadcastGameState();
        }, pace().trick);
      } else {
        broadcastGameState();
      }
      break;

    case 'next_round':
      // Only the host advances hands (its button is the only one shown)
      if (fromPos !== myPos) return;
      if (G.phase !== 'round_over' || G.winner || animHold) return;
      startNextRound(false);
      break;

    case 'bench': {
      // Host: let the computer play for someone who has wandered off
      const seat = msg.seat;
      if (fromPos !== myPos || !POSITIONS.includes(seat) || seat === myPos) return;
      const info = playerMap[seat];
      if (!info || info.bot) return;
      info.bot = true; info.away = true;
      hostLog(`The computer is playing for ${info.name}`);
      for (const c of Object.values(dataConns)) sendConn(c, { type:'roster', playerMap: publicPlayerMap() });
      broadcastGameState();
      break;
    }

    case 'leave': {
      // A guest is leaving on purpose: the computer takes over without waiting
      const c = dataConns[fromPos];
      if (fromPos !== myPos && c) c._left = true;
      break;
    }

    case 'unbench': {
      // A benched player who is still connected takes their chair back
      const info = playerMap[fromPos];
      if (!info || !info.away || !dataConns[fromPos]) return;
      info.bot = false; info.away = false;
      hostLog(`${info.name} is back at the table`);
      for (const c of Object.values(dataConns)) sendConn(c, { type:'roster', playerMap: publicPlayerMap() });
      broadcastGameState();
      break;
    }

    case 'new_game':
      // Same table, same seats, same rules — fresh scores
      if (fromPos !== myPos || !G.winner || animHold) return;
      hostStartNewGame(G.rules);
      broadcastGameState();
      break;
  }
}

// ── Game lifecycle (host) ─────────────────────────────────────

/** Begin a new game with the seats in playerMap */
function hostStartNewGame(rules) {
  clearTimeout(meldTimer); clearTimeout(holdTimer); clearTimeout(botTimer);
  meldTimer = holdTimer = botTimer = null;
  animHold = false;
  G = newRound(null, rules);
  G.gameId = Date.now();
  // a random first dealer, so the host isn't always the one stuck with the bid
  G.dealer = POSITIONS[Math.floor(Math.random() * POSITIONS.length)];
  G.currentBidder = leftOf(G.dealer);
  dealCards(G);
  hostLog(describeRules(G.rules));
  hostLog(`Hand 1 — {${G.dealer}} {deals|deal}`);
  dealHoldUntil = Date.now() + pace().deal;
}

function startNextRound(thrownIn) {
  G = newRound(G, undefined, { redeal: thrownIn });
  dealCards(G);
  hostLog(thrownIn ? `Hand thrown in — {${G.dealer}} {deals|deal} the next one`
                   : `Hand ${G.roundNum} — {${G.dealer}} {deals|deal}`);
  dealHoldUntil = Date.now() + pace().deal;
  broadcastGameState();
}

/** Hands are final and meld is on display: wait for the humans to look */
function enterMeld() {
  G.meldReady = {};
  clearTimeout(meldTimer);
  meldTimer = setTimeout(() => hostBeginPlay(), pace().meldMax);
}

function meldAllReady() {
  return POSITIONS.every(p => isBotSeat(p) || (G.meldReady && G.meldReady[p]));
}

function hostBeginPlay() {
  clearTimeout(meldTimer); meldTimer = null;
  if (!G || G.phase !== 'meld') return;
  const r = startPlaying(G);
  if (r.ok) hostLog(r.log);
  broadcastGameState();
}

/** Host refreshed: pick the saved game back up */
function hostResume(save) {
  clearTimeout(meldTimer); clearTimeout(holdTimer); clearTimeout(botTimer);
  meldTimer = holdTimer = botTimer = null;
  animHold = false;
  dealHoldUntil = 0;
  G = save.G;
  hostLogLines = Array.isArray(save.log) ? save.log : [];
  logSeq = save.logSeq || hostLogLines.reduce((m, l) => Math.max(m, l.seq || 0), 0);
  if (!G.history) G.history = [];
  if (!G.trickHistory) G.trickHistory = [];
  if (G.phase === 'meld' && !G.meldCards) computeMelds(G);   // (a save from before meld was laid out on the table)
  if (G.phase === 'meld') enterMeld();
  hostLog(soloMode ? 'Game resumed' : 'Game resumed — players are reconnecting');
}

// ── Broadcast helpers ─────────────────────────────────────────

/** Add a line to the table log; the last few ride along with every view.
 *  Seats are written as {south} and verbs as {plays|play} so each screen
 *  can show names — and "You" — instead of compass points. */
function hostLog(msg) {
  if (!msg) return;
  hostLogLines.push({ seq: ++logSeq, msg });
  if (hostLogLines.length > 30) hostLogLines = hostLogLines.slice(-30);
}

/**
 * Broadcast state to all players. Each player gets a redacted view.
 * The host applies its own view; bots are then given a turn.
 */
function broadcastGameState() {
  if (!G) return;
  // While a finished trick is on display, hold updates — the display-end
  // timeout always broadcasts the resolved state.
  if (animHold) return;
  for (const [pos, conn] of Object.entries(dataConns)) {
    if (POSITIONS.includes(pos)) sendConn(conn, { type:'game_state', state: buildPlayerView(G, pos) });
  }
  applyGameState(buildPlayerView(G, myPos));
  saveHostState();
  renderKnocks();           // the chairs on offer to anyone waiting may have changed
  maybeScheduleBot();
}

/**
 * Build a view of G for a specific player:
 * - Their own hand: full; opponents: card count only
 * - Dealt hands hidden until round_over
 * - Passed/returned card ids only for the two players involved
 */
function buildPlayerView(state, forPos) {
  const v = JSON.parse(JSON.stringify(state));
  for (const p of POSITIONS) {
    if (p !== forPos) {
      v.hands[p] = { count: state.hands[p].length };
      if (state.phase !== 'round_over') {
        v.dealtHands[p] = { count: state.dealtHands[p].length };
      }
    }
  }
  const involved = state.highBidder &&
    (forPos === state.highBidder || forPos === partnerOf(state.highBidder));
  if (!involved) { v.passedIds = []; v.returnedIds = []; }

  // No-peek: the held cards (and their ids) stay hidden from the bidder
  // until they have chosen their returns; only the count travels.
  v.pendingPass = { count: state.pendingPass.length };
  if (state.phase === 'returning' && state.rules.passPeek === 'no_peek' &&
      forPos === state.highBidder) {
    v.passedIds = [];
  }

  v.forPos = forPos; // lets a client recover its seat if 'welcome' was missed
  v.log = hostLogLines.slice(-14);

  // Names/flags for rendering (never peer ids or seat tokens)
  v.players = {};
  for (const p of POSITIONS) {
    const info = playerMap[p];
    v.players[p] = info ? { name: info.name, bot: !!info.bot, away: !!info.away } : null;
  }
  return v;
}

function sendError(pos, error) {
  if (playerMap[pos]?.bot) { console.warn('Bot error at', pos, error); return; }
  if (pos === myPos) { showToast(error); return; }
  sendConn(dataConns[pos], { type:'error', error });
}

// ── Bots ──────────────────────────────────────────────────────

function isBotSeat(pos) { return !!playerMap[pos]?.bot; }

/** Whose input does the current phase need? */
function currentActor(state) {
  switch (state.phase) {
    case 'bidding':      return state.currentBidder;
    case 'naming_trump': return state.highBidder;
    case 'passing':      return partnerOf(state.highBidder);
    case 'returning':    return state.highBidder;
    case 'playing':      return nextToPlay(state);
    default:             return null;
  }
}

/** After every state change, let a bot act if it's a bot's turn */
function maybeScheduleBot() {
  if (!isHost || !G) return;
  if (botTimer) { clearTimeout(botTimer); botTimer = null; }
  const ticket = ++botTicket;
  if (G.winner || animHold) return;

  if (G.phase === 'meld') {            // e.g. the last human waiting just dropped
    if (meldAllReady()) hostBeginPlay();
    return;
  }
  const actor = currentActor(G);
  if (!actor || !isBotSeat(actor)) return;

  const [lo, hi] = G.phase === 'playing' ? pace().botPlay : pace().botOther;
  let delay = lo + Math.random() * (hi - lo) + Math.max(0, dealHoldUntil - Date.now());
  // someone who just dropped gets a moment to come back before the stand-in acts
  const seat = playerMap[actor];
  if (seat.away && seat.awayAt && !dataConns[actor]) {
    delay = Math.max(delay, seat.awayAt + awayGraceMs - Date.now());
  }

  // Start the heavy thinking now, in slices, so it is done when the "think
  // time" is up and never stalls an animation frame
  const ready = botPrepare(G, actor).catch(e => console.warn('bot prepare failed', e));

  botTimer = setTimeout(async () => {
    botTimer = null;
    await ready;
    if (ticket !== botTicket || !G || animHold) return;   // superseded meanwhile
    if (currentActor(G) !== actor || !isBotSeat(actor)) { maybeScheduleBot(); return; }

    // If the bot's choice is somehow rejected, fall back to an action
    // that is legal by construction — a stuck bot must never freeze the game
    const sigOf = () => G ? [G.dealNum, G.phase, G.highBid, JSON.stringify(G.bids), G.currentTrick.length,
                             POSITIONS.map(p => G.hands[p].length).join(','), G.trump].join('|') : '';
    const before = sigOf();
    let act = null;
    try { act = botDecide(G, actor); } catch (e) { console.error('bot decision failed', e); }
    if (act) onHostReceive(act, actor);
    if (G && sigOf() === before) {
      console.warn('bot action rejected — using fallback', actor, act && act.action);
      const fb = botFallback(G, actor);
      if (fb) onHostReceive(fb, actor);
      if (G && sigOf() === before) broadcastGameState(); // give humans a live view anyway
    }
  }, delay);
}

// ── Client receive ────────────────────────────────────────────

function onClientReceive(msg) {
  switch (msg.type) {
    case 'welcome':
      onSeated(msg);
      break;

    case 'roster': {
      const before = myPos;
      const stillHere = new Set(POSITIONS.map(p => msg.playerMap && msg.playerMap[p] && msg.playerMap[p].peerId).filter(Boolean));
      for (const p of POSITIONS) {
        const next = (msg.playerMap && msg.playerMap[p]) || null;
        const old  = playerMap[p];
        // Someone removed or replaced: hang up on them now. A seat that is only
        // "away" keeps its call for a while — they are usually on their way back
        // (pictures follow the player, so a seat swap needs nothing here).
        if (old && old.peerId && !stillHere.has(old.peerId) && !(next && next.away)) detachVideo(p, old.peerId);
        playerMap[p] = next;
      }
      if (POSITIONS.includes(msg.yourPos)) myPos = msg.yourPos;
      updateLobbyList();
      if (myPos !== before && joined && !V) openGuestLobby(null);
      refreshAllVideos();
      // newcomers normally call us; if they can't (no camera), call them
      for (const p of POSITIONS) {
        const i = playerMap[p];
        if (i && !i.bot && p !== myPos && i.peerId) ensureVideoCall(i.peerId);
      }
      break;
    }

    case 'rules':
      showHostRules(msg.rules);
      break;

    case 'start_game':
      for (const p of POSITIONS) {
        if (msg.playerMap && p in msg.playerMap) playerMap[p] = msg.playerMap[p];
      }
      if (msg.state && POSITIONS.includes(msg.state.forPos)) myPos = msg.state.forPos;
      enterGame();
      applyGameState(msg.state, true);
      break;

    case 'game_state':
      if (!myPos && msg.state && POSITIONS.includes(msg.state.forPos)) myPos = msg.state.forPos;
      applyGameState(msg.state);
      break;

    case 'waiting':
      // a game is under way: the host has to let us in, however long that takes
      if (pendingJoin) { pendingJoin.hold(); onWaitingForHost(); }
      break;

    case 'replaced':
      onSeatReplaced();
      break;

    case 'closed':
      onTableClosed();
      break;

    case 'kicked':
      // Start from a clean page: nothing of this table (seats, the host's
      // locked rules, the camera) may leak into whatever is done next
      leaving = true;
      storeDel(sessionStorage, CLIENT_SAVE_KEY);
      storeSet(sessionStorage, FLASH_KEY, 'The host removed you from the table.');
      try { peer?.destroy(); } catch {}
      location.href = location.pathname;
      break;

    case 'error': {
      const text = String(msg.error || '').slice(0, 160);
      if (typeof movedOn !== 'undefined') movedOn = null;     // the move was refused: another may be made
      if (pendingJoin) {
        // the host answered our request for a seat with "no"
        joinRefusal = text || 'Could not join';
        if (!document.getElementById('game').classList.contains('active')) setStatus('join', '⚠ ' + joinRefusal);
        pendingJoin.resolve(false);
      } else if (document.getElementById('game').classList.contains('active')) {
        showToast(text);
      } else {
        setStatus('join', '⚠ ' + (text || 'Could not join'));
      }
      break;
    }
  }
}
