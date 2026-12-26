const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NS = 'http://www.w3.org/2000/svg';
const el = (name, attrs = {}, parent) => {
  const n = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  parent?.append(n);
  return n;
};

async function api(method, path, { token, body, headers } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { 'content-type': 'application/json' }), ...headers },
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error('The server can’t be reached. Check that it is running, then try again.');
  }
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body: json };
}
/** For calls that have to work: turns an error reply into a message worth reading. */
async function must(...args) {
  const r = await api(...args);
  if (!r.ok) throw new Error(r.body.error?.message ?? `The server answered ${r.status}.`);
  return r.body;
}
async function newActors(o) {
  const near = { lat: 12.85 + Math.random() * 0.25, lng: 77.45 + Math.random() * 0.3 };
  const r = await api('POST', '/api/eval/actors', { body: { near, rider_capacity: 2, ...o } });
  if (r.status === 404) throw new Error('The demo is switched off on this server. Start it with EVAL_HOOKS_ENABLED=true.');
  if (!r.ok) throw new Error(r.body.error?.message ?? 'The demo could not start.');
  return { ...r.body, near };
}
const placeOrder = (who, drop, key = crypto.randomUUID()) =>
  api('POST', '/api/orders', {
    token: who.customers[0].token, headers: { 'Idempotency-Key': key },
    body: { restaurant_id: who.restaurants[0].id, items: [{ name: 'Masala Dosa', qty: 2 }], drop },
  });

/* ---------- map: a small grid city, 300 m between streets, kitchen at the centre ---------- */
const STREET = 300;
const HOME = { x: 1200, y: -600 };
const map = $('#map');
const city = el('g', {}, map);
const routeLayer = el('g', {}, map);
const pins = el('g', {}, map);
const riderLayer = el('g', {}, map);
const parks = new Set(['-3,1', '-2,1', '2,-3', '4,2', '-5,-3']);
const water = new Set(['3,1', '4,1', '-4,-2', '-1,2']);
const warm = new Set(['0,0', '1,-2', '-3,-1', '2,2', '-5,2', '-1,-3', '3,-1']);
for (let i = -12; i < 12; i++)
  for (let j = -9; j < 9; j++) {
    const k = `${i},${j}`;
    el('rect', { x: i * STREET + 24, y: j * STREET + 24, width: STREET - 48, height: STREET - 48, rx: 26, class: `block ${parks.has(k) ? 'park' : water.has(k) ? 'water' : warm.has(k) ? 'warm' : ''}` }, city);
  }
function pin(kind, p, label) {
  const g = el('g', { class: `pin ${kind}`, transform: `translate(${p.x} ${p.y})` }, pins);
  el('rect', { x: -52, y: -52, width: 104, height: 104, rx: 24 }, g);
  el('text', { y: -86 }, g).textContent = label;
}
pin('kitchen', { x: 0, y: 0 }, 'Kitchen');
pin('home', HOME, 'You');

const START = [[-600, 300], [300, 900], [900, 600], [-900, -600], [-1200, 600], [600, -900], [-300, -900], [1200, 300]];
let near = { lat: 12.97, lng: 77.59 };
const toGeo = (p) => ({ lat: near.lat - p.y / 111195, lng: near.lng + p.x / (111195 * Math.cos((near.lat * Math.PI) / 180)) });
const toMap = (g) => ({ x: (g.lng - near.lng) * 111195 * Math.cos((near.lat * Math.PI) / 180), y: (near.lat - g.lat) * 111195 });

let riders = [];
function drawRiders() {
  riderLayer.replaceChildren();
  routeLayer.replaceChildren();
  riders = START.map(([x, y]) => {
    const g = el('g', { class: 'rider' }, riderLayer);
    el('circle', { r: 46 }, g);
    const r = { x, y, g };
    moveMark(r, r);
    return r;
  });
}
function moveMark(r, p) { r.g.style.transform = `translate(${p.x}px, ${p.y}px)`; }
drawRiders();

/** Points every 100 m along the streets, first across and then down. */
function streets(a, b) {
  const pts = [];
  const go = (from, to) => {
    const n = Math.max(1, Math.round(Math.hypot(to.x - from.x, to.y - from.y) / 100));
    for (let i = 1; i <= n; i++) pts.push({ x: from.x + ((to.x - from.x) * i) / n, y: from.y + ((to.y - from.y) * i) / n });
  };
  const corner = { x: b.x, y: a.y };
  if (a.x !== b.x) go(a, corner);
  if (a.y !== b.y) go(corner, b);
  return pts;
}
const drawRoute = (from, pts) => routeLayer.replaceChildren(el('path', { class: 'route', d: `M${from.x} ${from.y}` + pts.map((p) => `L${p.x} ${p.y}`).join('') }));

/* ---------- tracker ---------- */
const ORDER = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];
let t0 = 0;
function log(text) {
  const li = document.createElement('li');
  const time = document.createElement('time');
  time.textContent = `${((Date.now() - t0) / 1000).toFixed(1)}s`;
  const span = document.createElement('span');
  span.textContent = text;
  li.append(time, span);
  $('#log').prepend(li);
}
const say = (text) => ($('#headline').textContent = text);
function setStatus(s) {
  document.body.dataset.status = s;
  document.querySelectorAll('#steps li').forEach((li) => li.classList.toggle('on', ORDER.indexOf(li.dataset.s) <= ORDER.indexOf(s)));
}
function setEta(e) {
  if (e.status === 'DELIVERED') { $('#eta').textContent = '0'; $('#eta-unit').textContent = 'minutes. Enjoy!'; return; }
  $('#eta').textContent = e.eta_minutes;
  $('#eta-unit').textContent = e.eta_minutes === 1 ? 'minute to go' : 'minutes to go';
}

let current = null; // { id, token }
let stream = null;
function follow(id, token) {
  stream?.close();
  stream = new EventSource(`/api/orders/${id}/track?token=${token}`);
  let last = '';
  const on = (ev) => {
    const e = JSON.parse(ev.data);
    setEta(e);
    // The marker follows the server's events, not the script that drives the rider.
    const mine = riders.find((r) => r.id === e.rider_id);
    if (mine && e.location) moveMark(mine, toMap(e.location));
    if (e.status !== last) { last = e.status; setStatus(e.status); log(`Order is ${e.status.replace('_', ' ').toLowerCase()}`); }
    if (e.status === 'DELIVERED') stream.close();
  };
  for (const name of ['snapshot', 'status', 'location', 'eta']) stream.addEventListener(name, on);
}

async function waitForOffer(skip) {
  for (let i = 0; i < 60; i++) {
    const all = await Promise.all(riders.map(async (r) => ({ r, offer: (await must('GET', `/api/riders/${r.id}/offers`, { token: r.token })).offers[0] })));
    const hit = all.find((x) => x.offer && x.r !== skip);
    if (hit) return hit;
    await sleep(250);
  }
  throw new Error('No rider was offered the order in time. Try again.');
}
async function ride(r, to) {
  const pts = streets(r, to);
  drawRoute(r, pts);
  for (const p of pts) {
    await must('POST', `/api/riders/${r.id}/location`, { token: r.token, body: toGeo(p) });
    r.x = p.x; r.y = p.y;
    await sleep(380);
  }
}

async function run() {
  const btn = $('#run');
  btn.disabled = true;
  btn.textContent = 'On its way…';
  t0 = Date.now();
  $('#log').replaceChildren();
  drawRiders();
  try {
    say('Sending eight riders out into the city.');
    const who = await newActors({ riders: START.length, restaurants: 1, customers: 1 });
    near = who.near;
    riders.forEach((r, i) => Object.assign(r, who.riders[i]));
    await Promise.all(riders.map((r) => must('POST', `/api/riders/${r.id}/location`, { token: r.token, body: toGeo(r) })));
    log(`${riders.length} riders online`);

    const placed = await placeOrder(who, toGeo(HOME));
    if (!placed.ok) throw new Error(placed.body.error?.message ?? 'The order was not accepted.');
    const order = placed.body;
    current = { id: order.id, token: who.customers[0].token };
    follow(order.id, current.token);
    say(`Two masala dosas, ₹${order.total}. Waiting for the payment.`);
    await sleep(1800);

    await must('POST', `/api/eval/orders/${order.id}/pay`, { body: {} });
    log('Signed payment verified');
    say('Paid. The kitchen is cooking.');
    await sleep(2200);

    say('The food is ready. Looking for the nearest rider.');
    const sweep = el('circle', { r: 1500, class: 'sweep' }, routeLayer);
    await must('POST', `/api/orders/${order.id}/status`, { token: who.restaurants[0].token, body: { status: 'READY' } });
    let { r, offer } = await waitForOffer();
    r.g.classList.add('asked');
    log(`Offer sent to the nearest rider, ${offer.distance_m} m away`);
    say(`Asking the rider ${offer.distance_m} m away.`);
    await sleep(1700);
    if ($('#decline').checked) {
      await must('POST', `/api/riders/${r.id}/offers/${offer.offer_id}/reject`, { token: r.token });
      r.g.classList.remove('asked');
      log('They said no');
      const first = r;
      ({ r, offer } = await waitForOffer(first));
      r.g.classList.add('asked');
      log(`Offer moved to the next rider, ${offer.distance_m} m away`);
      say(`Next up: a rider ${offer.distance_m} m away.`);
      await sleep(1700);
    }
    await must('POST', `/api/riders/${r.id}/offers/${offer.offer_id}/accept`, { token: r.token });
    sweep.remove();
    r.g.classList.replace('asked', 'mine');
    riderLayer.append(r.g);
    log('Rider accepted');
    say('Accepted. Your rider is heading to the kitchen.');
    await ride(r, { x: 0, y: 0 });
    await sleep(500);
    await must('POST', `/api/orders/${order.id}/status`, { token: r.token, body: { status: 'PICKED_UP' } });
    say('Picked up. Your food is on the move.');
    await ride(r, HOME);
    await must('POST', `/api/orders/${order.id}/status`, { token: r.token, body: { status: 'DELIVERED' } });
    routeLayer.replaceChildren();
    say('Delivered. That rider is free for the next order.');
  } catch (err) {
    stream?.close();
    routeLayer.replaceChildren();
    say(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Place another order';
  }
}
$('#run').addEventListener('click', run);

/* ---------- break it ---------- */
let lab; // a separate little world, so these never disturb the order on the map
const getLab = () => (lab ??= newActors({ riders: 2, restaurants: 1, customers: 1 }).catch((e) => { lab = undefined; throw e; }));
async function labOrder(paid) {
  const w = await getLab();
  const r = await placeOrder(w);
  if (!r.ok) throw new Error(r.body.error?.message);
  if (paid) await must('POST', `/api/eval/orders/${r.body.id}/pay`, { body: {} });
  return { w, o: r.body };
}
const refused = (r) => [`${r.status}, ${r.ok ? 'let through' : 'refused'}`, r.body.error?.message ?? ''];
const TRIES = [
  ['Order twenty times at once', 'The same request, twenty copies, all in flight together.', 'Send 20', async () => {
    const w = await getLab();
    const key = crypto.randomUUID();
    const all = await Promise.all(Array.from({ length: 20 }, () => placeOrder(w, undefined, key)));
    const ids = new Set(all.map((r) => r.body.id));
    return [`${all.length} replies, ${ids.size} order${ids.size === 1 ? '' : 's'}`, `${all.filter((r) => r.status === 201).length} created it, the rest got the same one back.`];
  }],
  ['Fake a payment', 'A webhook that says “paid”, signed with the wrong secret.', 'Forge it', async () => {
    const { o } = await labOrder(false);
    return refused(await api('POST', '/api/payments/webhook', {
      headers: { 'X-Signature': `t=${Math.floor(Date.now() / 1000)},v1=${'ab'.repeat(32)}` },
      body: { id: 'evt_fake', type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } },
    }));
  }],
  ['Replay a real payment', 'A genuine event, delivered a second time.', 'Replay it', async () => {
    const { o } = await labOrder(false);
    const body = { event_id: `evt_${crypto.randomUUID()}` };
    await must('POST', `/api/eval/orders/${o.id}/pay`, { body });
    const again = await must('POST', `/api/eval/orders/${o.id}/pay`, { body });
    return [again.duplicate ? 'Spotted as a duplicate' : 'Processed twice', `The order is still ${again.order_status.toLowerCase()} and paid once.`];
  }],
  ['Skip straight to delivered', 'The kitchen claims the food has arrived before cooking it.', 'Skip ahead', async () => {
    const { w, o } = await labOrder(true);
    return refused(await api('POST', `/api/orders/${o.id}/status`, { token: w.restaurants[0].token, body: { status: 'DELIVERED' } }));
  }],
  ['Read someone else’s order', 'A rider with no part in it asks for the details.', 'Snoop', async () => {
    const { w, o } = await labOrder(false);
    return refused(await api('GET', `/api/orders/${o.id}`, { token: w.riders[0].token }));
  }],
];
for (const [title, text, action, fn] of TRIES) {
  const row = document.createElement('div');
  row.className = 'try';
  row.innerHTML = '<div><h3></h3><p></p></div><button type="button"></button><output></output>';
  row.querySelector('h3').textContent = title;
  row.querySelector('p').textContent = text;
  const b = row.querySelector('button');
  b.textContent = action;
  b.addEventListener('click', async () => {
    b.disabled = true;
    const out = row.querySelector('output');
    let result;
    try { result = await fn(); } catch (e) { result = ['Could not run', e.message]; }
    const strong = document.createElement('b');
    const span = document.createElement('span');
    [strong.textContent, span.textContent] = result;
    out.replaceChildren(strong, span);
    b.disabled = false;
  });
  $('#tries').append(row);
}

/* ---------- support ---------- */
function bubble(text, who) {
  const p = document.createElement('p');
  p.className = `msg ${who}`;
  p.textContent = text;
  $('#chat').append(p);
  $('#chat').scrollTop = $('#chat').scrollHeight;
}
async function ask(question) {
  if (!question.trim()) return;
  bubble(question, 'me');
  if (!current) return bubble('I don’t see an order yet. Place one on the map above and ask again.', 'them');
  try {
    bubble((await must('POST', '/api/support/ask', { token: current.token, body: { question, order_id: current.id } })).answer, 'them');
  } catch (e) {
    bubble(e.message, 'them');
  }
}
$('#ask-form').addEventListener('submit', (e) => { e.preventDefault(); ask($('#q').value); $('#q').value = ''; });
$('#chips').addEventListener('click', (e) => e.target.matches('button') && ask(e.target.textContent));
