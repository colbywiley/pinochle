// ══════════════════════════════════════════════════════════════
//  e2e-real.test.mjs — the real network stack, end to end
//  Run: node tests/e2e-real.test.mjs      (needs `npm install`)
//
//  Nothing is stubbed: the vendored PeerJS client, a PeerServer
//  started on localhost, real WebRTC data channels and real media
//  (Chromium's fake camera). Three players — one of them without a
//  camera — sit down, see each other, play, refresh and come back.
// ══════════════════════════════════════════════════════════════

import { requireDev, requirePlaywright, serve, blockExternal, watchErrors, snapshot, act, reporter } from './driver.mjs';

const peerLib = requireDev('peer');
if (!peerLib) {
  console.log('SKIPPED: the "peer" package is not installed (run npm install to enable this test)');
  process.exit(process.env.CI ? 1 : 0);      // on CI a suite that did not run has not passed
}
const { chromium } = requirePlaywright();
const rep = reporter();
const { ok, fail } = rep;
const check = (cond, good, bad) => cond ? ok(good) : fail(bad || good);

const peerPort = 9200 + Math.floor(Math.random() * 600);
let brokerHttp = null;
peerLib.PeerServer({ port: peerPort, host: '127.0.0.1', path: '/' }, srv => { brokerHttp = srv; });
await new Promise(r => setTimeout(r, 500));

const site = await serve();
const browser = await chromium.launch({ args: [
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
  '--disable-features=WebRtcHideLocalIpsWithMdns',
] });
const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce', permissions: ['camera', 'microphone'] });
await blockExternal(context);
// point the app at the local broker; loopback needs no STUN/TURN
await context.addInitScript(port => {
  window.PINOCHLE_PEER = { host: '127.0.0.1', port, path: '/', secure: false, config: { iceServers: [] } };
}, peerPort);

const errors = [];
async function open(tag, { camera = true, query = '' } = {}) {
  const page = await context.newPage();
  watchErrors(page, errors, tag + ' ');
  page.on('dialog', d => d.accept().catch(() => {}));
  if (!camera) await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
  });
  await page.goto(site.url + query);
  return page;
}

/** Remote pictures that are really playing on this screen */
const liveVideos = page => page.evaluate(() => [...document.querySelectorAll('.seat:not([data-pos="south"]) .seat-video-wrap.has-video video')]
  .filter(v => v.srcObject && v.videoWidth > 0 && v.readyState >= 2).length);
const waitVideos = (page, n, timeout = 30000) => page.waitForFunction(n => [...document.querySelectorAll('.seat:not([data-pos="south"]) .seat-video-wrap.has-video video')]
  .filter(v => v.srcObject && v.videoWidth > 0 && v.readyState >= 2).length === n, n, { timeout }).then(() => true, () => false);

async function drive(pages, done, timeout = 120000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await done().catch(() => false)) return true;
    for (const p of pages) { const s = await snapshot(p).catch(() => null); if (s) await act(p, s, { bid: 'pass' }).catch(() => null); }
    await pages[0].waitForTimeout(150);
  }
  return false;
}

// ── sit down ──
console.log('\n── real connections ──');
const alice = await open('alice');
await alice.fill('#host-name', 'Alice');
await alice.selectOption('#hr-pace', 'fast');
await alice.click('[data-action="createRoom"]');
await alice.waitForFunction(() => /^[A-Z0-9]{5}$/.test(document.getElementById('room-code-display').textContent.trim()), null, { timeout: 20000 });
const code = (await alice.textContent('#room-code-display')).trim();
ok(`table ${code} registered with the broker through the vendored PeerJS`);
await alice.waitForFunction(() => !!localStream, null, { timeout: 10000 }).catch(() => {});
let r = await alice.evaluate(() => ({ stream: !!localStream, preview: !!document.getElementById('lobby-preview').srcObject,
  shown: document.getElementById('lobby-media').style.display !== 'none', w: localStream?.getVideoTracks()[0]?.getSettings().width }));
check(r.stream && r.preview && r.shown, `the lobby shows your own camera before anyone joins (captured at ${r.w}px wide)`, `lobby preview: ${JSON.stringify(r)}`);
check(r.w <= 640, 'camera is captured small — the tiles are small');

const join = async (page, name) => {
  await page.fill('#join-name', name);
  await page.fill('#room-input', code);
  await page.click('#join-btn');
  await page.waitForFunction(() => document.getElementById('join-status').textContent.includes("You're in"), null, { timeout: 25000 });
};
const bob = await open('bob');   await join(bob, 'Bob');
const cara = await open('cara', { camera: false }); await join(cara, 'Cara');
ok('two guests joined over real WebRTC data channels (one has no camera)');
check(await cara.evaluate(() => localStream === null), 'a refused camera does not stop anyone joining');

await alice.click('#start-btn');
const pages = [alice, bob, cara];
await Promise.all(pages.map(p => p.waitForSelector('#game.active', { timeout: 20000 })));

// ── pictures ──
console.log('\n── video mesh ──');
r = [await waitVideos(alice, 1), await waitVideos(bob, 1), await waitVideos(cara, 2, 45000)];
check(r[0] && r[1], 'the two players with cameras see each other', `videos: alice ${await liveVideos(alice)}, bob ${await liveVideos(bob)}`);
check(r[2], 'the player without a camera still sees both of the others', `cara sees ${await liveVideos(cara)} pictures`);
r = await alice.evaluate(async () => {
  const out = [];
  for (const call of Object.values(videoCalls)) {
    for (const s of call.peerConnection.getSenders()) if (s.track?.kind === 'video') out.push(s.getParameters().encodings?.[0]?.maxBitrate || 0);
  }
  return out;
});
check(r.length >= 1 && r.every(b => b > 0 && b <= 300000), `outgoing video is capped (${r.join(', ')} bps)`, `bitrate caps: ${JSON.stringify(r)}`);
r = await alice.evaluate(() => { const own = document.getElementById('local-video'); return { mirrored: getComputedStyle(own).transform !== 'none',
  remote: [...document.querySelectorAll('.seat:not([data-pos="south"]) video')].every(v => getComputedStyle(v).transform === 'none') }; });
check(r.mirrored && r.remote, 'only your own picture is mirrored');
await alice.click('#mute-btn'); await alice.click('#cam-btn');
r = await alice.evaluate(() => ({ a: localStream.getAudioTracks().every(t => !t.enabled), v: localStream.getVideoTracks().every(t => !t.enabled),
  pressed: document.getElementById('mute-btn').getAttribute('aria-pressed') }));
check(r.a && r.v && r.pressed === 'true', 'mute and camera-off really stop your microphone and picture');
await alice.click('#mute-btn'); await alice.click('#cam-btn');

// ── play over the real channel ──
console.log('\n── play ──');
check(await drive(pages, async () => (await snapshot(alice)).phase === 'playing' && (await alice.evaluate(() => G.trickHistory.length)) >= 2),
  'bidding, passing, meld and tricks all travel over the real connection');

// ── a guest refreshes: new peer id, same seat, pictures come back ──
console.log('\n── refresh and return ──');
await bob.reload();
await bob.waitForSelector('#game.active', { timeout: 30000 }).then(() => ok('a refreshed guest is back in the game'), () => fail('refreshed guest did not get back'));
r = [await waitVideos(bob, 1, 40000), await waitVideos(alice, 1, 40000), await waitVideos(cara, 2, 40000)];
check(r.every(Boolean), 'everyone\'s pictures are restored after the refresh', `videos after guest refresh: ${[await liveVideos(alice), await liveVideos(bob), await liveVideos(cara)]}`);
r = await alice.evaluate(() => ({ calls: Object.keys(videoCalls).length, streams: Object.keys(remoteStreams).length }));
check(r.calls <= 2 && r.streams <= 2, 'no stale calls or streams are left behind', `host holds ${JSON.stringify(r)}`);

// ── the host refreshes and resumes the same room ──
await drive(pages, async () => { const s = await snapshot(alice); return s.phase === 'playing' && s.trickLen > 0; }, 60000);
await alice.reload();
await alice.waitForSelector('#resume-banner', { state: 'visible', timeout: 15000 });
await alice.click('[data-action="resumeHostGame"]');
await alice.waitForSelector('#game.active', { timeout: 40000 }).then(() => ok('the host reopened the same room on the broker'), () => fail('host could not resume'));
await alice.waitForFunction(() => ['west', 'north'].every(p => playerMap[p] && !playerMap[p].away && dataConns[p]), null, { timeout: 60000 })
  .then(() => ok('both guests reconnected to the resumed host by themselves'), () => fail('guests did not return to the resumed host'));
r = [await waitVideos(alice, 1, 60000), await waitVideos(bob, 1, 60000), await waitVideos(cara, 2, 60000)];
check(r.every(Boolean), 'pictures are back for everyone after the host\'s refresh', `videos after host refresh: ${[await liveVideos(alice), await liveVideos(bob), await liveVideos(cara)]}`);
check(await drive(pages, async () => (await Promise.all(pages.map(p => snapshot(p)))).every(s => s.roundModal || s.overModal), 180000),
  'the hand plays out to the end on the resumed table');

// ── leaving turns the camera off ──
await bob.evaluate(() => { window.__tracks = localStream.getTracks(); leaveTable(); });
await bob.waitForSelector('#lobby', { state: 'visible', timeout: 10000 }).catch(() => {});
await bob.waitForFunction(() => typeof joined !== 'undefined' && !joined && typeof localStream !== 'undefined', null, { timeout: 10000 }).catch(() => {});
r = await bob.evaluate(() => ({ joined, stream: localStream === null,
  controls: getComputedStyle(document.getElementById('cam-controls')).display === 'none',
  lobby: !document.getElementById('game').classList.contains('active') }));
check(!r.joined && r.stream && r.controls && r.lobby, 'leaving the table turns the camera off and returns to the lobby', `after leaving: ${JSON.stringify(r)}`);
const lost = await open('lost');
await lost.fill('#join-name', 'Lost'); await lost.fill('#room-input', 'ZZZZZ'); await lost.click('#join-btn');
await lost.waitForFunction(() => document.getElementById('join-status').textContent.includes('No table found'), null, { timeout: 30000 }).catch(() => {});
r = await lost.evaluate(() => ({ stream: localStream === null, controls: document.getElementById('cam-controls').style.display === 'none' }));
check(r.stream && r.controls, 'a failed join does not leave the camera running', `after failed join: ${JSON.stringify(r)}`);

if (errors.length) fail('page errors:\n  ' + [...new Set(errors)].join('\n  '));
await browser.close();
site.close();
try { brokerHttp?.close(); } catch {}
console.log(rep.failures ? `\n${rep.failures} FAILURES` : '\nREAL-STACK E2E PASSED');
process.exit(rep.failures ? 1 : 0);
