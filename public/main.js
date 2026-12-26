import * as S from './sprites.js';
import { createGame, calm } from './engine.js';
import * as sound from './sound.js';
import { ATTACKS, along, api, must, newActors, placeOrder, toGeo } from './net.js';

const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const paint = (canvas, img) => { canvas.width = img.width; canvas.height = img.height; canvas.getContext('2d').drawImage(img, 0, 0); return canvas; };
const game = createGame($('#game'));
const scene = (s) => (document.body.dataset.scene = s);

/* ---------- heads-up display ---------- */
for (let i = 0; i < 5; i++) $('#heat').append(paint(document.createElement('canvas'), S.chilli));
game.onChange = () => {
  $('#coins').textContent = game.coins;
  $('#score').textContent = game.score;
  [...$('#heat').children].forEach((n, i) => n.classList.toggle('out', i >= game.hot));
  $('.heat').setAttribute('aria-label', `Food heat ${game.hot} of 5`);
};
let talkId = 0;
function type(node, words, done) { // types a line out letter by letter
  const id = ++talkId;
  if (calm) { node.textContent = words; return; }
  let i = 0;
  const next = () => { if (id !== talkId) return; i += 2; node.textContent = words.slice(0, i); if (i % 6 === 0) sound.play('talk'); if (i < words.length) setTimeout(next, 28); else done?.(); };
  next();
}
const say = (words, who = 'tomato', mood) => { $('#say').textContent = words; paint($('#face'), who === 'chef' ? S.chef(0) : who === 'dadi' ? S.dadi(0) : S.headSprite(who, mood)); };
let t0 = 0;
function log(words) {
  const li = document.createElement('li'), time = document.createElement('time'), span = document.createElement('span');
  time.textContent = `${((Date.now() - t0) / 1000).toFixed(1)}s`; span.textContent = words;
  li.append(time, span); $('#log').prepend(li);
}
const STEPS = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];
function setStatus(s) {
  document.body.dataset.status = s;
  document.querySelectorAll('#steps li').forEach((li) => li.classList.toggle('on', STEPS.indexOf(li.dataset.s) <= STEPS.indexOf(s)));
}

/* ---------- the order: real calls, in the order the game shows them ---------- */
const HOME = { x: 1200, y: -600 }, KITCHEN = { x: 0, y: 0 };
const START = [[-600, 300], [300, 900], [900, 600], [-900, -600], [-1200, 600], [600, -900], [-300, -900], [1200, 300]];
let current = null, stream = null;
function follow(id, token) {
  stream?.close();
  stream = new EventSource(`/api/orders/${id}/track?token=${token}`);
  let last = '';
  return new Promise((delivered) => {
    const on = (ev) => {
      const e = JSON.parse(ev.data);
      $('#eta').textContent = e.status === 'DELIVERED' ? '0' : e.eta_minutes ?? '--';
      if (e.status !== last) { last = e.status; setStatus(e.status); log(`Order is ${e.status.replace('_', ' ').toLowerCase()}`); }
      if (e.status === 'DELIVERED') { stream.close(); delivered(); }
    };
    for (const n of ['snapshot', 'status', 'location', 'eta']) stream.addEventListener(n, on);
  });
}
async function waitForOffer(riders, skip) {
  for (let i = 0; i < 60; i++) {
    const all = await Promise.all(riders.map(async (r, index) => ({ r, index, offer: (await must('GET', `/api/riders/${r.id}/offers`, { token: r.token })).offers[0] })));
    const hit = all.find((x) => x.offer && x.r !== skip);
    if (hit) return hit;
    await sleep(250);
  }
  throw new Error('No rider was offered the order in time. Try again.');
}
/** While something moves on screen, its position goes to the server about twice a second. */
async function reporting(rider, near, from, to, progress, moving) {
  let live = true, pings = 0, failed = null;
  const send = async (t) => { await must('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: toGeo(near, along(from, to, t)) }); pings++; };
  const loop = (async () => { while (live) { await send(progress()).catch((e) => (failed = e)); await sleep(450); } })();
  await moving;
  live = false;
  await loop;
  await send(1);
  if (failed && !pings) throw failed;
  log(`${pings} position updates received`);
}

let busy = false;
async function run() {
  if (busy) return;
  busy = true;
  $('#result').hidden = true;
  $('#start').disabled = true;
  $('#log').replaceChildren();
  setStatus('IDLE'); $('#eta').textContent = '--';
  t0 = Date.now();
  game.reset();
  scene('kitchen');
  $('#live').scrollIntoView();
  document.activeElement?.blur();
  const nope = $('#decline').checked;
  try {
    say('Sending eight riders out into the city.');
    const who = await newActors({ riders: START.length, restaurants: 1, customers: 1 }), near = who.near;
    const veg = ['tomato', 'carrot', 'lemon', 'onion', 'brinjal', 'carrot', 'lemon', 'onion'];
    const riders = START.map(([x, y], i) => ({ ...who.riders[i], x, y, veg: veg[i] }));
    if (nope) [riders[0].veg, riders[1].veg, riders[6].veg] = ['lemon', 'tomato', 'tomato'];
    await Promise.all(riders.map((r) => must('POST', `/api/riders/${r.id}/location`, { token: r.token, body: toGeo(near, r) })));
    log(`${riders.length} riders online`);

    const placed = await placeOrder(who, toGeo(near, HOME));
    if (!placed.ok) throw new Error(placed.body.error?.message ?? 'The order was not accepted.');
    const order = placed.body;
    current = { id: order.id, token: who.customers[0].token };
    const delivered = follow(order.id, current.token);
    say(`Two masala dosas, ₹${order.total}. No payment, no cooking!`, 'chef');
    await sleep(1900);

    await must('POST', `/api/eval/orders/${order.id}/pay`, { body: {} });
    log('Signed payment verified');
    sound.play('coin'); game.cooking = 1; game.skyTo = 0.15;
    say('Paid! Two dosas on the pan.', 'chef');
    await sleep(2300);

    await must('POST', `/api/orders/${order.id}/status`, { token: who.restaurants[0].token, body: { status: 'READY' } });
    sound.play('bell'); game.cooking = 0; game.bell = 1.2;
    say('Order up! Who’s nearest?', 'chef');
    await sleep(700);
    game.radar = { riders, chosen: null };
    await sleep(900);
    let hit = await waitForOffer(riders);
    game.radar.chosen = { index: hit.index, distance: hit.offer.distance_m };
    log(`Offer sent to the nearest rider, ${hit.offer.distance_m} m away`);
    say(`You’re ${hit.offer.distance_m} m away. Will you take it?`, hit.r.veg);
    await sleep(1900);
    if (nope) {
      await must('POST', `/api/riders/${hit.r.id}/offers/${hit.offer.offer_id}/reject`, { token: hit.r.token });
      riders[hit.index].no = true; game.radar.chosen = null;
      sound.play('hurt'); log('They said no'); say('Nope. I’m on my lunch break.', hit.r.veg, 'no');
      await sleep(1500);
      hit = await waitForOffer(riders, hit.r);
      riders[hit.index].veg = 'tomato';
      game.radar.chosen = { index: hit.index, distance: hit.offer.distance_m };
      log(`Offer moved to the next rider, ${hit.offer.distance_m} m away`);
      say(`Next rider: ${hit.offer.distance_m} m away.`);
      await sleep(1700);
    }
    const me = hit.r;
    await must('POST', `/api/riders/${me.id}/offers/${hit.offer.offer_id}/accept`, { token: me.token });
    log('You accepted. Nobody else can take it now');
    sound.play('power');
    say('It’s mine! On my way to the kitchen.');
    game.radar = null;
    const away = game.toKitchen(), x0 = game.x;
    await reporting(me, near, me, KITCHEN, () => Math.min(1, (game.x - x0) / (-4 - x0)), away);
    await sleep(500);
    await must('POST', `/api/orders/${order.id}/status`, { token: me.token, body: { status: 'PICKED_UP' } });
    scene('ride');
    say(matchMedia('(pointer: coarse)').matches ? 'Picked up! Tap to jump.' : 'Picked up! Space to jump, arrows for speed.');
    await reporting(me, near, KITCHEN, HOME, game.progress, game.ride());
    await must('POST', `/api/orders/${order.id}/status`, { token: me.token, body: { status: 'DELIVERED' } });
    await Promise.race([delivered, sleep(4000)]);
    game.delivered();
    scene('done');
    say('Still hot! Bless you, little tomato.', 'dadi');
    await sleep(1900);
    results(order);
  } catch (err) {
    stream?.close();
    game.radar = null; game.scene = 'title'; game.cooking = 0;
    scene('error');
    say(err.message, 'tomato', 'no');
    $('#rank').textContent = '?'; $('#rank-line').textContent = 'That ride broke down'; $('#tally').replaceChildren(); $('#result').hidden = false;
  } finally {
    busy = false;
    $('#start').disabled = false;
  }
}
function results(order) {
  const share = game.coins / game.total, rank = game.hot === 5 && share > 0.7 ? 'S' : game.hot >= 4 && share > 0.45 ? 'A' : game.hot >= 3 ? 'B' : 'C';
  const bonus = game.hot * 250; game.score += bonus; game.onChange();
  $('#rank').textContent = rank;
  $('#rank-line').textContent = game.autopilot ? 'Autopilot delivered!' : { S: 'Piping hot!', A: 'Nice and warm!', B: 'Delivered!', C: 'A bit shaken up!' }[rank];
  const rows = [['Coins', `${game.coins}/${game.total}`], ['Bugs squashed', game.bugs], ['Heat bonus', bonus], ['Score', game.score], ['Order total', `Rs ${order.total}`], ['Server status', 'Delivered']];
  $('#tally').replaceChildren(...rows.flatMap(([k, v]) => { const dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = k; dd.textContent = v; return [dt, dd]; }));
  if (!game.autopilot) best(game.score);
  $('#result').hidden = false;
  $('#again').focus({ preventScroll: true });
}
function best(score) {
  let top = 0;
  try { top = Number(localStorage.getItem('tomato-best')) || 0; if (score > top) localStorage.setItem('tomato-best', (top = score)); } catch { top = score ?? 0; }
  if (top) $('#best').textContent = top;
}
best(0);
$('#start').addEventListener('click', run);
$('#again').addEventListener('click', run);

/* ---------- controls. Until the first key or tap, the rider drives itself ---------- */
const takeOver = () => { if (game.scene === 'ride' && game.autopilot) { game.autopilot = false; say('You have the handlebars!'); } };
const riding = () => game.scene === 'ride';
const hop = () => { if (riding()) { takeOver(); game.jump(); } };
addEventListener('keydown', (e) => {
  if (!riding() || e.target.matches?.('input')) return;
  const k = e.key;
  if ([' ', 'ArrowUp', 'w', 'W'].includes(k)) { e.preventDefault(); if (!e.repeat) hop(); }
  if (['ArrowRight', 'd', 'D'].includes(k)) { e.preventDefault(); takeOver(); game.right = true; }
  if (['ArrowLeft', 'a', 'A'].includes(k)) { e.preventDefault(); takeOver(); game.left = true; }
});
addEventListener('keyup', (e) => {
  if ([' ', 'ArrowUp', 'w', 'W'].includes(e.key)) game.release();
  if (['ArrowRight', 'd', 'D'].includes(e.key)) game.right = false;
  if (['ArrowLeft', 'a', 'A'].includes(e.key)) game.left = false;
});
$('#screen').addEventListener('pointerdown', hop);
$('#hop').addEventListener('pointerdown', hop);
addEventListener('pointerup', () => { game.release(); game.right = game.left = false; });
addEventListener('pointercancel', () => { game.release(); game.right = game.left = false; });
$('#fast').addEventListener('pointerdown', () => { takeOver(); game.right = true; });
$('#slow').addEventListener('pointerdown', () => { takeOver(); game.left = true; });
$('#sound').addEventListener('click', (e) => { const on = sound.toggle(); e.currentTarget.setAttribute('aria-pressed', on); e.currentTarget.textContent = on ? 'Sound on' : 'Sound off'; e.currentTarget.blur(); });

/* ---------- world map ---------- */
const STOPS = [
  { n: 'Placed', at: [44, 92], lead: 'Tap twice, pay once.', text: 'Phones lose signal and thumbs get impatient. Every order carries a key, and the same key always returns the same order, even when twenty copies land in the same instant.' },
  { n: 'Accepted', at: [122, 50], lead: 'No payment, no cooking.', text: 'The kitchen only hears about an order after the payment provider sends a signed message. A forged signature is refused, an old one is refused, and a repeated one changes nothing.' },
  { n: 'Ready', at: [200, 96], lead: 'One rider gets the offer.', text: 'A worker looks for riders seen in the last minute, nearest first, and reserves a slot for the best one. They have thirty seconds. Silence passes the order on, and a late yes gets a polite no.' },
  { n: 'Picked up', at: [278, 48], lead: 'Every turn, as it happens.', text: 'The rider’s phone reports its position every five seconds. Your screen gets it straight away, with an ETA worked out again each time. If they carry two orders, yours counts the other stop.' },
  { n: 'Delivered', at: [356, 90], lead: 'The slot opens again.', text: 'The moment the food changes hands, that rider is free, and the order that has waited longest nearby is offered to them.' },
];
const path = []; // dots between stops
STOPS.forEach((s, i) => { const q = STOPS[i + 1]; if (q) for (let k = 0; k < 26; k++) { const t = k / 26, e = t * t * (3 - 2 * t); path.push([s.at[0] + (q.at[0] - s.at[0]) * t, s.at[1] + (q.at[1] - s.at[1]) * e]); } });
path.push(STOPS[4].at);
const token = { at: 0, to: 0 };
const hero = [S.riderSprite('tomato', 0), S.riderSprite('tomato', 1)];
const land = (() => {
  const cv = document.createElement('canvas'); cv.width = 400; cv.height = 150;
  const c = cv.getContext('2d'); let seed = 5; const r = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  S.px(c, '#2f7de0', [0, 0, 400, 150]); for (let i = 0; i < 90; i++) S.px(c, '#6fb6ff', [Math.floor(r() * 400), Math.floor(r() * 150), 5, 1]);
  const isle = [[44, 92, 34, '#ffe08a', '#e0b25a'], [122, 52, 36, '#6fd06a', '#3f9a4c'], [200, 96, 38, '#ffb27a', '#d9804a'], [278, 52, 38, '#6fd06a', '#3f9a4c'], [356, 92, 34, '#f7b5d3', '#cf7ba3']];
  const blob = (x, y, w, col, d) => { for (let j = -1; j <= 1; j++) S.disc(c, x + j * Math.floor(w * 0.45), y + d + (j ? 2 : 0), Math.floor(w * (j ? 0.52 : 0.68)), col); };
  for (const [x, y, w] of isle) blob(x, y, w + 6, '#bfe4ff', 5); for (const [x, y, w, , d] of isle) blob(x, y, w, d, 5); for (const [x, y, w, t] of isle) blob(x, y, w, t, 0);
  path.forEach(([x, y], i) => { if (i % 2 === 0) { S.px(c, S.INK, [Math.round(x) - 2, Math.round(y) - 1, 5, 4]); S.px(c, '#fff', [Math.round(x) - 1, Math.round(y), 3, 2]); } });
  const tree = (x, y) => { S.disc(c, x, y, 5, S.INK); S.disc(c, x, y, 4, '#2f8a3c'); S.px(c, '#8fe36d', [x - 2, y - 3, 2, 2]); S.px(c, '#6b4a2f', [x, y + 5, 2, 3]); };
  for (const [x, y] of [[100, 36], [146, 62], [96, 62], [256, 32], [302, 64], [252, 64], [300, 34]]) tree(x, y);
  const put = (draw, w, h, x, y) => c.drawImage(S.sprite(w, h, draw), x, y);
  put((k) => { S.px(k, '#4a44c4', [0, 0, 14, 22]); S.px(k, '#bfe9ff', [2, 3, 10, 13]); S.px(k, '#e8343f', [4, 7, 6, 5]); S.px(k, '#fff', [6, 18, 2, 2]); }, 14, 22, 22, 62);
  put((k) => { S.px(k, '#e8343f', [0, 8, 26, 16]); S.px(k, '#fff4dd', [0, 5, 26, 4]); S.px(k, '#7a4a35', [18, 0, 4, 6]); S.px(k, '#ffb347', [4, 13, 11, 6]); S.px(k, '#2f9e8f', [18, 13, 5, 11]); }, 26, 24, 109, 14);
  put((k) => { S.disc(k, 10, 10, 9, '#ffd23e'); S.px(k, '#c47f0c', [1, 16, 19, 3]); S.px(k, '#fff6bd', [5, 4, 3, 5]); S.px(k, '#e8343f', [9, 0, 3, 3], [9, 19, 3, 2]); }, 21, 21, 166, 70);
  put((k) => { S.px(k, '#3f4568', [0, 0, 22, 18]); S.px(k, '#ffd23e', [10, 1, 2, 4], [10, 7, 2, 4], [10, 13, 2, 4]); S.px(k, '#fff', [1, 0, 1, 18], [20, 0, 1, 18]); }, 22, 18, 290, 18);
  put((k) => { S.px(k, '#ffd98a', [2, 10, 22, 16]); for (let i = 0; i < 8; i++) S.px(k, '#d9447a', [12 - i * 1.5 | 0, 2 + i, 3 + i * 3, 1]); S.px(k, '#4a44c4', [10, 16, 6, 10]); S.px(k, '#a7d3f5', [4, 14, 4, 4], [18, 14, 4, 4]); }, 27, 26, 368, 54);
  return cv;
})();
STOPS.forEach((s, i) => {
  const b = document.createElement('button');
  b.type = 'button'; b.textContent = s.n;
  b.style.left = `${s.at[0] / 4}%`; b.style.top = `${((s.at[1] + 6) / 130) * 100}%`;
  b.addEventListener('click', () => goTo(i, true));
  $('#nodes').append(b);
});
function goTo(i, noise) {
  token.to = i * 26;
  [...$('#nodes').children].forEach((b, n) => b.setAttribute('aria-pressed', n === i));
  const [h, lead, p] = $('#stop').children;
  h.textContent = STOPS[i].n; lead.textContent = STOPS[i].lead; p.textContent = STOPS[i].text;
  if (noise) sound.play('jump');
}
goTo(0);

/* ---------- boss fights ---------- */
const FOES = [
  { id: 'twins', n: 'Twenty Twins', plan: 'Sends the same order twenty times in the same instant, hoping for twenty dosas.', shots: 20, color: '#8fe36d' },
  { id: 'forger', n: 'The Forger', plan: 'Sends a “paid” message signed with the wrong secret.', shots: 1, color: '#ffd23e' },
  { id: 'echo', n: 'Echo', plan: 'Records a genuine payment and plays it back a second time.', shots: 2, color: '#c9e6ff' },
  { id: 'skipper', n: 'Time Skipper', plan: 'Claims the food has arrived before anyone has cooked it.', shots: 1, color: '#ff8a2b' },
  { id: 'snoop', n: 'The Snoop', plan: 'A rider with no part in the order tries to read its details.', shots: 1, color: '#ff8fc0' },
];
const ART = Object.fromEntries(FOES.map((f) => [f.id, [0, 1].map((k) => S.BOSS[f.id](k))]));
const ring = { foe: 0, shots: [], bits: [], shield: 0, stamp: null, beaten: new Set(), hitAt: 0, busy: false, t: 0 };
FOES.forEach((f, i) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.append(paint(document.createElement('canvas'), ART[f.id][0]), Object.assign(document.createElement('span'), { textContent: f.n }));
  b.addEventListener('click', () => !ring.busy && choose(i));
  $('#bosses').append(b);
});
function choose(i) {
  ring.foe = i; ring.stamp = null; ring.shots = []; ring.hitAt = 0;
  [...$('#bosses').children].forEach((b, n) => { b.setAttribute('aria-pressed', n === i); b.classList.toggle('beaten', ring.beaten.has(FOES[n].id)); });
  $('#boss-name').textContent = FOES[i].n; $('#boss-text').textContent = FOES[i].plan;
  $('#attack').textContent = 'Send the attack'; $('#attack').disabled = false;
}
choose(0);
const boom = (x, y, colors, n) => { for (let i = 0; i < n; i++) { const a = Math.random() * 6.28, v = 20 + Math.random() * 90; ring.bits.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 30, life: 0.5 + Math.random() * 0.6, color: colors[i % colors.length] }); } };
$('#attack').addEventListener('click', async () => {
  if (ring.busy) return;
  const f = FOES[ring.foe];
  ring.busy = true; ring.stamp = null; ring.hitAt = 0; $('#attack').disabled = true;
  $('#boss-text').textContent = 'Attack on its way to the server…';
  for (let i = 0; i < f.shots; i++) ring.shots.push({ x: 262, y: f.shots > 2 ? 34 + ((i * 37) % 68) : 66 + i * 14, delay: f.shots > 2 ? i * 0.035 : i * 0.45, color: f.color, dir: -1 });
  sound.play('zap');
  let r;
  try { [r] = await Promise.all([ATTACKS[f.id](), sleep(f.shots > 2 ? 2100 : 1600)]); } catch (e) { r = { held: null, stamp: 'NO REPLY', text: e.message }; }
  ring.stamp = { s: r.stamp, good: r.held, t: ring.t };
  $('#boss-text').textContent = r.text;
  if (r.held) {
    ring.shots.push({ x: 96, y: 70, delay: 0.25, color: '#7dff9a', dir: 1, big: true });
    await sleep(950);
    ring.hitAt = ring.t; ring.beaten.add(f.id); boom(292, 70, [f.color, '#fff', '#e8343f', '#ffd23e'], 70); sound.play('boom');
    $('#bosses').children[ring.foe].classList.add('beaten');
    if (ring.beaten.size === FOES.length) $('#boss-text').textContent = `${r.text} That’s all five. The server is undefeated.`;
  }
  $('#attack').textContent = 'Attack again'; $('#attack').disabled = false; ring.busy = false;
});
function drawRing(c, dt) {
  ring.t += dt; const t = ring.t, f = FOES[ring.foe], f2 = calm ? 0 : Math.floor(t * 4) % 2, dead = ring.hitAt > 0;
  S.px(c, '#241433', [0, 0, 360, 140]); for (let i = 0; i < 46; i++) S.px(c, i % 5 ? '#6d4a8c' : '#fff', [(i * 83) % 360, (i * 47) % 92, 1, 1]);
  for (let i = 0; i < 9; i++) { const h = 22 + ((i * 29) % 34); S.px(c, '#3a2352', [i * 42 - 6, 112 - h, 34, h]); S.px(c, '#4d3068', [i * 42 - 6, 112 - h, 34, 2]); }
  S.px(c, '#7a4a8f', [0, 112, 360, 4]); S.px(c, '#4d2c62', [0, 116, 360, 24]); for (let x = 0; x < 360; x += 24) S.px(c, '#35204a', [x, 118, 1, 22], [x + 12, 128, 1, 12]);
  c.drawImage(S.tower, 26, 34); S.text(c, 'SERVER', 39, 25, '#7dff9a', 1);
  const sh = ring.shield; ring.shield = Math.max(0, sh - dt * 2.4);
  for (let y = -44; y <= 44; y += 2) { const x = 84 + Math.round(Math.sqrt(1 - (y / 46) ** 2) * 16); c.fillStyle = `rgba(125,255,154,${0.35 + sh * 0.65})`; c.fillRect(x, 72 + y, 2 + Math.round(sh * 3), 2); }
  const img = ART[f.id][f2], bob = calm ? 0 : Math.round(Math.sin(t * 3) * 3);
  if (!dead) { c.drawImage(img, 292 - (img.width >> 1), 110 - img.height + bob); S.px(c, '#0006', [272, 113, 40, 2]); }
  else if (t - ring.hitAt > 0.5) { S.text(c, 'BEATEN', 269, 98, '#ff8fa8', 2, S.INK); }
  const hp = dead ? 0 : 1; S.px(c, S.INK, [250, 12, 84, 9]); S.px(c, '#e8343f', [252, 14, 80 * hp, 5]); if (hp) S.px(c, '#ff9d9d', [252, 14, 80, 1]);
  for (const s of ring.shots) {
    if ((s.delay -= dt) > 0) continue;
    s.x += s.dir * 190 * dt;
    if (s.dir < 0 && s.x < 106) { s.gone = true; ring.shield = 1; boom(104, s.y, [s.color, '#7dff9a'], 5); sound.play('block'); }
    if (s.dir > 0 && s.x > 286) s.gone = true;
    S.disc(c, Math.round(s.x), Math.round(s.y), s.big ? 6 : 4, S.INK); S.disc(c, Math.round(s.x), Math.round(s.y), s.big ? 5 : 3, s.color); S.px(c, '#fff', [Math.round(s.x) - 1, Math.round(s.y) - 2, 2, 1]);
    S.px(c, s.color, [Math.round(s.x - s.dir * 8), Math.round(s.y), 3, 1], [Math.round(s.x - s.dir * 13), Math.round(s.y) + 1, 2, 1]);
  }
  ring.shots = ring.shots.filter((s) => !s.gone);
  for (const b of ring.bits) { b.x += b.vx * dt; b.y += b.vy * dt; b.vy += 160 * dt; b.life -= dt; S.px(c, b.color, [Math.round(b.x), Math.round(b.y), 2, 2]); }
  ring.bits = ring.bits.filter((b) => b.life > 0);
  if (ring.stamp) { const { s, good } = ring.stamp, size = calm || t - ring.stamp.t > 0.12 ? 5 : 7, w = S.textWidth(s, size), x = Math.round(186 - w / 2); S.px(c, S.INK, [x - 8, 40, w + 16, size * 5 + 14]); S.px(c, good ? '#7dff9a' : '#ff8080', [x - 6, 42, w + 12, size * 5 + 10]); S.text(c, s, x, 47, S.INK, size); }
}

/* ---------- the control room ---------- */
const npc = $('#npc').getContext('2d', { willReadFrequently: true });
function drawNpc(t) {
  const c = npc, blink = !calm && t % 3.4 < 0.14, talking = !calm && $('#answer').dataset.on === '1' && Math.floor(t * 9) % 2;
  S.px(c, '#2f6f8f', [0, 0, 60, 60]); for (let i = 0; i < 4; i++) S.px(c, '#3f88a8', [4 + i * 14, 6, 10, 8]); for (let i = 0; i < 4; i++) S.px(c, ['#7dff9a', '#ffd23e', '#ff8fa8', '#7dff9a'][(i + Math.floor(t)) % 4], [6 + i * 14, 9, 3, 2]);
  S.px(c, S.INK, [11, 45, 38, 15]); S.px(c, '#d9447a', [12, 46, 36, 14]); S.px(c, '#ffd23e', [28, 46, 4, 14]);
  S.disc(c, 30, 27, 18, S.INK); S.disc(c, 30, 26, 16, '#3a2030'); S.px(c, '#3a2030', [14, 28, 6, 18], [41, 28, 6, 18]); S.disc(c, 30, 29, 13, '#c98550'); S.px(c, '#3a2030', [18, 15, 25, 7]); S.px(c, '#e8343f', [29, 23, 3, 3]);
  if (blink) S.px(c, S.INK, [22, 31, 5, 1], [34, 31, 5, 1]); else { S.px(c, '#fff', [22, 28, 5, 6], [34, 28, 5, 6]); S.px(c, S.INK, [24, 29, 3, 5], [35, 29, 3, 5]); }
  S.px(c, '#a02a42', talking ? [27, 37, 7, 4] : [26, 37, 9, 1], [25, 36, 1, 1], [35, 36, 1, 1], [28, 38, 5, 1]); S.px(c, S.INK, [12, 22, 4, 12], [45, 22, 4, 12], [14, 12, 33, 2]); S.px(c, '#7dffea', [13, 24, 2, 8], [46, 24, 2, 8]); S.px(c, S.INK, [14, 34, 2, 6], [15, 40, 9, 2]); S.px(c, '#e8343f', [24, 39, 3, 3]);
}
let asking = false;
async function ask(question) {
  question = question.trim();
  if (!question || asking) return;
  asking = true;
  $('#q-echo').hidden = false; $('#q-echo').textContent = question;
  $('#answer').textContent = 'Let me look that up…';
  let words = 'I don’t see an order yet. Ride one at the top of the page and ask again.';
  if (current) try { words = (await must('POST', '/api/support/ask', { token: current.token, body: { question, order_id: current.id } })).answer; } catch (e) { words = e.message; }
  $('#answer-live').textContent = words;
  $('#answer').dataset.on = '1';
  type($('#answer'), words, () => ($('#answer').dataset.on = '0'));
  asking = false;
}
$('#ask-form').addEventListener('submit', (e) => { e.preventDefault(); ask($('#q').value); $('#q').value = ''; });
$('#chips').addEventListener('click', (e) => e.target.matches('button') && ask(e.target.textContent));

/* ---------- one clock for the smaller screens, drawn only while in view ---------- */
const seen = new Set();
const eye = new IntersectionObserver((list) => list.forEach((x) => (x.isIntersecting ? seen.add(x.target.id) : seen.delete(x.target.id))));
['map', 'ring', 'npc'].forEach((id) => eye.observe($(`#${id}`)));
const mapCtx = $('#map').getContext('2d', { alpha: false, willReadFrequently: true }), ringCtx = $('#ring').getContext('2d', { alpha: false, willReadFrequently: true });
let then = 0;
function tick(now) {
  const dt = Math.min(0.05, (now - then) / 1000); then = now;
  if (seen.has('map')) {
    const d = token.to - token.at; token.at = calm ? token.to : token.at + Math.sign(d) * Math.min(Math.abs(d), dt * 46);
    const [x, y] = path[Math.round(token.at)]; mapCtx.drawImage(land, 0, 0);
    for (const s of STOPS) { S.disc(mapCtx, ...s.at, 7, S.INK); S.disc(mapCtx, ...s.at, 5, '#ffd23e'); S.disc(mapCtx, ...s.at, 2, '#e8343f'); }
    const moving = Math.abs(d) > 0.5, img = hero[moving ? Math.floor(now / 80) % 2 : 0], bx = Math.round(x) - 18, by = Math.round(y) - 34 - (calm ? 0 : Math.floor(now / 300) % 2);
    if (d < -0.5) { mapCtx.save(); mapCtx.translate(bx + 36, by); mapCtx.scale(-1, 1); mapCtx.drawImage(img, 0, 0); mapCtx.restore(); } else mapCtx.drawImage(img, bx, by);
  }
  if (seen.has('ring')) drawRing(ringCtx, dt);
  if (seen.has('npc')) drawNpc(now / 1000);
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
say('The riders are out there. Give them something to carry.');
