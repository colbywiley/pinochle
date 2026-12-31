// Test-only stand-in for PeerJS, served in place of js/vendor/peerjs.min.js.
// Pages of one browser context find each other over a BroadcastChannel, so a
// real host + guests table can run inside Playwright with no network at all.
//
// Test hooks (window.__peerStub):
//   blackhole = true   nothing is sent and nothing arrives — a silent drop,
//                      exactly what a sleeping laptop looks like to the others
//   dropBroker()       the page's peer loses its broker socket
(() => {
  const bus = new BroadcastChannel('peer-stub');
  const localPeers = {};   // peer id -> FakePeer (this page)
  const conns = {};        // connId -> FakeDataConnection (this page's end)
  const claims = {};       // nonce -> callback(taken)
  const stub = window.__peerStub = {
    blackhole: false,
    dropBroker() { for (const p of Object.values(localPeers)) { p.disconnected = true; p.emit('disconnected'); } },
  };
  const post = m => { if (!stub.blackhole) bus.postMessage(m); };
  const rnd = () => Math.random().toString(36).slice(2, 10);

  class Emitter {
    constructor() { this._h = {}; }
    on(ev, fn) { (this._h[ev] ||= []).push(fn); return this; }
    off(ev, fn) { this._h[ev] = (this._h[ev] || []).filter(f => f !== fn); return this; }
    emit(ev, ...a) { (this._h[ev] || []).slice().forEach(f => { try { f(...a); } catch (e) { console.error(e); } }); }
  }

  class FakeDataConnection extends Emitter {
    constructor(localId, remoteId, connId, metadata) {
      super();
      this._localId = localId;
      this.peer = remoteId;
      this.connId = connId;
      this.metadata = metadata;
      this.open = false;
      this._closed = false;
    }
    send(msg) {
      if (!this.open) return;
      post({ kind: 'data', connId: this.connId, from: this._localId, payload: JSON.parse(JSON.stringify(msg)) });
    }
    close() {
      if (this._closed) return;
      this._closed = true; this.open = false;
      post({ kind: 'close', connId: this.connId, from: this._localId });
      delete conns[this.connId];
      setTimeout(() => this.emit('close'), 0);
    }
  }

  class FakeMediaConnection extends Emitter {
    constructor(remoteId, metadata) { super(); this.peer = remoteId; this.metadata = metadata; this.open = false; }
    answer() { this.open = true; }
    close() { if (this._closed) return; this._closed = true; setTimeout(() => this.emit('close'), 0); }
  }

  class FakePeer extends Emitter {
    constructor(id) {
      super();
      if (typeof id !== 'string') id = 'anon-' + rnd();
      this.id = id;
      this.destroyed = false;
      this.disconnected = false;
      // ids are unique across the whole "broker", as on a real PeerServer
      const nonce = rnd();
      let taken = !!localPeers[id];
      claims[nonce] = () => { taken = true; };
      post({ kind: 'claim', id, nonce });
      setTimeout(() => {
        delete claims[nonce];
        if (this.destroyed) return;
        if (taken) { this.emit('error', Object.assign(new Error(`ID "${id}" is taken`), { type: 'unavailable-id' })); return; }
        localPeers[id] = this;
        this.emit('open', id);
      }, 80);
    }
    connect(remoteId, opts = {}) {
      const connId = 'c' + rnd();
      const dc = new FakeDataConnection(this.id, remoteId, connId, opts.metadata);
      conns[connId] = dc;
      post({ kind: 'connect', to: remoteId, from: this.id, connId, metadata: opts.metadata ?? null });
      setTimeout(() => {
        if (!dc.open && !dc._closed && !this.destroyed) {
          this.emit('error', Object.assign(new Error('Could not connect to peer ' + remoteId), { type: 'peer-unavailable' }));
        }
      }, 1500);
      return dc;
    }
    call(remoteId, stream, opts = {}) {
      const mc = new FakeMediaConnection(remoteId, opts.metadata);
      post({ kind: 'call', to: remoteId, from: this.id });
      return mc;
    }
    reconnect() { if (this.destroyed) return; this.disconnected = false; setTimeout(() => this.emit('open', this.id), 0); }
    disconnect() { this.disconnected = true; this.emit('disconnected'); }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true; this.disconnected = true;
      for (const c of Object.values(conns)) if (c._localId === this.id) c.close();
      if (localPeers[this.id] === this) delete localPeers[this.id];
    }
  }

  bus.onmessage = e => {
    if (stub.blackhole) return;
    const m = e.data;
    if (m.kind === 'claim') {
      if (localPeers[m.id]) post({ kind: 'taken', nonce: m.nonce });
    } else if (m.kind === 'taken') {
      claims[m.nonce]?.();
    } else if (m.kind === 'connect') {
      const p = localPeers[m.to];
      if (!p) return;
      const dc = new FakeDataConnection(m.to, m.from, m.connId, m.metadata);
      conns[m.connId] = dc;
      p.emit('connection', dc);
      // let the app attach its 'open' handler first; open the initiator's
      // side BEFORE ours so nothing we send in our open handler beats it
      setTimeout(() => {
        if (dc._closed) return;
        dc.open = true;
        post({ kind: 'accept', connId: m.connId });
        dc.emit('open');
      }, 0);
    } else if (m.kind === 'accept') {
      const c = conns[m.connId];
      if (c && !c.open && !c._closed) { c.open = true; c.emit('open'); }
    } else if (m.kind === 'data') {
      const c = conns[m.connId];
      if (c && c._localId !== m.from) c.emit('data', m.payload);
    } else if (m.kind === 'close') {
      const c = conns[m.connId];
      if (c && c._localId !== m.from) { delete conns[m.connId]; c._closed = true; c.open = false; c.emit('close'); }
    } else if (m.kind === 'call') {
      const p = localPeers[m.to];
      if (p) p.emit('call', new FakeMediaConnection(m.from));
    }
  };

  // A page that goes away closes its connections, as a browser does
  window.addEventListener('pagehide', () => {
    for (const c of Object.values(conns)) post({ kind: 'close', connId: c.connId, from: c._localId });
  });

  window.Peer = FakePeer;
})();
