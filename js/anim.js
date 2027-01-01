// ══════════════════════════════════════════════════════════════
//  anim.js  —  table layout + card rendering + animation
//
//  • Every position and size is derived from the viewport by
//    computeLayout(): one card width (--cw) drives the hand fan, the
//    opponents' fans, the trick slots, the seats and the panels, so
//    the table works from a phone to a 4K monitor and re-flows on
//    resize or rotation.
//  • Cards are absolutely positioned elements on #anim-layer.
//    The hover / focus / selection lift is applied to an INNER
//    element, so a card's hit area never moves and never re-stacks
//    over its neighbours — a click always lands on the card you see.
//  • One delegated click + keyboard handler serves the whole hand:
//    arrow keys move between cards, Enter/Space plays, and on touch
//    screens the first tap raises a card and the second plays it.
//  • All durations run through animScale(): 0 under
//    prefers-reduced-motion (everything is placed instantly),
//    shorter or longer with the table's pace setting.
// ══════════════════════════════════════════════════════════════

'use strict';

// ── Layout ───────────────────────────────────────────────────

let CARD_W = 80;    // live card size in px (set by computeLayout)
let CARD_H = 120;

const LAYOUT = {
  W: 1280, H: 720, topBar: 46,
  cw: 80, ch: 120,          // my cards / trick cards
  ocw: 48, och: 72,         // opponents' face-down cards
  cx: 640, cy: 330,         // centre of the trick area
  handY: 600,               // centre line of my hand
  handTop: 520,             // top edge of my (lifted) hand
  portrait: false,
  version: 0,               // bumped whenever the geometry changes
};

function clampNum(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

function computeLayout() {
  const table = document.getElementById('table');
  if (!table) return;
  const W = table.clientWidth  || window.innerWidth;
  const H = table.clientHeight || window.innerHeight;
  if (!W || !H) return;
  const topBar = document.getElementById('top-bar')?.offsetHeight || 46;
  const portrait = W < H * 1.05;
  // on an upright phone the hand spans the screen, so it sits above the
  // camera and microphone buttons instead of underneath them
  const cam = document.getElementById('cam-controls');
  const camRoom = portrait && cam && cam.offsetHeight ? cam.offsetHeight + 8 : 0;

  // one card width drives everything
  let cw = portrait ? Math.min(W / 6.6, (H - topBar - camRoom) / 11.5)
                    : Math.min(W / 13.5, (H - topBar) / 8.5);
  cw = Math.round(clampNum(cw, 36, 112));
  const ch = Math.round(cw * 1.5);
  const oppScale = 0.6;
  const ocw = Math.round(cw * oppScale), och = Math.round(ch * oppScale);

  const pad = Math.round(clampNum(cw * 0.12, 6, 14));
  // the outer cards of the fan are tilted, so their corners hang a little lower
  const handY   = H - pad - ch / 2 - Math.round(cw * 0.2) - camRoom;
  const handTop = handY - ch / 2 - ch * 0.26;            // room for the arc and the lift
  const northBottom = topBar + pad + och + Math.round(cw * 0.5);
  const hintH = Math.round(clampNum(cw * 0.5, 26, 40));
  // above the hand: the turn hint — and on a tall, narrow screen your own
  // name plate sits there too, under the hint
  const band = portrait ? hintH + 40 : hintH;
  const cy = Math.round((northBottom + (handTop - band)) / 2);
  const cx = Math.round(W / 2);

  const changed = LAYOUT.W !== W || LAYOUT.H !== H || LAYOUT.cw !== cw || LAYOUT.topBar !== topBar || LAYOUT.handY !== handY;
  Object.assign(LAYOUT, { W, H, topBar, cw, ch, ocw, och, cx, cy, handY, handTop, portrait, pad, hintH });
  if (changed) LAYOUT.version++;
  CARD_W = cw; CARD_H = ch;

  const st = table.style;
  st.setProperty('--cw', cw + 'px');
  st.setProperty('--ch', ch + 'px');
  st.setProperty('--ocw', ocw + 'px');
  st.setProperty('--och', och + 'px');
  st.setProperty('--mid-x', cx + 'px');
  st.setProperty('--mid-y', cy + 'px');
  st.setProperty('--hand-top', Math.round(handTop) + 'px');
  st.setProperty('--felt-bottom', Math.round(handTop - band) + 'px');   // the table above my hand and its hint
  st.setProperty('--hint-y', Math.round(handTop - band + hintH / 2 - 2) + 'px');
  st.setProperty('--north-y', (topBar + pad) + 'px');
  st.setProperty('--side-x', (pad + och + 6) + 'px');
  table.classList.toggle('portrait', portrait);
  table.classList.toggle('compact', cw < 56);
}

/** Centre of a seat's hand fan */
function getHandBaseline(dispPos) {
  const L = LAYOUT;
  switch (dispPos) {
    case 'north': return { cx: L.cx, baseY: L.topBar + L.pad + L.och / 2 };
    case 'west':  return { cx: L.pad + L.och / 2, baseY: L.cy };
    case 'east':  return { cx: L.W - L.pad - L.och / 2, baseY: L.cy };
    default:      return { cx: L.cx, baseY: L.handY };
  }
}

/** Centre of a seat's slot in the trick area */
function trickSlot(dispPos) {
  const L = LAYOUT;
  switch (dispPos) {
    case 'north': return { x: L.cx, y: L.cy - L.ch * 0.56 };
    case 'south': return { x: L.cx, y: L.cy + L.ch * 0.56 };
    case 'west':  return { x: L.cx - L.cw * 1.04, y: L.cy };
    default:      return { x: L.cx + L.cw * 1.04, y: L.cy };
  }
}

function tableCenter() { return { x: LAYOUT.cx, y: LAYOUT.cy }; }

/** Fan positions for `count` cards at a seat: [{x, y, rot}] */
function fanPositions(count, dispPos) {
  if (count <= 0) return [];
  const L = LAYOUT;
  const mine = dispPos === 'south';
  const w = mine ? L.cw : L.ocw;
  const h = mine ? L.ch : L.och;
  const base = getHandBaseline(dispPos);
  const vertical = dispPos === 'west' || dispPos === 'east';

  // overlap as real hands do, but never wider than the space available
  const room = vertical ? (L.handTop - L.hintH - (L.topBar + L.pad + L.och) - h) * 0.9
                        // (the end cards of a full fan lean outward: leave room for their corners)
                        : (mine ? L.W - 2 * L.pad - w - h * 0.03 * Math.min(12, count)
                                : Math.min(L.W * 0.5, L.W - 2 * (L.pad + L.och + 12)) - w);
  const want = w * (mine ? 0.44 : 0.34);
  const spread = count > 1 ? Math.max(4, Math.min(want, room / (count - 1))) : 0;
  const total  = spread * (count - 1);
  const arc    = Math.min(h * (mine ? 0.16 : 0.12), total * 0.07);
  const maxRot = Math.min(mine ? 30 : 34, count * 2.5) * (total > 0 ? Math.min(1, total / (w * 3)) : 0);

  const out = [];
  for (let i = 0; i < count; i++) {
    const t = count === 1 ? 0 : i / (count - 1) - 0.5;      // -0.5 … 0.5
    const off  = t * total;
    const lift = (0.25 - t * t) * 4 * arc;                  // centre rises toward the table
    const rot  = t * maxRot;
    if (dispPos === 'south')      out.push({ x: base.cx + off, y: base.baseY - lift, rot });
    else if (dispPos === 'north') out.push({ x: base.cx + off, y: base.baseY + lift, rot: 180 - rot });
    else if (dispPos === 'west')  out.push({ x: base.cx + lift, y: base.baseY + off, rot: 90 - rot });
    else                          out.push({ x: base.cx - lift, y: base.baseY + off, rot: -90 - rot });
  }
  return out;
}

// ── Animation clock ──────────────────────────────────────────

const reducedMotionQuery = typeof matchMedia === 'function'
  ? matchMedia('(prefers-reduced-motion: reduce)') : null;

/** Multiplier for every duration: 0 = place things instantly */
function animScale() {
  if (typeof document !== 'undefined' && document.hidden) return 0;   // nobody is watching
  if (reducedMotionQuery && reducedMotionQuery.matches) return 0;
  const p = (typeof V !== 'undefined' && V && V.rules && V.rules.pace) || 'normal';
  return p === 'fast' ? 0.55 : p === 'relaxed' ? 1.15 : 1;
}

function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

// A hidden tab's animation clock stands still and its timers crawl. Whatever
// is in flight when the tab is hidden is finished on the spot, so the table
// never falls behind (or stalls) while nobody is looking at it.
const IN_FLIGHT = new Set();          // each entry finishes one pause or animation
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return;
    for (const finish of [...IN_FLIGHT]) { try { finish(); } catch {} }
    IN_FLIGHT.clear();
  });
}

/** A pause that shrinks with the pace and vanishes under reduced motion */
function animWait(ms) {
  const s = animScale();
  if (!s) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); IN_FLIGHT.delete(done); resolve(); };
    const timer = setTimeout(done, ms * s);
    IN_FLIGHT.add(done);
  });
}

// ── Layer + card registry ────────────────────────────────────

let animLayer = null;
let _resizeTimer = null;

// cardKey → { el, cardData }
const CARD_REGISTRY = {};

// How the cards in my hand currently respond to input
const HAND = {
  order: [],            // keys left → right
  legal: new Set(),     // keys that may be activated
  clickable: false,
  mode: 'idle',         // 'play' | 'select' | 'idle'
  onActivate: null,     // (cardData) => void
  armed: null,          // touch: key raised by the first tap
};
let lastPointerType = 'mouse';

function initAnimLayer() {
  animLayer = document.getElementById('anim-layer');
  if (!animLayer) {
    animLayer = document.createElement('div');
    animLayer.id = 'anim-layer';
    document.getElementById('table').appendChild(animLayer);
  }
  if (!animLayer._wired) {
    animLayer._wired = true;
    animLayer.addEventListener('pointerdown', e => { lastPointerType = e.pointerType || 'mouse'; }, true);
    animLayer.addEventListener('click', onHandClick);
    animLayer.addEventListener('keydown', onHandKey);
    document.addEventListener('pointerdown', e => {
      // tapping away from the hand lowers a raised card
      if (HAND.armed && !e.target.closest?.('.anim-card.my-card')) setArmed(null);
    });
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    reducedMotionQuery?.addEventListener?.('change', () => {});
  }
  computeLayout();
}

function onResize() {
  clearTimeout(_resizeTimer);
  _resizeTimer = setTimeout(() => {
    const before = LAYOUT.version;
    computeLayout();
    if (LAYOUT.version === before) return;
    if (typeof V !== 'undefined' && V && typeof relayoutTable === 'function') relayoutTable();
  }, 120);
}

// ── Card elements ────────────────────────────────────────────

const RANK_NAME = { A: 'Ace', '10': 'Ten', K: 'King', Q: 'Queen', J: 'Jack', '9': 'Nine' };
const FACE_DECOR = { J: '\u2694', Q: '\u2655', K: '\u2654' }; // swords, queen, king

function cardLabel(card) { return `${RANK_NAME[card.r]} of ${SUIT_NAME[card.s]}`; }

function createCardEl(card, faceDown = false) {
  const sym = SUIT_SYM[card.s];
  const isFace = card.r === 'J' || card.r === 'Q' || card.r === 'K';

  const wrapper = document.createElement('div');
  wrapper.className = 'anim-card suit-' + card.s + (faceDown ? ' flipped' : '');
  wrapper.dataset.key = cardKey(card);
  wrapper.setAttribute('role', 'button');
  wrapper.setAttribute('aria-label', cardLabel(card));
  wrapper.tabIndex = -1;

  let center;
  if (isFace)            center = `<div class="ac-face-body"><div class="ac-face-letter">${card.r}</div><div class="ac-face-decor">${FACE_DECOR[card.r]}</div></div>`;
  else if (card.r === 'A') center = `<div class="ac-ace-pip">${sym}</div>`;
  else                   center = `<div class="ac-pips">${(sym + ' ').repeat(card.r === '10' ? 10 : 9).trim()}</div>`;

  wrapper.innerHTML =
    `<div class="anim-card-inner">` +
      `<div class="anim-card-face anim-card-front${isFace ? ' face-card' : ''}">` +
        `<div class="ac-corner"><span class="ac-rank">${card.r}</span><span class="ac-suit">${sym}</span></div>` +
        center +
        `<div class="ac-corner ac-corner-bot"><span class="ac-rank">${card.r}</span><span class="ac-suit">${sym}</span></div>` +
      `</div>` +
      `<div class="anim-card-face anim-card-back"><div class="ac-back-pattern"></div></div>` +
    `</div>`;
  return wrapper;
}

/** A small face-down card (opponents' hands, cards in flight between seats) */
function createCardBack(small = true) {
  const el = document.createElement('div');
  el.className = 'anim-card back-only' + (small ? ' small' : '');
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = `<div class="anim-card-inner"><div class="anim-card-back-flat"><div class="ac-back-pattern"></div></div></div>`;
  return el;
}

function sizeOf(el) {
  return el.classList.contains('small') ? [LAYOUT.ocw, LAYOUT.och] : [LAYOUT.cw, LAYOUT.ch];
}

/** Put an element at table coordinates (its centre), no animation */
function placeAt(el, x, y, rot = 0, scale = 1) {
  const [w, h] = sizeOf(el);
  el._pos = { x, y, rot, scale };
  el.style.left = (x - w / 2) + 'px';
  el.style.top  = (y - h / 2) + 'px';
  el.style.transform = `rotate(${rot}deg) scale(${scale})`;
}

/** Animate an element to table coordinates; resolves when it has arrived */
function animMoveTo(el, x, y, rot, opts = {}) {
  const { duration = 380, easing = 'cubic-bezier(0.22,1,0.36,1)', delay = 0,
          scaleEnd = 1, zIndex = null } = opts;
  if (zIndex !== null) el.style.zIndex = zIndex;
  const from = el._pos || { x, y, rot, scale: 1 };
  const s = animScale();
  el._anim?.cancel();
  if (!s || !el.isConnected || typeof el.animate !== 'function') {
    placeAt(el, x, y, rot, scaleEnd);
    return Promise.resolve();
  }
  const [w, h] = sizeOf(el);
  // take the shortest way round for the rotation
  let dr = (rot - from.rot) % 360;
  if (dr > 180) dr -= 360; else if (dr < -180) dr += 360;
  const endRot = from.rot + dr;
  const anim = el.animate([
    { left: (from.x - w / 2) + 'px', top: (from.y - h / 2) + 'px', transform: `rotate(${from.rot}deg) scale(${from.scale})` },
    { left: (x - w / 2) + 'px',      top: (y - h / 2) + 'px',      transform: `rotate(${endRot}deg) scale(${scaleEnd})` },
  ], { duration: duration * s, easing, delay: delay * s, fill: 'both' });
  el._anim = anim;
  placeAt(el, x, y, rot, scaleEnd);          // the resting state, under the animation
  return new Promise(resolve => {
    const done = () => { IN_FLIGHT.delete(done); if (el._anim === anim) { el._anim = null; } try { anim.cancel(); } catch {} resolve(); };
    anim.onfinish = done;
    anim.oncancel = () => { IN_FLIGHT.delete(done); resolve(); };
    IN_FLIGHT.add(done);
  });
}

/** Flip a card face-up or face-down with a pinch (the face swap is a class) */
function flipCard(el, faceUp = true, duration = 260) {
  if (el.classList.contains('flipped') === !faceUp) return Promise.resolve();
  const s = animScale();
  const inner = el.querySelector('.anim-card-inner');
  if (!s || !inner || typeof inner.animate !== 'function') {
    el.classList.toggle('flipped', !faceUp);
    return Promise.resolve();
  }
  return new Promise(resolve => {
    let a2 = null, settled = false;
    const end = () => {
      if (settled) return;
      settled = true;
      IN_FLIGHT.delete(end);
      el.classList.toggle('flipped', !faceUp);
      try { a1.cancel(); } catch {}
      try { a2?.cancel(); } catch {}
      resolve();
    };
    const a1 = inner.animate([{ transform: 'scaleX(1)' }, { transform: 'scaleX(0.02)' }],
      { duration: duration * s / 2, easing: 'ease-in', fill: 'forwards' });
    a1.onfinish = () => {
      if (settled) return;
      el.classList.toggle('flipped', !faceUp);
      a2 = inner.animate([{ transform: 'scaleX(0.02)' }, { transform: 'scaleX(1)' }],
        { duration: duration * s / 2, easing: 'ease-out' });
      a1.cancel();
      a2.onfinish = a2.oncancel = end;
    };
    a1.oncancel = () => { if (!a2) end(); };
    IN_FLIGHT.add(end);
  });
}

// ── My hand: input ───────────────────────────────────────────

function myCardFromEvent(e) {
  const el = e.target.closest?.('.anim-card.my-card');
  return el && animLayer.contains(el) ? el : null;
}

function setArmed(key) {
  if (HAND.armed === key) return;
  if (HAND.armed) CARD_REGISTRY[HAND.armed]?.el.classList.remove('armed-anim');
  HAND.armed = key;
  if (key) CARD_REGISTRY[key]?.el.classList.add('armed-anim');
}

function activateCard(key, viaTouch) {
  const entry = CARD_REGISTRY[key];
  if (!entry) return;
  if (!HAND.clickable || !HAND.legal.has(key) || !HAND.onActivate) {
    if (HAND.clickable) nudgeCard(entry.el);      // "not that one"
    return;
  }
  // On touch a single tap on a thin sliver of card should not be final:
  // the first tap raises the card, the second plays it.
  if (viaTouch && HAND.mode === 'play' && uiPrefs().confirmTap) {
    if (HAND.armed !== key) { setArmed(key); return; }
  }
  setArmed(null);
  HAND.onActivate(entry.cardData);
}

function onHandClick(e) {
  const el = myCardFromEvent(e);
  if (!el) return;
  activateCard(el.dataset.key, (e.pointerType || lastPointerType) === 'touch');
}

function onHandKey(e) {
  const el = myCardFromEvent(e);
  if (!el) return;
  const i = HAND.order.indexOf(el.dataset.key);
  let j = -1;
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = Math.min(HAND.order.length - 1, i + 1);
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = Math.max(0, i - 1);
  else if (e.key === 'Home') j = 0;
  else if (e.key === 'End') j = HAND.order.length - 1;
  else if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    activateCard(el.dataset.key, false);
    return;
  } else return;
  e.preventDefault();
  CARD_REGISTRY[HAND.order[j]]?.el.focus();
}

function nudgeCard(el) {
  const inner = el.querySelector('.anim-card-inner');
  if (!inner || !animScale() || typeof inner.animate !== 'function') return;
  inner.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-4%)' },
                 { transform: 'translateX(4%)' }, { transform: 'translateX(0)' }], { duration: 220 });
}

/** Move keyboard focus into the hand (first playable card) */
function focusHand() {
  const key = HAND.order.find(k => HAND.legal.has(k)) || HAND.order[0];
  CARD_REGISTRY[key]?.el.focus();
}

// ── My hand: layout ──────────────────────────────────────────

/**
 * Lay out my hand. opts:
 *   selKeys, legalKeys, receivedKeys — arrays of card keys
 *   clickable — cards respond to input;  mode — 'play' | 'select'
 *   onCardClick(card);  instant — place without animating
 */
function rebuildHandFan(dispPos, cardDataList, opts = {}) {
  const { selKeys = [], legalKeys = [], receivedKeys = [], raisedKeys = [], clickable = false,
          mode = 'idle', onCardClick = null, instant = false } = opts;
  const positions = fanPositions(cardDataList.length, dispPos);
  const base = getHandBaseline(dispPos);
  const hadFocus = document.activeElement?.classList?.contains('my-card')
    ? document.activeElement.dataset.key : null;
  const trump = typeof V !== 'undefined' && V ? V.trump : null;

  HAND.order = cardDataList.map(cardKey);
  HAND.legal = new Set(clickable ? legalKeys : []);
  HAND.clickable = clickable;
  HAND.mode = mode;
  HAND.onActivate = onCardClick;
  if (HAND.armed && (!clickable || !HAND.legal.has(HAND.armed))) setArmed(null);

  cardDataList.forEach((card, i) => {
    const key = cardKey(card);
    let entry = CARD_REGISTRY[key];
    if (!entry) {
      const el = createCardEl(card);
      animLayer.appendChild(el);
      placeAt(el, base.cx, base.baseY, 0);
      entry = CARD_REGISTRY[key] = { el, cardData: card };
    }
    entry.cardData = card;
    const el = entry.el;
    const legal = HAND.legal.has(key);
    el.classList.remove('small', 'trick-card-anim', 'flipped');
    el.classList.add('my-card');
    el.classList.toggle('trump-suit', !!trump && card.s === trump);
    el.classList.toggle('received-anim', receivedKeys.includes(key));
    el.classList.toggle('raised-anim', raisedKeys.includes(key));
    el.classList.toggle('selected-anim', clickable && selKeys.includes(key));
    el.classList.toggle('legal-anim', clickable && legal);
    el.classList.toggle('pick-anim', clickable && mode === 'select');
    el.classList.toggle('disabled-anim', clickable && !legal);     // dim ONLY what can't be played now
    el.tabIndex = clickable && legal ? 0 : -1;
    el.setAttribute('aria-disabled', String(!(clickable && legal)));
    el.setAttribute('aria-label', cardLabel(card) +
      (trump && card.s === trump ? ', trump' : '') +
      (receivedKeys.includes(key) ? ', new' : '') +
      (clickable && selKeys.includes(key) ? ', selected' : '') +
      (clickable && !legal ? ', not playable' : ''));
    if (mode === 'select') el.setAttribute('aria-pressed', String(selKeys.includes(key)));
    else el.removeAttribute('aria-pressed');

    const p = positions[i];
    el.style.zIndex = 30 + i;
    if (instant) { el._anim?.cancel(); placeAt(el, p.x, p.y, p.rot); }
    else animMoveTo(el, p.x, p.y, p.rot, { duration: 240, delay: i * 10 });
  });

  if (hadFocus) (CARD_REGISTRY[hadFocus] && HAND.order.includes(hadFocus)
    ? CARD_REGISTRY[hadFocus].el : null)?.focus({ preventScroll: true });
}

// ── Opponents' hands (face-down) ─────────────────────────────

const OPP_STUBS = { west: [], north: [], east: [] };
const OPP_STAMP = { west: '', north: '', east: '' };

function rebuildOppStubs(dispPos, count, instant) {
  const stamp = count + '@' + LAYOUT.version;
  const stubs = OPP_STUBS[dispPos];
  if (OPP_STAMP[dispPos] === stamp && stubs.length === count && stubs.every(e => e.isConnected)) return;
  OPP_STAMP[dispPos] = stamp;
  while (stubs.length > count) stubs.pop().remove();
  const base = getHandBaseline(dispPos);
  while (stubs.length < count) {
    const el = createCardBack(true);
    el.dataset.stub = dispPos;
    animLayer.appendChild(el);
    placeAt(el, base.cx, base.baseY, 0);
    stubs.push(el);
  }
  const positions = fanPositions(count, dispPos);
  stubs.forEach((el, i) => {
    el.style.zIndex = 10 + i;
    if (instant) { el._anim?.cancel(); placeAt(el, positions[i].x, positions[i].y, positions[i].rot); }
    else animMoveTo(el, positions[i].x, positions[i].y, positions[i].rot, { duration: 220 });
  });
}

// ── Deal ─────────────────────────────────────────────────────

async function animShuffle() {
  if (!animScale()) return;
  const tc = tableCenter();
  const pile = document.createElement('div');
  pile.className = 'deck-pile';
  pile.style.left = (tc.x - LAYOUT.cw / 2) + 'px';
  pile.style.top  = (tc.y - LAYOUT.ch / 2) + 'px';
  animLayer.appendChild(pile);
  const half = () => {
    const h = document.createElement('div');
    h.className = 'anim-card-back-flat';
    h.innerHTML = `<div class="ac-back-pattern"></div>`;
    return h;
  };
  for (let r = 0; r < 3 && animScale(); r++) {      // (a tab hidden mid-shuffle stops riffling)
    const left = half(), right = half();
    pile.replaceChildren(left, right);
    const opt = { duration: 220 * animScale(), easing: 'ease-in-out' };
    const a = left.animate([{ transform: 'none' }, { transform: 'translateX(-24%) rotate(-8deg)' }, { transform: 'none' }], opt);
    right.animate([{ transform: 'none' }, { transform: 'translateX(24%) rotate(8deg)' }, { transform: 'none' }], opt);
    await new Promise(res => {
      const done = () => { IN_FLIGHT.delete(done); res(); };
      a.onfinish = a.oncancel = done;
      IN_FLIGHT.add(done);
    });
    await animWait(50);
  }
  pile.remove();
}

/** Deal 12 cards to each seat. myHand = my cards (already sorted). */
async function animDeal(myHand) {
  clearAllCards();
  const seats = ['south', 'west', 'north', 'east'];
  if (!animScale()) return;                     // the caller lays the hands out directly

  const tc = tableCenter();
  const deck = document.createElement('div');
  deck.className = 'deck-pile';
  deck.style.left = (tc.x - LAYOUT.cw / 2) + 'px';
  deck.style.top  = (tc.y - LAYOUT.ch / 2) + 'px';
  deck.innerHTML = `<div class="anim-card-back-flat"><div class="ac-back-pattern"></div></div>`;
  animLayer.appendChild(deck);

  const flights = [];
  for (let n = 0; n < 48; n++) {
    const dp = seats[n % 4];
    const i  = Math.floor(n / 4);
    let el;
    if (dp === 'south' && myHand[i]) {
      el = createCardEl(myHand[i], true);
      CARD_REGISTRY[cardKey(myHand[i])] = { el, cardData: myHand[i] };
    } else {
      el = createCardBack(true);
      el.dataset.stub = dp;
      OPP_STUBS[dp].push(el);
    }
    animLayer.appendChild(el);
    placeAt(el, tc.x, tc.y, 0);
    const base = getHandBaseline(dp);
    flights.push(animMoveTo(el, base.cx + (Math.random() - 0.5) * 6, base.baseY + (Math.random() - 0.5) * 6, 0,
      { duration: 260, easing: 'cubic-bezier(0.25,0.46,0.45,0.94)', zIndex: 25 + n }));
    if (animScale()) await animWait(52);       // (a tab hidden mid-deal lays the rest down at once)
  }
  await Promise.all(flights);
  deck.remove();
  for (const dp of ['west', 'north', 'east']) OPP_STAMP[dp] = '';
}

// ── Play / sweep ─────────────────────────────────────────────

async function animPlayCard(card, fromDispPos, instant) {
  const key = cardKey(card);
  let entry = CARD_REGISTRY[key];
  if (!entry) {
    // an opponent's card appears face-down at their seat and turns over in flight
    const el = createCardEl(card, !instant);
    const base = getHandBaseline(fromDispPos);
    animLayer.appendChild(el);
    placeAt(el, base.cx, base.baseY, 0, instant ? 1 : 0.6);
    entry = CARD_REGISTRY[key] = { el, cardData: card };
  }
  const el = entry.el;
  el.classList.remove('my-card', 'legal-anim', 'pick-anim', 'disabled-anim', 'selected-anim', 'armed-anim',
                      'received-anim', 'raised-anim', 'trump-suit');      // a played card is just a card
  el.classList.add('trick-card-anim');
  el.tabIndex = -1;
  el.setAttribute('aria-disabled', 'true');
  if (HAND.armed === key) HAND.armed = null;
  const slot = trickSlot(fromDispPos);
  if (instant) { el._anim?.cancel(); el.classList.remove('flipped'); el.style.zIndex = 60; placeAt(el, slot.x, slot.y, 0); return el; }
  const move = animMoveTo(el, slot.x, slot.y, 0, { duration: 330, zIndex: 60 });
  if (el.classList.contains('flipped')) await Promise.all([move, flipCard(el, true, 240)]);
  else await move;
  return el;
}

/** Mark the winning card, then gather the trick toward the winner */
async function animTrickSweep(winnerDispPos, trickCardKeys, winnerKey) {
  const target = getHandBaseline(winnerDispPos);
  const els = trickCardKeys.map(k => CARD_REGISTRY[k]?.el).filter(Boolean);
  if (animScale()) {
    CARD_REGISTRY[winnerKey]?.el.classList.add('trick-win-flash');
    await animWait(380);
    await Promise.all(els.map((el, i) =>
      animMoveTo(el, target.cx, target.baseY, 0, { duration: 420, delay: i * 35, easing: 'cubic-bezier(0.4,0,0.2,1)', scaleEnd: 0.2, zIndex: 55 })));
  }
  for (const k of trickCardKeys) {
    CARD_REGISTRY[k]?.el.remove();
    delete CARD_REGISTRY[k];
  }
}

/** Highlight the card currently winning the trick on the table */
function markTrickWinner(winnerKey) {
  animLayer.querySelectorAll('.trick-card-anim.winning').forEach(e => e.classList.remove('winning'));
  if (winnerKey) CARD_REGISTRY[winnerKey]?.el.classList.add('winning');
}

/** Put the cards of the current trick back on their slots (after a resize) */
function placeTrickCards(trick, toDisplay) {
  for (const t of trick) {
    const el = CARD_REGISTRY[cardKey(t.card)]?.el;
    if (!el) continue;
    el._anim?.cancel();
    const slot = trickSlot(toDisplay(t.seat));
    placeAt(el, slot.x, slot.y, 0);
  }
}

// ── Passing ──────────────────────────────────────────────────

/** My own selected cards fly to another seat, turning face-down on the way */
async function animPassCards(cards, toDispPos) {
  const to = getHandBaseline(toDispPos);
  await Promise.all(cards.map(async (card, i) => {
    const key = cardKey(card);
    const el = CARD_REGISTRY[key]?.el;
    if (!el) return;
    el.classList.remove('my-card', 'legal-anim', 'pick-anim', 'selected-anim', 'armed-anim',
                        'received-anim', 'raised-anim', 'trump-suit');
    el.tabIndex = -1;
    if (animScale()) {
      await Promise.all([
        animMoveTo(el, to.cx + (i - 1) * LAYOUT.ocw * 0.3, to.baseY, 0, { duration: 480, delay: i * 70, zIndex: 70 + i, scaleEnd: 0.6 }),
        animWait(i * 70).then(() => flipCard(el, false, 300)),
      ]);
    }
    el.remove();
    delete CARD_REGISTRY[key];
  }));
}

/** Face-down cards fly between two seats (a pass I can only watch) */
async function animFlyBacks(fromDispPos, toDispPos, n) {
  if (!animScale()) return;
  const from = getHandBaseline(fromDispPos), to = getHandBaseline(toDispPos);
  const jobs = [];
  for (let i = 0; i < n; i++) {
    const el = createCardBack(true);
    animLayer.appendChild(el);
    const dx = (i - (n - 1) / 2) * LAYOUT.ocw * 0.3;
    placeAt(el, from.cx + dx, from.baseY, 0);
    jobs.push(animMoveTo(el, to.cx + dx, to.baseY, 0, { duration: 480, delay: i * 80, zIndex: 70 + i })
      .then(() => el.remove()));
  }
  await Promise.all(jobs);
}

// ── Misc ─────────────────────────────────────────────────────

function animTrumpBurst(suit) {
  if (!animScale()) return;
  const tc = tableCenter();
  const burst = document.createElement('div');
  burst.className = 'trump-burst suit-' + suit;
  burst.style.left = tc.x + 'px';
  burst.style.top  = tc.y + 'px';
  burst.textContent = SUIT_SYM[suit];
  burst.setAttribute('aria-hidden', 'true');
  animLayer.appendChild(burst);
  const a = burst.animate([
    { transform: 'translate(-50%,-50%) scale(0)', opacity: 0 },
    { transform: 'translate(-50%,-50%) scale(1.4)', opacity: 1, offset: 0.4 },
    { transform: 'translate(-50%,-50%) scale(1)', opacity: 0.9, offset: 0.6 },
    { transform: 'translate(-50%,-50%) scale(0.8)', opacity: 0 },
  ], { duration: 900 * animScale(), easing: 'cubic-bezier(0.22,1,0.36,1)', fill: 'forwards' });
  a.onfinish = a.oncancel = () => burst.remove();
}

function clearAllCards() {
  if (!animLayer) return;
  animLayer.querySelectorAll('.anim-card, .deck-pile, .trump-burst').forEach(e => e.remove());
  for (const key in CARD_REGISTRY) delete CARD_REGISTRY[key];
  for (const dp of ['west', 'north', 'east']) { OPP_STUBS[dp] = []; OPP_STAMP[dp] = ''; }
  HAND.order = []; HAND.legal = new Set(); HAND.armed = null;
}

/** Remove registered card elements whose keys are not in `validKeys`,
 *  plus any orphaned card nodes left behind by interrupted animations. */
function cleanupRegistry(validKeys) {
  for (const key of Object.keys(CARD_REGISTRY)) {
    if (!validKeys.has(key)) {
      CARD_REGISTRY[key].el.remove();
      delete CARD_REGISTRY[key];
    }
  }
  animLayer.querySelectorAll('.anim-card[data-key]').forEach(el => {
    const k = el.dataset.key;
    if (!CARD_REGISTRY[k] || CARD_REGISTRY[k].el !== el) el.remove();
  });
}
