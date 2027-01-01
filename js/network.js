// ══════════════════════════════════════════
//  network.js — PeerJS transport + WebRTC video mesh
//
//  • PeerJS is vendored (js/vendor/peerjs.min.js) and loaded only
//    when a room is created or joined, so "Play vs Computer" works
//    with no network and no third-party script.
//  • Both ends of every data connection exchange heartbeats: a
//    closed tab, a crash or a sleeping laptop is noticed in seconds
//    even though WebRTC itself never reports it.
//  • A lost broker connection is repaired automatically.
// ══════════════════════════════════════════

let peer        = null;
let myPeerId    = null;
let localStream = null;
let mutedAudio  = false;
let mutedVideo  = false;

// Connection registry: seat -> DataConnection (host) / 'host' -> conn (clients)
const dataConns   = {};
// Video calls: peerId -> MediaConnection
const videoCalls  = {};
// Remote streams: peerId -> MediaStream. Keyed by peer, not by seat: seats
// are swapped, and a seat can be covered by the computer for a moment while
// its player's picture is still arriving.
const remoteStreams = {};

// Self-hosters and tests can point the app at another PeerServer / TURN setup
// by defining window.PINOCHLE_PEER = { host, port, path, secure, config } before load.
const PEER_OPTS = Object.assign({
  host: '0.peerjs.com', port: 443, path: '/', secure: true, debug: 0,
  config: { iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    // TURN relay fallback: without one, any pair of players where one is
    // behind a symmetric NAT / CGNAT (mobile hotspots, many ISPs) simply
    // never connects. Open Relay is a free public TURN service; it is only
    // used when a direct connection fails. For guaranteed capacity, swap in
    // your own coturn or a metered.ca account here.
    { urls: 'turn:openrelay.metered.ca:80',  username: 'openrelayproject', credential: 'openrelayproject' },
    { urls: 'turn:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' },
    { urls: 'turn:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' },
  ]}
}, (typeof window !== 'undefined' && window.PINOCHLE_PEER) || {});

const HEARTBEAT_MS = 3000;    // how often each side pings
const DROP_AFTER_MS = 12000;  // silence longer than this = connection lost

// The seat tiles render small, so capture small and cap hard:
// full-res defaults would push 1–2.5 Mbps per receiver (×3 in a 4-player
// mesh) for no visible gain. 320×240@15 capped at 300 kbps looks identical
// at tile size and cuts upload ~90%.
const MEDIA_CONSTRAINTS = {
  video: {
    width:  { ideal: 320 },
    height: { ideal: 240 },
    frameRate: { ideal: 15, max: 24 },
    facingMode: 'user',
  },
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
};
const MAX_VIDEO_BITRATE = 300_000; // bps per outgoing stream

// ── PeerJS lifecycle ──────────────────────────────────────────

let peerJsLoading = null;

/** Load the vendored PeerJS library on first use */
function loadPeerJS() {
  if (typeof Peer !== 'undefined') return Promise.resolve();
  if (!peerJsLoading) {
    peerJsLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'js/vendor/peerjs.min.js';
      s.onload = () => resolve();
      s.onerror = () => { peerJsLoading = null; reject(new Error('Could not load the networking library')); };
      document.head.appendChild(s);
    });
  }
  return peerJsLoading;
}

/** Create a Peer. With an id (host) the promise rejects with
 *  err.type === 'unavailable-id' if the id is taken. */
async function initPeer(id) {
  await loadPeerJS();
  return new Promise((resolve, reject) => {
    const p = id ? new Peer(id, PEER_OPTS) : new Peer(PEER_OPTS);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { p.destroy(); } catch {}
      reject(Object.assign(new Error('Timed out reaching the connection service'), { type: 'timeout' }));
    }, 15000);
    p.on('open', rid => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      myPeerId = rid;
      resolve(p);
    });
    p.on('error', err => {
      if (!settled) { settled = true; clearTimeout(timer); reject(err); return; }
      onPeerError(p, err);
    });
    // The broker socket dropped (wifi blip, laptop woke up): existing
    // WebRTC links keep working, but nobody new can reach us until we re-register.
    p.on('disconnected', () => {
      if (p !== peer || p.destroyed) return;
      let tries = 0;
      const again = () => {
        if (p !== peer || p.destroyed || !p.disconnected) return;
        try { p.reconnect(); } catch {}
        if (++tries < 40) setTimeout(again, Math.min(1500 * tries, 8000));
      };
      setTimeout(again, 1000);
    });
  });
}

/** Errors after the peer is open. 'peer-unavailable' names the peer we
 *  failed to reach — only a failure to reach the HOST matters to the
 *  session; a failed video call to another player must not end it. */
function onPeerError(p, err) {
  if (p !== peer) return;
  const type = err && err.type;
  if (type === 'peer-unavailable') {
    const msg = String((err && err.message) || '');
    if (typeof onHostUnreachable === 'function' && roomCode && msg.includes('pinochle-' + roomCode)) {
      onHostUnreachable();
    }
    return;
  }
  console.warn('peer error', type, err && err.message);
}

// ── Messaging ─────────────────────────────────────────────────

/** Send a JSON message to a connection */
function sendConn(conn, msg) {
  try { if (conn && conn.open !== false) conn.send(msg); } catch (e) { console.warn('send error', e); }
}

/** Client sends to host (host processes its own actions locally) */
function sendToHost(msg) {
  if (isHost) {
    onHostReceive(msg, myPos);
  } else {
    sendConn(dataConns['host'], msg);
  }
}

const connSeen = new WeakMap();   // conn -> time of last message

/** Route incoming data messages. On the host, conn._seat names the sender's
 *  seat (it is assigned by the host, never taken from the message). */
function wireDataConn(conn) {
  if (conn._wired) return;          // a joiner who waited to be let in is wired already
  conn._wired = true;
  connSeen.set(conn, Date.now());
  conn.on('data', msg => {
    if (!msg || typeof msg !== 'object') return;
    connSeen.set(conn, Date.now());
    if (msg.type === 'ping') { sendConn(conn, { type: 'pong' }); return; }
    if (msg.type === 'pong') return;
    try {
      if (isHost) {
        if (typeof msg.action === 'string' && conn._seat && dataConns[conn._seat] === conn) {
          // a seat the computer is covering may only ask for its chair back
          if (playerMap[conn._seat]?.bot && msg.action !== 'unbench') return;
          onHostReceive(msg, conn._seat);
        }
      } else if (typeof msg.type === 'string' && dataConns['host'] === conn) {
        onClientReceive(msg);
      }
    } catch (e) { console.error('message handling failed', e); }
  });
  conn.on('close', () => onConnClosed(conn));
  conn.on('error', e => console.warn('DataConn error:', e));
}

// ── Heartbeat ─────────────────────────────────────────────────

let heartbeatTimer = null;

function startHeartbeat() {
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(() => {
    const now = Date.now();
    // seated players, and (host) anyone still waiting to be let in
    const conns = Object.values(dataConns).concat(isHost ? [...knocks.values()].map(k => k.conn) : []);
    for (const conn of conns) {
      if (!conn) continue;
      sendConn(conn, { type: 'ping' });
      const seen = connSeen.get(conn) || now;
      if (now - seen > DROP_AFTER_MS) {
        // nothing heard for too long — treat it as gone
        connSeen.set(conn, now);
        try { conn.close(); } catch {}
        onConnClosed(conn);
      }
    }
  }, HEARTBEAT_MS);
}

// ── Local media ───────────────────────────────────────────────

/** Acquire camera + microphone (best effort, never blocks joining).
 *  Falls back to audio-only when the camera is missing or busy. */
let mediaGen = 0;            // moves on whenever the camera is told to stop
let mediaAsking = null;      // a request for the camera that has not been answered yet

async function startLocalMedia() {
  if (localStream || !navigator.mediaDevices) return;
  if (mediaAsking) {
    // one prompt at a time: wait for the open one, then see if it still applies
    // (this request too is void if the camera was told to stop while it waited)
    const asked = mediaGen;
    await mediaAsking;
    if (asked !== mediaGen) return;
    return startLocalMedia();
  }
  const gen = mediaGen;
  mediaAsking = (async () => {
    try {
      return await navigator.mediaDevices.getUserMedia(MEDIA_CONSTRAINTS);
    } catch (e) {
      console.warn('Camera unavailable, trying audio only:', e && e.name);
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: MEDIA_CONSTRAINTS.audio });
      } catch (e2) {
        console.warn('Media unavailable:', e2 && e2.name);
        return null;
      }
    }
  })();
  const stream = await mediaAsking;
  mediaAsking = null;
  if (!stream) return;
  if (gen !== mediaGen) {
    // the table was left (or the join failed) while the permission prompt was
    // open: the camera must not come on for a table we are not at
    stream.getTracks().forEach(t => { try { t.stop(); } catch {} });
    return;
  }
  localStream = stream;
  for (const t of localStream.getVideoTracks()) {
    try { t.contentHint = 'motion'; } catch {}
  }
  if (mutedAudio) localStream.getAudioTracks().forEach(t => t.enabled = false);
  if (mutedVideo) localStream.getVideoTracks().forEach(t => t.enabled = false);
  const hasVideo = localStream.getVideoTracks().length > 0;
  const vid = document.getElementById('local-video');
  if (vid && hasVideo) vid.srcObject = localStream;
  document.getElementById('local-video-wrap')?.classList.toggle('has-video', hasVideo);
  const preview = document.getElementById('lobby-preview');
  if (preview && hasVideo) preview.srcObject = localStream;
  document.getElementById('lobby-media').style.display = '';
  document.getElementById('lobby-media').classList.toggle('audio-only', !hasVideo);
  document.getElementById('lobby-media-note').textContent = hasVideo
    ? 'Your camera and microphone are shared with everyone at this table.'
    : 'No camera found — your microphone is shared with everyone at this table.';
  if (!hasVideo) document.getElementById('cam-btn')?.classList.add('off');
  document.getElementById('cam-controls').style.display = '';
  if (typeof onResize === 'function') onResize();     // the hand makes room for the buttons
  connectVideoMesh();
}

/** Turn the camera and microphone off for good (leaving, failed join) */
function stopLocalMedia() {
  mediaGen++;
  if (localStream) localStream.getTracks().forEach(t => { try { t.stop(); } catch {} });
  localStream = null;
  for (const id of Object.keys(videoCalls)) { try { videoCalls[id].close(); } catch {} delete videoCalls[id]; }
  sentStreamTo.clear();
  const lm = document.getElementById('lobby-media');
  if (lm) lm.style.display = 'none';
  const cc = document.getElementById('cam-controls');
  if (cc) cc.style.display = 'none';
  document.getElementById('local-video-wrap')?.classList.remove('has-video');
  if (typeof onResize === 'function') onResize();
}

/** Cap the outgoing video bitrate on a call (tiles are tiny — don't
 *  let WebRTC negotiate megabits). Safe no-op where unsupported. */
function tuneCall(call) {
  const pc = call.peerConnection;
  if (!pc || typeof pc.getSenders !== 'function') return;
  for (const sender of pc.getSenders()) {
    if (sender.track?.kind !== 'video') continue;
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) continue;   // not negotiated yet
      if (params.encodings[0].maxBitrate === MAX_VIDEO_BITRATE) continue;
      params.encodings[0].maxBitrate = MAX_VIDEO_BITRATE;
      params.degradationPreference = 'maintain-framerate';
      sender.setParameters(params).catch(() => {});
    } catch {}
  }
}

/** The cap can only be set once the call is negotiated — and a call to a
 *  player with no camera never fires 'stream' — so apply it when the
 *  connection comes up, with a few timed attempts as a backstop. */
function armTune(call) {
  const go = () => tuneCall(call);
  try { call.peerConnection?.addEventListener('connectionstatechange', go); } catch {}
  for (const ms of [800, 2500, 6000, 15000]) setTimeout(go, ms);
}

/** A remote picture arrived (or changed) for this peer */
function onRemoteStream(peerId, stream, call) {
  callRetries[peerId] = 0;
  remoteStreams[peerId] = stream;
  const pos = seatOfPeer(peerId);
  if (pos) attachVideo(pos, stream);
  tuneCall(call);
}

// ── Video mesh ────────────────────────────────────────────────
// The newest joiner calls every existing peer. A peer with no
// camera can't initiate (PeerJS calls need a stream), so existing
// peers also try the other direction after a grace period — a
// stream-less player then answers receive-only and still gets
// everyone's video. Late camera permission re-calls with a stream.

const sentStreamTo = new Set(); // peer ids that have received our stream
const callRetries  = {};        // peerId -> attempt count

function seatOfPeer(peerId) {
  for (const [pos, info] of Object.entries(playerMap)) {
    if (info && !info.bot && info.peerId === peerId) return pos;
  }
  return null;
}

function connectVideoMesh() {
  if (!peer || !localStream) return;
  for (const [pos, info] of Object.entries(playerMap)) {
    if (!info || info.bot || pos === myPos || !info.peerId) continue;
    if (sentStreamTo.has(info.peerId)) continue;
    callPeer(info.peerId, pos);
  }
}

/** If no call exists with this peer after `delay`, initiate one */
function ensureVideoCall(peerId, delay = 4000) {
  if (!peerId) return;
  setTimeout(() => {
    if (!peer || !localStream || sentStreamTo.has(peerId) || videoCalls[peerId]) return;
    const pos = seatOfPeer(peerId);
    if (pos) callPeer(peerId, pos);
  }, delay);
}

const CALL_SETUP_MS = 15000;    // how long a call may take to connect

/** Re-establish a media call if it drops mid-session (bounded retries) */
function wireCallLifecycle(call, peerId) {
  const onDrop = () => {
    if (call._dropHandled) return;
    call._dropHandled = true;
    if (videoCalls[peerId] === call) {
      delete videoCalls[peerId];
      sentStreamTo.delete(peerId);
      delete remoteStreams[peerId];
      refreshAllVideos();
    }
    if (!peer || !seatOfPeer(peerId)) return;
    callRetries[peerId] = (callRetries[peerId] || 0) + 1;
    if (callRetries[peerId] > 5) return;
    ensureVideoCall(peerId, 2500);
  };
  call.on('close', onDrop);
  call.on('error', onDrop);
  // A call that never connects (an answer lost on the way, a caller that was
  // turned down) fires no event at all: give it up after a while and try again.
  setTimeout(() => {
    if (call._dropHandled || videoCalls[peerId] !== call) return;
    const pc = call.peerConnection;
    const up = pc && (pc.connectionState === 'connected' ||
                      pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed');
    if (up) return;
    try { call.close(); } catch {}
    onDrop();
  }, CALL_SETUP_MS);
}

/** Register a call with a peer, closing any earlier one so streams never pile up */
function replaceCall(peerId, call) {
  const old = videoCalls[peerId];
  videoCalls[peerId] = call;
  if (old && old !== call) { old._dropHandled = true; try { old.close(); } catch {} }
}

/** Place a video call to a remote peer (requires a local stream) */
function callPeer(remotePeerId, remotePos) {
  if (!localStream || !peer || peer.destroyed) return;
  let call = null;
  // (asking to receive both kinds: a caller with only a microphone still
  // gets everyone else's picture)
  try {
    call = peer.call(remotePeerId, localStream,
      { constraints: { offerToReceiveAudio: true, offerToReceiveVideo: true } });
  } catch (e) { console.warn('call failed', e); }
  if (!call) return;
  call._outgoing = true;
  replaceCall(remotePeerId, call);
  sentStreamTo.add(remotePeerId);
  call.on('stream', stream => onRemoteStream(remotePeerId, stream, call));
  wireCallLifecycle(call, remotePeerId);
  armTune(call);
}

/** Answer an incoming video call — but only from a known room member.
 *  The seat comes from our own playerMap, never from caller metadata
 *  (peer ids are guessable on the public broker; don't stream the
 *  camera to strangers or let a caller claim someone else's seat). */
function answerCall(call, isRetry) {
  const fromPos = seatOfPeer(call.peer);
  if (!fromPos) {
    // The player_joined notice may still be in flight — check once more
    if (!isRetry) setTimeout(() => answerCall(call, true), 2000);
    else try { call.close(); } catch {}
    return;
  }
  // Both of us rang at the same moment: if each kept the other's call and
  // dropped its own, neither would be left. The lower id's call stands.
  const mine = videoCalls[call.peer];
  // (A call of ours that they have already answered is not "the same moment":
  // that is someone whose camera has just come on ringing back with a picture.)
  if (mine && mine._outgoing && !mine.open && myPeerId && myPeerId < call.peer) {
    call._dropHandled = true;
    try { call.close(); } catch {}
    return;
  }
  call.answer(localStream || undefined);
  if (localStream) sentStreamTo.add(call.peer);      // they have our picture: no need to ring back
  replaceCall(call.peer, call);
  call.on('stream', stream => onRemoteStream(call.peer, stream, call));
  wireCallLifecycle(call, call.peer);
  armTune(call);
}

/** Attach a remote MediaStream to the correct seat video element */
function attachVideo(absPos, stream) {
  const seat = document.getElementById('seat-' + absToDisplay(absPos));
  if (!seat) return;
  const wrap = seat.querySelector('.seat-video-wrap');
  const vid  = wrap.querySelector('video');
  if (!vid) return;
  vid.srcObject = stream;       // carries the audio even when there is no picture
  // the tile only appears for players who actually send video
  wrap.classList.toggle('has-video', stream.getVideoTracks().length > 0);
}

/** Re-attach every stream to the right tile (seats rotate when myPos is set
 *  or changes, and tiles are reused across players) */
function refreshAllVideos() {
  for (const disp of ['west', 'north', 'east']) {
    const wrap = document.querySelector(`#seat-${disp} .seat-video-wrap`);
    if (!wrap) continue;
    wrap.querySelector('video').srcObject = null;
    wrap.classList.remove('has-video');
  }
  for (const [pos, info] of Object.entries(playerMap)) {
    if (pos === myPos || !info || info.bot || !info.peerId) continue;
    const stream = remoteStreams[info.peerId];
    if (stream) attachVideo(pos, stream);
  }
  schedulePrune();
}

/** Calls and streams of peers who are no longer at the table are dropped —
 *  after a grace period, because a seat is briefly "away" while its player
 *  reconnects to a host that restarted, and their picture is still good. */
let pruneTimer = null;
function schedulePrune() {
  clearTimeout(pruneTimer);
  pruneTimer = setTimeout(() => {
    for (const peerId of new Set([...Object.keys(videoCalls), ...Object.keys(remoteStreams)])) {
      if (seatOfPeer(peerId)) continue;
      const call = videoCalls[peerId];
      if (call) { call._dropHandled = true; try { call.close(); } catch {} }
      delete videoCalls[peerId];
      delete remoteStreams[peerId];
      sentStreamTo.delete(peerId);
      delete callRetries[peerId];
    }
  }, 25000);
}

/** Drop a departed player's stream and restore the seat placeholder */
function detachVideo(absPos, peerId) {
  if (peerId) {
    const call = videoCalls[peerId];
    if (call) { call._dropHandled = true; try { call.close(); } catch {} }
    delete videoCalls[peerId];
    delete remoteStreams[peerId];
    sentStreamTo.delete(peerId);
    delete callRetries[peerId];
  }
  const wrap = document.querySelector(`#seat-${absToDisplay(absPos)} .seat-video-wrap`);
  if (!wrap) return;
  wrap.querySelector('video').srcObject = null;
  wrap.classList.remove('has-video');
}

function toggleMute() {
  mutedAudio = !mutedAudio;
  if (localStream) localStream.getAudioTracks().forEach(t => t.enabled = !mutedAudio);
  const btn = document.getElementById('mute-btn');
  btn.textContent = mutedAudio ? '🔇' : '🎤';
  btn.classList.toggle('off', mutedAudio);
  btn.setAttribute('aria-pressed', String(mutedAudio));
  btn.setAttribute('aria-label', mutedAudio ? 'Unmute microphone' : 'Mute microphone');
}

function toggleCam() {
  mutedVideo = !mutedVideo;
  if (localStream) localStream.getVideoTracks().forEach(t => t.enabled = !mutedVideo);
  const btn = document.getElementById('cam-btn');
  btn.textContent = mutedVideo ? '📵' : '📷';
  btn.classList.toggle('off', mutedVideo);
  btn.setAttribute('aria-pressed', String(mutedVideo));
  btn.setAttribute('aria-label', mutedVideo ? 'Turn camera on' : 'Turn camera off');
}
