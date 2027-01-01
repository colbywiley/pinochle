// ══════════════════════════════════════════
//  main.js — lobby, sessions and entry points
//
//  Sessions are built to survive real life:
//   • every guest holds a private seat token (sessionStorage), so a
//     refresh, a dropped connection or a sleeping laptop reconnects
//     to the same chair — a computer keeps it warm meanwhile;
//   • the host saves the game after every change (localStorage) and
//     can resume the same room after a refresh or crash; guests
//     reconnect to it automatically.
// ══════════════════════════════════════════

let isHost   = false;
let soloMode = false;   // practice vs computer (no network)
let myPos    = null;    // absolute position: south|west|north|east
let myName   = '';
let roomCode = '';
let myToken  = '';      // this tab's private seat token (guests)

// playerMap: pos -> { name, peerId?, bot?, away?, token? (host only) }
const playerMap = { south:null, west:null, north:null, east:null };

// Join order: 2nd human sits north (partner of host), then west, then east
const JOIN_ORDER = ['north','west','east'];
const BOT_NAMES  = ['Ace', 'Ruby', 'Jasper'];

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // no look-alikes (I L O 0 1)
const HOST_SAVE_KEY   = 'pinochle-host';
const CLIENT_SAVE_KEY = 'pinochle-client';
const FLASH_KEY = 'pinochle-flash';   // one message to show after a reload
const HOST_SAVE_MAX_AGE = 6 * 60 * 60 * 1000;

let lobbyBusy = false;   // guards double-clicks on Create / Join / Practice
let joined    = false;   // guest: the host has seated us
let leaving   = false;   // we are going away on purpose (no reconnect)
let pendingJoin = null;  // { resolve, hold } while waiting for the host's welcome
let joinAttempt = 0;     // bumped whenever a join is started or cancelled
let joinRefusal = '';    // why the host turned our last request down ('' = it did not)
let replacedElsewhere = false;   // guest: this seat was opened in another tab
let tableClosed = false;         // guest: the host ended the table (that message stays up)

// Host: joiners we do not recognise once a game is under way wait here until
// the host lets them in (id -> { conn, name, token })
const knocks = new Map();
let knockSeq = 0;
const turnedAway = new Set();    // tokens the host said no to (this game session)
const ASKED_KEY = 'pinochle-asked';   // guest: the identity this tab last asked a table with
// Host, lobby: the chair a guest was in when their connection closed, so a
// refresh puts them back where the host seated them (token -> seat)
const lobbySeatMemory = new Map();

// ── Small utilities ───────────────────────────────────────────

function randomChars(n, alphabet) {
  const buf = new Uint32Array(n);
  (window.crypto || window.msCrypto).getRandomValues(buf);
  let out = '';
  for (let i = 0; i < n; i++) out += alphabet[buf[i] % alphabet.length];
  return out;
}
const makeRoomCode = () => randomChars(5, CODE_ALPHABET);
const makeToken    = () => randomChars(20, 'abcdefghijklmnopqrstuvwxyz0123456789');

function cleanName(raw, fallback) {
  // no control characters, and none of the characters the table log uses
  // for seat placeholders ({south}, {plays|play}): a name is only ever text
  // (nor the invisible characters that reorder the text around them)
  const s = String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001f\u007f{}|\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 16);
  return s || fallback;
}

function storeGet(store, key) {
  try { return JSON.parse(store.getItem(key)); } catch { return null; }
}
function storeSet(store, key, value) {
  try { store.setItem(key, JSON.stringify(value)); } catch {}
}
function storeDel(store, key) {
  try { store.removeItem(key); } catch {}
}

function rememberName(name) { try { localStorage.setItem('pinochle-name', name); } catch {} }

/** playerMap as other players may see it (seat tokens never leave the host) */
function publicPlayerMap() {
  const out = {};
  for (const p of POSITIONS) {
    const i = playerMap[p];
    out[p] = i ? { name: i.name, peerId: i.bot ? undefined : i.peerId, bot: !!i.bot, away: !!i.away } : null;
  }
  return out;
}

function setStatus(panel, text) {
  const el = document.getElementById(panel + '-status');
  if (el) el.textContent = text || '';
}

// ── CREATE ROOM (host) ────────────────────────────────────────

async function createRoom() {
  if (lobbyBusy || peer || G) return;
  lobbyBusy = true;
  myName = cleanName(document.getElementById('host-name').value, 'Host');
  rememberName(myName);
  myName = uniqueName(myName, 'south');      // never the namesake of a computer player
  isHost = true;
  myPos  = 'south';
  document.getElementById('resume-banner').style.display = 'none';   // (it comes back if this fails)

  setStatus('create', 'Setting up your table…');
  for (let attempt = 0; attempt < 4 && !peer; attempt++) {
    roomCode = makeRoomCode();
    try {
      peer = await initPeer('pinochle-' + roomCode);
    } catch (e) {
      peer = null;
      if (e?.type !== 'unavailable-id' || attempt === 3) {
        setStatus('create', 'Could not reach the connection service — check your internet and try again.');
        isHost = false; myPos = null; lobbyBusy = false;
        offerResume();
        return;
      }
    }
  }

  playerMap['south'] = { name: myName, peerId: myPeerId };
  openHostLobby();
  startLocalMedia();
}

function openHostLobby() {
  const disp = document.getElementById('room-code-display');
  disp.textContent = roomCode;
  const copy = () => {
    const url = `${location.origin}${location.pathname}?room=${roomCode}`;
    const done = () => setStatus('create', 'Invite link copied — send it to your players.');
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(url).then(done, () => setStatus('create', url));
    else setStatus('create', url);
  };
  disp.onclick = copy;
  disp.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); copy(); } };
  document.getElementById('room-share').style.display = 'block';
  document.getElementById('create-form').style.display = 'none';
  document.getElementById('panel-join').classList.add('is-disabled');
  document.querySelector('.solo-bar').style.display = 'none'; // no mode-mixing
  document.getElementById('resume-banner').style.display = 'none';   // a new table was chosen instead
  setStatus('create', '');
  updateLobbyList();
  checkStartHint();

  peer.on('connection', onIncomingDataConn);
  peer.on('call', answerCall);
  startHeartbeat();
}

// ── JOIN ROOM (guest) ─────────────────────────────────────────

async function joinRoom(rejoin) {
  if (lobbyBusy || peer || G) return;
  if (rejoin) {
    myName = rejoin.name; roomCode = rejoin.room; myToken = rejoin.token;
  } else {
    myName   = cleanName(document.getElementById('join-name').value, 'Player');
    roomCode = document.getElementById('room-input').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!roomCode) { setStatus('join', 'Enter the room code your host shared.'); return; }
    // one identity per tab and table: a seat we held is ours again, and a
    // host who said no is not asked a second time by pressing Join again
    const saved = storeGet(sessionStorage, CLIENT_SAVE_KEY);
    const asked = storeGet(sessionStorage, ASKED_KEY);
    myToken = (saved && saved.room === roomCode && saved.token) ||
              (asked && asked.room === roomCode && asked.token) || makeToken();
    storeSet(sessionStorage, ASKED_KEY, { room: roomCode, token: myToken });
  }
  rememberName(myName);
  lobbyBusy = true;
  isHost = false;
  leaving = false;
  replacedElsewhere = false;
  const attempt = ++joinAttempt;
  document.getElementById('resume-banner').style.display = 'none';

  setStatus('join', rejoin ? `Rejoining table ${roomCode}…` : 'Connecting…');
  let p = null;
  try {
    p = await initPeer(null); // random id for guests
  } catch (e) {
    if (attempt !== joinAttempt) return;
    if (!rejoin) {
      setStatus('join', 'Could not reach the connection service — check your internet and try again.');
      lobbyBusy = false;
      offerResume();
      return;
    }
    // a rejoin: the seat is still ours, so fall through and keep trying below
  }
  if (attempt !== joinAttempt) { try { p?.destroy(); } catch {} return; }   // cancelled while connecting
  peer = p;
  if (peer) peer.on('call', answerCall);
  document.querySelector('.solo-bar').style.display = 'none'; // no mode-mixing
  startHeartbeat();
  startLocalMedia();   // never blocks joining on the camera prompt

  const ok = peer ? await connectToHost(12000) : false;
  if (attempt !== joinAttempt || ok || joined) return;
  if (rejoin && !joinRefusal) {
    // The host is not there right now — most likely refreshing. The seat is
    // still ours, so keep the token and keep trying instead of giving up.
    reconnectToHost();
    return;
  }
  if (!joinRefusal) setStatus('join', `⚠ No table found with code ${roomCode}. Check the code with your host.`);
  resetLobbyConnection();
  storeDel(sessionStorage, CLIENT_SAVE_KEY);
  document.getElementById('rejoin-banner').style.display = 'none';
  offerResume();
}

/** Guest: the host has been asked to let us into a game that is under way */
function onWaitingForHost() {
  const text = 'A game is under way at this table — waiting for the host to let you in…';
  if (reconnecting) { showReconnecting(text); return; }
  setStatus('join', text);
  // the same banner a rejoin uses gives them a way out
  document.getElementById('rejoin-text').textContent = `Asking to join table ${roomCode}…`;
  document.getElementById('rejoin-banner').style.display = 'flex';
}

/** Guest: the host has ended the table, so there is nothing to come back to */
function onTableClosed() {
  leaving = true;
  tableClosed = true;
  storeDel(sessionStorage, CLIENT_SAVE_KEY);
  storeDel(sessionStorage, ASKED_KEY);
  if (pendingJoin) pendingJoin.resolve(false);
  stopLocalMedia();
  showReconnecting('The host has closed this table.', true);
  const btn = document.getElementById('reconnect-retry');
  btn.textContent = 'Back to the lobby';
  btn.dataset.action = 'leaveTable';
}

/** Guest: this seat was just opened in another tab or window */
function onSeatReplaced() {
  replacedElsewhere = true;
  if (pendingJoin) pendingJoin.resolve(false);
  stopLocalMedia();      // this tab is no longer at the table: camera and microphone off
  showReconnecting('This seat was opened in another tab or window, so this one has stepped aside.', true);
  document.getElementById('reconnect-retry').textContent = 'Play here instead';
}

/** Open a data connection to the host; resolves true once the host seats us */
function connectToHost(timeoutMs) {
  return new Promise(resolve => {
    if (pendingJoin) pendingJoin.resolve(false);
    joinRefusal = '';
    let done = false;
    const finish = ok => { if (done) return; done = true; clearTimeout(timer); pendingJoin = null; resolve(ok); };
    const timer = setTimeout(() => finish(false), timeoutMs);
    // hold(): the host answered "wait" — stop the clock until it decides
    pendingJoin = { resolve: finish, hold: () => clearTimeout(timer) };
    let conn;
    try {
      conn = peer.connect('pinochle-' + roomCode, {
        metadata: { name: myName, token: myToken },
        reliable: true,
      });
    } catch (e) { finish(false); return; }
    if (!conn) { finish(false); return; }
    const old = dataConns['host'];
    dataConns['host'] = conn;
    if (old && old !== conn) { try { old.close(); } catch {} }
    // Wire the data handler immediately — a message can arrive before
    // our 'open' event fires, and it must not be lost
    wireDataConn(conn);
  });
}

/** PeerJS says the host's id is not registered (called from network.js) */
function onHostUnreachable() {
  if (pendingJoin) pendingJoin.resolve(false);
}

/** The host seated us (called when 'welcome' arrives) */
function onSeated(msg) {
  joined = true;
  myPos = msg.pos;
  for (const p of POSITIONS) playerMap[p] = (msg.playerMap && msg.playerMap[p]) || null;
  storeSet(sessionStorage, CLIENT_SAVE_KEY, { room: roomCode, token: myToken, name: myName });
  if (pendingJoin) pendingJoin.resolve(true);
  hideReconnecting();
  openGuestLobby(msg.rules);
  // a host who reloaded keeps its peer id but has lost our call: place it again
  const hostId = 'pinochle-' + roomCode;
  if (!msg.hasCall && (videoCalls[hostId] || sentStreamTo.has(hostId))) {
    const stale = videoCalls[hostId];
    if (stale) { stale._dropHandled = true; try { stale.close(); } catch {} delete videoCalls[hostId]; }
    sentStreamTo.delete(hostId);
    delete remoteStreams[hostId];
  }
  refreshAllVideos();
  connectVideoMesh();
}

function openGuestLobby(rules) {
  document.getElementById('rejoin-banner').style.display = 'none';
  document.getElementById('join-form').style.display = 'none';
  document.getElementById('guest-lobby').style.display = 'block';
  document.getElementById('panel-create').classList.add('is-disabled');
  showHostRules(rules);
  updateLobbyList();
  const partner = playerMap[partnerOf(myPos)];
  setStatus('join', partner
    ? `You're in! Your partner is ${partner.name}. Waiting for the host to deal…`
    : `You're in! Waiting for the host to deal…`);
}

/** Tear down a guest's lobby connection so Join can be retried */
function resetLobbyConnection() {
  const p = peer;
  peer = null; myPeerId = null; lobbyBusy = false; joined = false;
  document.querySelector('.solo-bar').style.display = '';     // back in the lobby: practice is on offer again
  if (pendingJoin) pendingJoin.resolve(false);
  for (const k of Object.keys(dataConns)) delete dataConns[k];
  stopLocalMedia();      // never leave the camera on for a table we are not at
  try { p?.destroy(); } catch {}
}

// ── INCOMING DATA CONNECTION (host only) ──────────────────────

/** Names at one table are distinct, so nobody can pass as someone else */
function uniqueName(name, forPos) {
  const taken = new Set(POSITIONS.filter(p => p !== forPos && playerMap[p]).map(p => playerMap[p].name.toLowerCase()));
  for (const b of BOT_NAMES) taken.add(b.toLowerCase());
  if (!taken.has(name.toLowerCase())) return name;
  for (let i = 2; i < 9; i++) {
    const candidate = `${name.slice(0, 14)} ${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return name.slice(0, 12) + ' ' + randomChars(3, 'abcdefghjkmnpqrstuvwxyz');
}

/** Which seat may this joiner sit in without asking anyone? null = none.
 *  A chair that belongs to someone is only ever handed back to the holder
 *  of its private token — a name proves nothing. */
function seatForJoiner(name, token) {
  // 1. their own chair (refresh / reconnect)
  if (token) {
    const mine = POSITIONS.find(p => p !== myPos && playerMap[p] && playerMap[p].token === token);
    if (mine) return mine;
  }
  // 2. a game is under way: everyone else has to be let in by the host
  if (G) return null;
  // 3. lobby: the chair they were in before a refresh, else the first empty one
  const back = token && lobbySeatMemory.get(token);
  if (back && !playerMap[back]) return back;
  return JOIN_ORDER.find(p => !playerMap[p]) || null;
}

/** Chairs the host could give a newcomer mid-game: held by the computer,
 *  with nobody connected to them */
function openSeatsForNewcomer() {
  return POSITIONS.filter(p => p !== myPos && playerMap[p] && playerMap[p].bot && !dataConns[p]);
}

function onIncomingDataConn(conn) {
  conn.on('open', () => {
    // Delay the close so the rejection message actually gets delivered
    const reject = err => { sendConn(conn, { type:'error', error: err }); setTimeout(() => { try { conn.close(); } catch {} }, 800); };
    if (soloMode) { reject('This table is a practice game'); return; }
    const meta  = conn.metadata || {};
    const name  = cleanName(meta.name, 'Player');
    const token = typeof meta.token === 'string' ? meta.token.slice(0, 64) : '';

    const pos = seatForJoiner(name, token);
    if (pos) { seatGuest(conn, pos, name, token); return; }
    if (!G) { reject('That table is full'); return; }

    // Game under way and we do not know this player. They get nothing —
    // no seat, no cards — unless the host decides to seat them.
    if (G.winner || !openSeatsForNewcomer().length) { reject('That game is already under way and has no open seat'); return; }
    if (turnedAway.has(token)) { reject('The host did not let you in'); return; }   // the host is not asked twice
    if (knocks.size >= 4) { reject('The table is busy — try again in a moment'); return; }
    const id = String(++knockSeq);
    knocks.set(id, { conn, name, token });
    wireDataConn(conn);   // answers their pings; with no seat nothing else is accepted (and a close is noticed)
    sendConn(conn, { type:'waiting' });
    renderKnocks();
  });
}

/** Host: answer someone waiting to be let in. arg is "<knock id>:<seat>" or "<knock id>:no" */
function answerKnock(arg) {
  if (!isHost) return;
  const [id, pos] = String(arg || '').split(':');
  const k = knocks.get(id);
  if (!k) return;
  if (pos === 'no' || !G || G.winner) {
    knocks.delete(id);
    if (pos === 'no' && k.token) { if (turnedAway.size > 60) turnedAway.clear(); turnedAway.add(k.token); }
    sendConn(k.conn, { type:'error', error: 'The host did not let you in' });
    setTimeout(() => { try { k.conn.close(); } catch {} }, 800);
  } else if (openSeatsForNewcomer().includes(pos)) {
    knocks.delete(id);
    seatGuest(k.conn, pos, k.name, k.token);
  }
  renderKnocks();
}

/** Host: show who is waiting to be let in, with the chairs they could take.
 *  When no chair is left for them, they are told so instead of left waiting. */
function renderKnocks() {
  const bar = document.getElementById('knock-bar');
  if (!bar) return;
  if (!knocks.size && !bar.firstChild) return;
  const seats = isHost && G && !G.winner ? openSeatsForNewcomer() : [];
  if (!seats.length) {
    for (const k of knocks.values()) {
      sendConn(k.conn, { type:'error', error: 'That game is already under way and has no open seat' });
      setTimeout(() => { try { k.conn.close(); } catch {} }, 800);
    }
    knocks.clear();
  }
  // Only rebuild when it would look different: the table state goes out
  // several times a second, and a button must not vanish under a finger.
  const sig = JSON.stringify([[...knocks].map(([id, k]) => [id, k.name]),
                              seats.map(p => [p, playerMap[p].name, !!playerMap[p].away])]);
  if (bar.firstChild && bar.dataset.sig === sig) return;
  bar.dataset.sig = sig;
  const had = bar.querySelectorAll('.knock').length;
  const focused = bar.contains(document.activeElement) ? document.activeElement.dataset.arg : null;
  bar.textContent = '';
  if (knocks.size) {
    if (!had) bar.classList.add('collapsed');     // (only small screens act on this: see style.css)
    const t = document.createElement('button');
    t.type = 'button'; t.className = 'btn btn-sm knock-toggle';
    t.textContent = knocks.size === 1 ? '1 player is asking to join' : `${knocks.size} players are asking to join`;
    t.dataset.action = 'toggleKnocks'; t.dataset.arg = 'toggle';
    t.setAttribute('aria-expanded', String(!bar.classList.contains('collapsed')));
    bar.appendChild(t);
  }
  for (const [id, k] of knocks) {
    const row = document.createElement('div');
    row.className = 'knock';
    const text = document.createElement('span');
    text.className = 'knock-text';
    text.textContent = `${k.name} is asking to join. Seat them in place of:`;
    const btns = document.createElement('span');
    btns.className = 'knock-actions';
    for (const pos of seats) {
      const info = playerMap[pos];
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'btn btn-sm';
      b.textContent = (info.away ? `${info.name} (away)` : `${info.name} (computer)`) +
                      (pos === partnerOf(myPos) ? ' · your partner' : '');
      b.dataset.action = 'answerKnock'; b.dataset.arg = `${id}:${pos}`;
      btns.appendChild(b);
    }
    const no = document.createElement('button');
    no.type = 'button'; no.className = 'btn btn-sm btn-outline';
    no.textContent = 'Turn away';
    no.dataset.action = 'answerKnock'; no.dataset.arg = `${id}:no`;
    btns.appendChild(no);
    row.append(text, btns);
    bar.appendChild(row);
  }
  bar.classList.toggle('visible', knocks.size > 0);
  if (focused) [...bar.querySelectorAll('button')].find(b => b.dataset.arg === focused)?.focus({ preventScroll: true });
  if (knocks.size > had) playSound('turn');
}

/** Host (small screens): open or fold the list of people waiting */
function toggleKnocks() {
  const bar = document.getElementById('knock-bar');
  const folded = bar.classList.toggle('collapsed');
  bar.querySelector('.knock-toggle')?.setAttribute('aria-expanded', String(!folded));
}

/** Host: put a guest on a chair and tell everyone */
function seatGuest(conn, pos, name, token) {
  // replace whatever was on that chair (a stale connection, or the stand-in)
  const prev = playerMap[pos];
  const old  = dataConns[pos];
  if (old && old !== conn) {
    delete dataConns[pos];
    // the same seat opened somewhere else (a duplicated tab): tell the old
    // page to step aside, or the two would take the chair from each other forever
    sendConn(old, { type:'replaced' });
    setTimeout(() => { try { old.close(); } catch {} }, 500);
  }
  if (prev && prev.peerId && prev.peerId !== conn.peer) detachVideo(pos, prev.peerId);

  const returning = !!(prev && prev.token && prev.token === token);
  const shown = returning ? prev.name : uniqueName(name, pos);
  playerMap[pos] = { name: shown, peerId: conn.peer, token, bot: false };
  lobbySeatMemory.delete(token);
  conn._seat = pos;
  dataConns[pos] = conn;
  wireDataConn(conn);

  sendConn(conn, { type:'welcome', pos, room: roomCode, playerMap: publicPlayerMap(),
                   rules: G ? G.rules : readHouseRules(), started: !!G,
                   hasCall: !!videoCalls[conn.peer] });
  for (const [p, c] of Object.entries(dataConns)) {
    if (p !== pos) sendConn(c, { type:'roster', playerMap: publicPlayerMap() });
  }
  updateLobbyList();
  checkStartHint();

  if (G) {
    // drop them straight into the running game
    hostLog(returning || !prev || prev.name === shown ? `${shown} is back at the table`
                                                      : `${shown} takes ${prev.name}'s seat`);
    sendConn(conn, { type:'start_game', playerMap: publicPlayerMap(), state: buildPlayerView(G, pos) });
    broadcastGameState();
  }
  // The joiner normally calls us; if they have no camera they can't,
  // so initiate from our side after a grace period
  ensureVideoCall(conn.peer);
}

/** Host: remove a guest from the lobby */
function kickSeat(pos) {
  if (!isHost || G || pos === myPos || !playerMap[pos]) return;
  const conn = dataConns[pos];
  const info = playerMap[pos];
  delete dataConns[pos];
  playerMap[pos] = null;
  detachVideo(pos, info.peerId);
  if (conn) { sendConn(conn, { type:'kicked' }); setTimeout(() => { try { conn.close(); } catch {} }, 500); }
  for (const c of Object.values(dataConns)) sendConn(c, { type:'roster', playerMap: publicPlayerMap() });
  updateLobbyList();
  checkStartHint();
}

/** Host: swap two guest seats in the lobby (lets the host choose partners) */
let swapPick = null;
function pickSeatForSwap(pos) {
  if (!isHost || G || pos === myPos) return;
  if (!swapPick) { swapPick = pos; updateLobbyList(); return; }
  const a = swapPick, b = pos;
  swapPick = null;
  if (a !== b) {
    [playerMap[a], playerMap[b]] = [playerMap[b], playerMap[a]];
    [dataConns[a], dataConns[b]] = [dataConns[b], dataConns[a]];
    for (const p of [a, b]) {
      if (dataConns[p]) dataConns[p]._seat = p; else delete dataConns[p];
    }
    for (const [p, c] of Object.entries(dataConns)) {
      sendConn(c, { type:'roster', playerMap: publicPlayerMap(), yourPos: p });
    }
    refreshAllVideos();
  }
  updateLobbyList();
}

// ── DISCONNECTS ───────────────────────────────────────────────

function onConnClosed(conn) {
  if (isHost) {
    const pos = conn._seat;
    if (!pos) {                                    // never seated: maybe waiting to be let in
      for (const [id, k] of knocks) if (k.conn === conn) knocks.delete(id);
      renderKnocks();
      return;
    }
    if (dataConns[pos] !== conn) return;           // already replaced or handled
    delete dataConns[pos];
    const info = playerMap[pos];
    if (!info || info.bot) return;
    detachVideo(pos, info.peerId);

    if (G) {
      // a computer keeps the chair warm; the token lets its owner take it back
      // (someone who said they were leaving is not waited for)
      playerMap[pos] = { name: info.name, token: info.token, bot: true, away: true,
                         awayAt: conn._left ? 0 : Date.now() };
      hostLog(conn._left ? `${info.name} left the table — the computer plays on`
                         : `${info.name} lost connection — the computer steps in until they return`);
      for (const c of Object.values(dataConns)) sendConn(c, { type:'roster', playerMap: publicPlayerMap() });
      broadcastGameState();
    } else {
      if (info.token) {
        if (lobbySeatMemory.size > 16) lobbySeatMemory.clear();
        lobbySeatMemory.set(info.token, pos);   // a refresh gets the same chair back
      }
      playerMap[pos] = null;
      for (const c of Object.values(dataConns)) sendConn(c, { type:'roster', playerMap: publicPlayerMap() });
      updateLobbyList();
      checkStartHint();
    }
    return;
  }

  // guest: our link to the host went away
  if (dataConns['host'] !== conn) return;
  delete dataConns['host'];
  if (pendingJoin) pendingJoin.resolve(false);   // an attempt riding on this connection is over
  if (leaving || replacedElsewhere) return;
  if (joined && !joinRefusal) reconnectToHost();   // (a host who said no is not asked again)
}

let reconnecting = false;

/** Guest: keep trying to get back to our seat (the host may be refreshing) */
async function reconnectToHost() {
  if (reconnecting || leaving) return;
  reconnecting = true;
  showReconnecting('Connection to the table was lost. Reconnecting…');
  const started = Date.now();
  let ok = false;
  while (!leaving && !ok && Date.now() - started < 4 * 60 * 1000) {
    try {
      if (!peer || peer.destroyed) { peer = null; peer = await initPeer(null); peer.on('call', answerCall); }
      else if (peer.disconnected) { try { peer.reconnect(); } catch {} await wait(1500); }
      ok = await connectToHost(7000);
    } catch (e) { ok = false; }
    if (ok || joinRefusal || replacedElsewhere) break;
    await wait(2500);
  }
  reconnecting = false;
  if (tableClosed) return;                       // "The host has closed this table" stays on screen
  if (ok || leaving) { hideReconnecting(); return; }
  if (replacedElsewhere) return;                 // that message is already on screen
  showReconnecting(joinRefusal ? `Could not get back to the table: ${joinRefusal}.`
                               : 'Could not get back to the table. The host may have closed the game.', true);
}

function showReconnecting(text, gaveUp) {
  const el = document.getElementById('reconnect-overlay');
  if (!el) return;
  document.getElementById('reconnect-text').textContent = text;
  const retry = document.getElementById('reconnect-retry');
  retry.style.display = gaveUp ? 'inline-flex' : 'none';
  retry.textContent = 'Try again';
  retry.dataset.action = 'retryReconnect';
  document.getElementById('reconnect-spinner').style.display = gaveUp ? 'none' : 'block';
  el.classList.add('visible');
}
function hideReconnecting() {
  document.getElementById('reconnect-overlay')?.classList.remove('visible');
}
function retryReconnect() {
  replacedElsewhere = false;
  startLocalMedia();     // (a no-op unless this tab had stepped aside)
  reconnectToHost();
}

/** Leave for good: forget the seat and go back to the lobby */
function leaveTable() {
  const guests = isHost && !soloMode ? Object.values(dataConns).concat([...knocks.values()].map(k => k.conn)) : [];
  // the host leaving ends the table for everyone at it: make sure that is meant
  if (guests.length && G && !G.winner && !window.confirm('Leaving closes this table for everyone. Leave?')) return;
  leaving = true;
  storeDel(sessionStorage, CLIENT_SAVE_KEY);
  storeDel(sessionStorage, ASKED_KEY);
  // only a game that is actually running here is given up; backing out of a
  // lobby or the practice panel leaves any saved table resumable
  if (isHost && G) storeDel(localStorage, HOST_SAVE_KEY);
  const go = () => { try { peer?.destroy(); } catch {} location.href = location.pathname; };
  if (!isHost && dataConns['host']) {
    // tell the host we mean it, so nobody waits for us to come back
    sendConn(dataConns['host'], { action: 'leave' });
    setTimeout(go, 150);
  } else if (guests.length) {
    // tell the guests the table is gone, so nobody sits waiting for it to come back
    for (const c of guests) sendConn(c, { type: 'closed' });
    setTimeout(go, 300);
  } else go();
}

// ── HOUSE RULES ───────────────────────────────────────────────

const RULE_FIELDS = ['goal','minBid','stickDealer','passCount','passPeek',
                     'playRules','lastTrickBonus','needTrickToScore','pace'];

/** Read the House Rules form into a rules object (numbers/bools coerced) */
function readHouseRules() {
  const r = {};
  for (const f of RULE_FIELDS) {
    const el = document.getElementById('hr-' + f);
    if (!el) continue;
    let v = el.value;
    if (/^\d+$/.test(v)) v = parseInt(v, 10);
    else if (v === 'true') v = true;
    else if (v === 'false') v = false;
    r[f] = v;
  }
  return normalizeRules(r);
}

function writeHouseRules(rules) {
  const r = normalizeRules(rules);
  for (const f of RULE_FIELDS) {
    const el = document.getElementById('hr-' + f);
    if (el) el.value = String(r[f]);
  }
}

/** The host changed a rule: remember it and tell the guests */
function onHouseRulesChanged() {
  const rules = readHouseRules();
  storeSet(localStorage, 'pinochle-rules', rules);
  if (isHost && !G) {
    for (const c of Object.values(dataConns)) sendConn(c, { type:'rules', rules });
  }
}

/** Guests see the host's rules, read-only */
function showHostRules(rules) {
  if (!rules) return;
  writeHouseRules(rules);
  for (const f of RULE_FIELDS) {
    const el = document.getElementById('hr-' + f);
    if (el) el.disabled = true;
  }
  const note = document.getElementById('house-rules-note');
  if (note) note.textContent = 'set by your host';
  document.getElementById('house-rules').open = true;
}

// ── START / RESUME (host) ─────────────────────────────────────

function beginGame() {
  // Fill empty seats with computer players
  let b = 0;
  for (const p of POSITIONS) {
    if (!playerMap[p]) playerMap[p] = { name: BOT_NAMES[b++ % BOT_NAMES.length], bot: true };
  }
  lobbySeatMemory.clear();
  hostStartNewGame(readHouseRules());
  for (const [pos, conn] of Object.entries(dataConns)) {
    sendConn(conn, { type:'start_game', playerMap: publicPlayerMap(), state: buildPlayerView(G, pos) });
  }
  enterGame();
  applyGameState(buildPlayerView(G, myPos));
  saveHostState();          // resumable from the very first deal
  maybeScheduleBot();
}

function hostStartGame() {
  if (!isHost || G) return;
  beginGame();
}

function startPracticeSetup() {
  if (lobbyBusy || peer || G) return; // never mix practice with a live network session
  soloMode = true;
  isHost   = true;
  myPos    = 'south';
  myName   = cleanName(document.getElementById('host-name').value ||
                       document.getElementById('join-name').value, 'You');
  if (myName !== 'You') rememberName(myName);

  playerMap['south'] = { name: myName };
  playerMap['west']  = { name: BOT_NAMES[0], bot: true };
  playerMap['north'] = { name: BOT_NAMES[1], bot: true };
  playerMap['east']  = { name: BOT_NAMES[2], bot: true };

  document.getElementById('solo-start-panel').style.display = 'flex';
  document.querySelector('.lobby-panels').style.display     = 'none';
  document.querySelector('.solo-bar').style.display         = 'none';
  document.getElementById('resume-banner').style.display    = 'none';
}

function startPracticeGame() {
  if (G) return;
  beginGame();
}

/** Host: write the whole table to localStorage so a refresh can resume it */
let saveTimer = null;
function saveHostState() {
  if (!isHost || !G) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushHostSave, 250);
}
function flushHostSave() {
  clearTimeout(saveTimer); saveTimer = null;
  if (!isHost || !G || leaving) return;
  const players = {};
  for (const p of POSITIONS) {
    const i = playerMap[p];
    players[p] = i ? { name: i.name, bot: !!i.bot, away: !!i.away, token: i.token || '' } : null;
  }
  storeSet(localStorage, HOST_SAVE_KEY, {
    savedAt: Date.now(), room: roomCode, solo: soloMode, name: myName,
    players, G, log: hostLogLines, logSeq,
  });
}

function loadHostSave() {
  const s = storeGet(localStorage, HOST_SAVE_KEY);
  if (!s || !s.G || !s.players || Date.now() - (s.savedAt || 0) > HOST_SAVE_MAX_AGE) return null;
  // (a finished practice game is not worth resuming; a finished table still
  // has its players, who are waiting for the host to deal again)
  if (!s.G.rules || !s.G.hands || (s.G.winner && s.solo)) return null;
  return s;
}

/** Host: pick a saved game back up (same room code, same scores, same hands) */
async function resumeHostGame() {
  const s = loadHostSave();
  if (!s || lobbyBusy || peer || G) return;
  lobbyBusy = true;
  isHost = true; myPos = 'south'; myName = s.name || 'Host';
  soloMode = !!s.solo; roomCode = s.room || '';
  setStatus('resume', 'Resuming…');

  if (!soloMode) {
    // the broker may hold our old id for a few seconds after a refresh
    for (let attempt = 0; attempt < 8 && !peer; attempt++) {
      try { peer = await initPeer('pinochle-' + roomCode); }
      catch (e) {
        peer = null;
        if (e?.type !== 'unavailable-id') break;
        await wait(1500);
      }
    }
    if (!peer) {
      setStatus('resume', 'Could not reopen the table — the room code is still held. Try again in a moment.');
      lobbyBusy = false; isHost = false; myPos = null;
      return;
    }
    peer.on('connection', onIncomingDataConn);
    peer.on('call', answerCall);
    startHeartbeat();
    startLocalMedia();
  }

  for (const p of POSITIONS) {
    const i = s.players[p];
    if (!i) { playerMap[p] = null; continue; }
    if (p === myPos) playerMap[p] = { name: i.name, peerId: myPeerId };
    // every guest starts as an absent player whose chair a computer holds
    else if (!i.bot || i.away) playerMap[p] = { name: i.name, token: i.token, bot: true, away: true, awayAt: Date.now() };
    else playerMap[p] = { name: i.name, bot: true };
  }
  hostResume(s);
  enterGame();
  applyGameState(buildPlayerView(G, myPos));
  maybeScheduleBot();
}

/** Lobby: offer to pick a saved table back up (when there is one and we are free to) */
function offerResume() {
  const banner = document.getElementById('resume-banner');
  const save = (lobbyBusy || peer || G || soloMode) ? null : loadHostSave();
  if (!save) { banner.style.display = 'none'; return; }
  const sc = save.G.scores || { ns: 0, ew: 0 };
  document.getElementById('resume-text').textContent = save.solo
    ? `You have a practice game in progress (hand ${save.G.roundNum}, score ${sc.ns}–${sc.ew}).`
    : `You were hosting table ${save.room} (hand ${save.G.roundNum}, score ${sc.ns}–${sc.ew}). Your players will reconnect automatically.`;
  banner.style.display = 'flex';
}

function discardHostSave() {
  storeDel(localStorage, HOST_SAVE_KEY);
  document.getElementById('resume-banner').style.display = 'none';
}

// ── ENTER GAME ────────────────────────────────────────────────

function enterGame() {
  document.getElementById('lobby').style.display = 'none';
  document.getElementById('game').classList.add('active');
  document.body.classList.toggle('solo', soloMode);
  initAnimLayer();
  refreshAllVideos();
}

// ── LOBBY RENDERING ───────────────────────────────────────────

function updateLobbyList() {
  for (const id of ['lobby-players-list', 'guest-players-list']) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.textContent = '';
    for (const p of POSITIONS) {
      const info = playerMap[p];
      const slot = document.createElement('div');
      slot.className = 'lobby-player-slot' + (info ? '' : ' empty') +
                       (p === myPos ? ' me' : '') + (swapPick === p ? ' picked' : '');
      const team = document.createElement('span');
      team.className = 'slot-pos';
      team.textContent = teamOf(p) === 'ns' ? 'Team A' : 'Team B';
      const name = document.createElement('span');
      name.className = 'slot-name';
      name.textContent = info ? info.name + (p === myPos ? ' (you)' : '') : 'Computer';
      slot.append(team, name);
      if (isHost && !G && info && p !== myPos && id === 'lobby-players-list') {
        const swap = document.createElement('button');
        swap.type = 'button'; swap.className = 'slot-btn'; swap.textContent = '⇄';
        swap.title = 'Swap this seat with another'; swap.setAttribute('aria-label', `Swap ${info.name}'s seat`);
        swap.onclick = () => pickSeatForSwap(p);
        const kick = document.createElement('button');
        kick.type = 'button'; kick.className = 'slot-btn'; kick.textContent = '✕';
        kick.title = 'Remove from the table'; kick.setAttribute('aria-label', `Remove ${info.name}`);
        kick.onclick = () => kickSeat(p);
        slot.append(swap, kick);
      } else if (isHost && !G && !info && swapPick && id === 'lobby-players-list') {
        const here = document.createElement('button');
        here.type = 'button'; here.className = 'slot-btn'; here.textContent = 'move here';
        here.onclick = () => pickSeatForSwap(p);
        slot.append(here);
      }
      el.appendChild(slot);
    }
  }
}

function checkStartHint() {
  const filled = POSITIONS.filter(p => playerMap[p] !== null).length;
  const btn    = document.getElementById('start-btn');
  const hint   = document.getElementById('start-hint');
  if (!btn) return;
  btn.style.display = 'block';
  if (hint) {
    hint.style.display = 'block';
    hint.textContent = filled === 4
      ? 'All four seats filled — ready to play!'
      : `${filled} of 4 seated — the computer plays any empty seat. Team A sits across from Team A.`;
    hint.classList.toggle('ready', filled === 4);
  }
}

// ── PAGE LOAD ─────────────────────────────────────────────────

window.addEventListener('load', () => {
  applyPrefs();
  // Web fonts load without blocking first paint (the page works with fallbacks)
  const font = document.createElement('link');
  font.rel = 'stylesheet';
  font.href = 'https://fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@0,9..144,500;0,9..144,600;0,9..144,700;0,9..144,900;1,9..144,500&family=Outfit:wght@300;400;500;600;700&display=swap';
  document.head.appendChild(font);

  const savedRules = storeGet(localStorage, 'pinochle-rules');
  if (savedRules) writeHouseRules(savedRules);
  for (const f of RULE_FIELDS) {
    document.getElementById('hr-' + f)?.addEventListener('change', onHouseRulesChanged);
  }

  let lastName = '';
  try { lastName = localStorage.getItem('pinochle-name') || ''; } catch {}
  if (lastName) {
    document.getElementById('host-name').value = lastName;
    document.getElementById('join-name').value = lastName;
  }

  // Enter submits the form you are typing in
  const onEnter = (id, fn) => document.getElementById(id)?.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); fn(); }
  });
  onEnter('host-name', createRoom);
  onEnter('join-name', () => joinRoom());
  onEnter('room-input', () => joinRoom());

  // ?room= invite links lead with the join form
  const roomParam = new URLSearchParams(location.search).get('room');
  if (roomParam) {
    const code = roomParam.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    document.getElementById('room-input').value = code;
    document.getElementById('lobby').classList.add('invited');
    const nameInput = document.getElementById('join-name');
    (nameInput.value ? document.getElementById('join-btn') : nameInput).focus();
  }

  // A host who refreshed can pick the same table back up
  offerResume();

  // one-off message left by the page we came from (e.g. removed by the host)
  const flash = storeGet(sessionStorage, FLASH_KEY);
  if (flash) {
    storeDel(sessionStorage, FLASH_KEY);
    setStatus('join', '⚠ ' + String(flash).slice(0, 160));
  }

  // A guest who refreshed goes straight back to their chair
  const seat = storeGet(sessionStorage, CLIENT_SAVE_KEY);
  if (seat && seat.room && seat.token && (!roomParam || roomParam.toUpperCase() === seat.room)) {
    document.getElementById('rejoin-text').textContent = `Rejoining table ${seat.room} as ${seat.name}…`;
    document.getElementById('rejoin-banner').style.display = 'flex';
    document.getElementById('room-input').value = seat.room;
    joinRoom({ room: seat.room, token: seat.token, name: seat.name });
  }
});

/** Cancel an automatic rejoin and forget the seat */
function cancelRejoin() {
  leaving = true;
  joinAttempt++;             // a join still waiting for its peer must not carry on
  storeDel(sessionStorage, CLIENT_SAVE_KEY);
  storeDel(sessionStorage, ASKED_KEY);
  document.getElementById('rejoin-banner').style.display = 'none';
  resetLobbyConnection();
  leaving = false;
  setStatus('join', '');
  offerResume();
}

// Never lose the last move to a refresh: write the pending save on the way out
window.addEventListener('pagehide', () => flushHostSave());

// Hosting a live table: warn before a refresh/close strands the guests
window.addEventListener('beforeunload', e => {
  if (isHost && !soloMode && G && !G.winner && !leaving && Object.keys(dataConns).length) {
    e.preventDefault();
    e.returnValue = '';
  }
});
