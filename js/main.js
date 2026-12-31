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
const HOST_SAVE_MAX_AGE = 6 * 60 * 60 * 1000;

let lobbyBusy = false;   // guards double-clicks on Create / Join / Practice
let joined    = false;   // guest: the host has seated us
let leaving   = false;   // we are going away on purpose (no reconnect)
let pendingJoin = null;  // { resolve } while waiting for the host's welcome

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
  const s = String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 16);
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
  isHost = true;
  myPos  = 'south';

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
    const saved = storeGet(sessionStorage, CLIENT_SAVE_KEY);
    myToken = (saved && saved.room === roomCode && saved.token) || makeToken();
  }
  rememberName(myName);
  lobbyBusy = true;
  isHost = false;
  leaving = false;

  setStatus('join', rejoin ? `Rejoining table ${roomCode}…` : 'Connecting…');
  try {
    peer = await initPeer(null); // random id for guests
  } catch (e) {
    setStatus('join', 'Could not reach the connection service — check your internet and try again.');
    lobbyBusy = false;
    return;
  }
  peer.on('call', answerCall);
  document.querySelector('.solo-bar').style.display = 'none'; // no mode-mixing
  startHeartbeat();
  startLocalMedia();   // never blocks joining on the camera prompt

  const ok = await connectToHost(12000);
  if (!ok && !joined) {
    if (!document.getElementById('join-status').textContent.startsWith('⚠')) {
      setStatus('join', `⚠ No table found with code ${roomCode}. Check the code with your host.`);
    }
    resetLobbyConnection();
    storeDel(sessionStorage, CLIENT_SAVE_KEY);
    document.getElementById('rejoin-banner').style.display = 'none';
  }
}

/** Open a data connection to the host; resolves true once the host seats us */
function connectToHost(timeoutMs) {
  return new Promise(resolve => {
    if (pendingJoin) pendingJoin.resolve(false);
    let done = false;
    const finish = ok => { if (done) return; done = true; clearTimeout(timer); pendingJoin = null; resolve(ok); };
    const timer = setTimeout(() => finish(false), timeoutMs);
    pendingJoin = { resolve: finish };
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

/** Which seat does this joiner get? null = none available */
function seatForJoiner(name, token) {
  // 1. their own chair (refresh / reconnect), recognised by the private token
  if (token) {
    const mine = POSITIONS.find(p => p !== myPos && playerMap[p] && playerMap[p].token === token);
    if (mine) return mine;
  }
  // 2. lobby: first empty chair
  if (!G) return JOIN_ORDER.find(p => !playerMap[p]) || null;
  // 3. game under way: a chair whose player dropped (same name first)
  const away = POSITIONS.filter(p => playerMap[p] && playerMap[p].away);
  return away.find(p => playerMap[p].name === name) || away[0] || null;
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
    if (!pos) { reject(G ? 'That game is already under way and has no open seat' : 'That table is full'); return; }

    // replace whatever was on that chair (a stale connection, or the stand-in)
    const prev = playerMap[pos];
    const old  = dataConns[pos];
    if (old && old !== conn) { delete dataConns[pos]; try { old.close(); } catch {} }
    if (prev && prev.peerId && prev.peerId !== conn.peer) detachVideo(pos, prev.peerId);

    const returning = !!(prev && (prev.away || prev.token === token));
    playerMap[pos] = { name: returning ? prev.name : uniqueName(name, pos), peerId: conn.peer, token, bot: false };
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
      if (returning) hostLog(`${playerMap[pos].name} is back at the table`);
      sendConn(conn, { type:'start_game', playerMap: publicPlayerMap(), state: buildPlayerView(G, pos) });
      broadcastGameState();
    }
    // The joiner normally calls us; if they have no camera they can't,
    // so initiate from our side after a grace period
    ensureVideoCall(conn.peer);
  });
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
    if (!pos || dataConns[pos] !== conn) return;   // already replaced or handled
    delete dataConns[pos];
    const info = playerMap[pos];
    if (!info || info.bot) return;
    detachVideo(pos, info.peerId);

    if (G) {
      // a computer keeps the chair warm; the token lets its owner take it back
      playerMap[pos] = { name: info.name, token: info.token, bot: true, away: true };
      hostLog(`${info.name} lost connection — the computer plays on until they return`);
      for (const c of Object.values(dataConns)) sendConn(c, { type:'roster', playerMap: publicPlayerMap() });
      broadcastGameState();
    } else {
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
  if (leaving) return;
  if (joined) { reconnectToHost(); return; }
  if (pendingJoin) pendingJoin.resolve(false);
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
    if (!ok) await wait(2500);
  }
  reconnecting = false;
  if (ok || leaving) { hideReconnecting(); return; }
  showReconnecting('Could not get back to the table. The host may have closed the game.', true);
}

function showReconnecting(text, gaveUp) {
  const el = document.getElementById('reconnect-overlay');
  if (!el) return;
  document.getElementById('reconnect-text').textContent = text;
  document.getElementById('reconnect-retry').style.display = gaveUp ? 'inline-flex' : 'none';
  document.getElementById('reconnect-spinner').style.display = gaveUp ? 'none' : 'block';
  el.classList.add('visible');
}
function hideReconnecting() {
  document.getElementById('reconnect-overlay')?.classList.remove('visible');
}
function retryReconnect() { reconnectToHost(); }

/** Leave for good: forget the seat and go back to the lobby */
function leaveTable() {
  leaving = true;
  storeDel(sessionStorage, CLIENT_SAVE_KEY);
  if (isHost) storeDel(localStorage, HOST_SAVE_KEY);
  try { peer?.destroy(); } catch {}
  location.href = location.pathname;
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
  if (!s.G.rules || !s.G.hands || s.G.winner) return null;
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
    else if (!i.bot || i.away) playerMap[p] = { name: i.name, token: i.token, bot: true, away: true };
    else playerMap[p] = { name: i.name, bot: true };
  }
  hostResume(s);
  enterGame();
  applyGameState(buildPlayerView(G, myPos));
  maybeScheduleBot();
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
  const save = loadHostSave();
  if (save) {
    const sc = save.G.scores || { ns: 0, ew: 0 };
    document.getElementById('resume-text').textContent = save.solo
      ? `You have a practice game in progress (hand ${save.G.roundNum}, score ${sc.ns}–${sc.ew}).`
      : `You were hosting table ${save.room} (hand ${save.G.roundNum}, score ${sc.ns}–${sc.ew}). Your players will reconnect automatically.`;
    document.getElementById('resume-banner').style.display = 'flex';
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
  storeDel(sessionStorage, CLIENT_SAVE_KEY);
  document.getElementById('rejoin-banner').style.display = 'none';
  resetLobbyConnection();
  leaving = false;
  setStatus('join', '');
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
