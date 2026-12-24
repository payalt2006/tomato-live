/**
 * Live simulation over the public API only: moving riders, a stream of orders, payments, tracking.
 * It keeps its own books, so a double assignment or an overloaded rider is caught from the outside.
 *
 *   npm run simulate -- --url http://localhost:3000 --orders 300 --riders 100 --seconds 120
 */
import { createHmac, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values: a } = parseArgs({
  options: {
    url: { type: 'string', default: process.env.BASE_URL ?? 'http://localhost:3000' },
    orders: { type: 'string', default: '200' },
    riders: { type: 'string', default: '100' },
    seconds: { type: 'string', default: '60' },
    'ignore-rate': { type: 'string', default: '0.02' }, // share of offers a rider lets time out
    secret: { type: 'string', default: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test' },
  },
});
const [ORDERS, RIDERS, SECONDS, IGNORE] = [a.orders, a.riders, a.seconds, a['ignore-rate']].map(Number);
const CAPACITY = 2;
const near = { lat: 12.9 + Math.random() * 0.4, lng: 77.4 + Math.random() * 0.4 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const latency: Record<string, number[]> = {};
const failures: Record<string, number> = {};
async function call(name: string, method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const t = performance.now();
  try {
    const res = await fetch(a.url + path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    const json: any = await res.json();
    (latency[name] ??= []).push(performance.now() - t);
    if (!res.ok) failures[`${name} ${res.status} ${json?.error?.code ?? ''}`] = (failures[`${name} ${res.status} ${json?.error?.code ?? ''}`] ?? 0) + 1;
    return { ok: res.ok, status: res.status, body: json };
  } catch (err: any) {
    failures[`${name} ${err.name}`] = (failures[`${name} ${err.name}`] ?? 0) + 1;
    return { ok: false, status: 0, body: null as any };
  }
}

type Rider = { id: string; token: string; lat: number; lng: number; carrying: Map<string, any>; peak: number };
type Order = { id: string; readyAt: number; acceptedBy: string[]; assignedMs?: number; done: boolean };
const orders = new Map<string, Order>();
let running = true;
let overloaded = 0;

const actors = (await call('actors', 'POST', '/api/eval/actors', undefined, { riders: RIDERS, restaurants: 10, customers: 50, near, rider_capacity: CAPACITY })).body;
if (!actors?.riders) throw new Error(`Could not create actors at ${a.url}. Is EVAL_HOOKS_ENABLED=true?`);
const riders: Rider[] = actors.riders.map((r: any) => ({
  ...r, lat: near.lat + (Math.random() - 0.5) * 0.03, lng: near.lng + (Math.random() - 0.5) * 0.03, carrying: new Map(), peak: 0,
}));

async function deliver(r: Rider, orderId: string, order: any) {
  const ride = async (to: any, steps: number) => {
    for (let i = steps; i > 0; i--) {
      r.lat += (to.lat - r.lat) / i;
      r.lng += (to.lng - r.lng) / i;
      await sleep(1000);
    }
  };
  await ride(order.pickup, 3);
  const act = async (status: string) => {
    for (let i = 0; i < 4; i++) {
      const res = await call(status, 'POST', `/api/orders/${orderId}/status`, r.token, { status });
      if (res.ok || res.status === 409) return;
      await sleep(500);
    }
  };
  await act('PICKED_UP');
  await ride(order.drop, 5);
  // Our count drops before the server frees the slot, otherwise a fast new offer would look like an overload.
  r.carrying.delete(orderId);
  await act('DELIVERED');
  orders.get(orderId)!.done = true;
}

async function riderLoop(r: Rider) {
  await sleep(Math.random() * 1000);
  let lastPing = 0;
  const ignored = new Set<string>();
  while (running) {
    if (Date.now() - lastPing >= 5000) {
      lastPing = Date.now();
      if (!r.carrying.size) { r.lat += (Math.random() - 0.5) * 0.001; r.lng += (Math.random() - 0.5) * 0.001; }
      void call('ping', 'POST', `/api/riders/${r.id}/location`, r.token, { lat: r.lat, lng: r.lng });
    }
    const res = await call('offers', 'GET', `/api/riders/${r.id}/offers`, r.token);
    for (const o of res.body?.offers ?? []) {
      if (ignored.has(o.offer_id)) continue;
      if (Math.random() < IGNORE) { ignored.add(o.offer_id); continue; }
      const acc = await call('accept', 'POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token);
      if (!acc.ok) continue;
      const mine = orders.get(o.order_id);
      if (!mine) continue;
      mine.acceptedBy.push(r.id);
      mine.assignedMs ??= Date.now() - mine.readyAt;
      r.carrying.set(o.order_id, 1);
      r.peak = Math.max(r.peak, r.carrying.size);
      if (r.carrying.size > CAPACITY) overloaded++;
      void deliver(r, o.order_id, acc.body.order);
    }
    await sleep(1000);
  }
}

const tracked = { streams: 0, locations: 0, etas: 0, ended: 0 };
async function watch(orderId: string, token: string) {
  tracked.streams++;
  try {
    const res = await fetch(`${a.url}/api/orders/${orderId}/track`, { headers: { authorization: `Bearer ${token}` } });
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream() as any) as any) {
      tracked.locations += (chunk.match(/^event: location/gm) ?? []).length;
      tracked.etas += (chunk.match(/"eta_seconds":\d/g) ?? []).length;
      if (chunk.includes('"status":"DELIVERED"')) { tracked.ended++; return; }
    }
  } catch { /* counted as not ended */ }
}

async function placeOrder(i: number) {
  const c = actors.customers[i % actors.customers.length];
  const r = actors.restaurants[i % actors.restaurants.length];
  const placed = await call('place', 'POST', '/api/orders', c.token, { restaurant_id: r.id, items: [{ name: 'Veg Biryani', qty: 1 + (i % 3) }] }, { 'Idempotency-Key': randomUUID() });
  if (!placed.ok) return;
  const { id, total } = placed.body;
  if (i % 10 === 0) void watch(id, c.token);
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: id, amount: total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', a.secret!).update(`${t}.${raw}`).digest('hex');
  await call('webhook', 'POST', '/api/payments/webhook', undefined, raw, { 'X-Signature': `t=${t},v1=${v1}` });
  // Registered before READY, so the very first accept finds it.
  orders.set(id, { id, readyAt: Date.now(), acceptedBy: [], done: false });
  await call('ready', 'POST', `/api/orders/${id}/status`, r.token, { status: 'READY' });
}

console.log(`${ORDERS} orders over ${SECONDS}s, ${RIDERS} riders, against ${a.url}`);
const loops = riders.map(riderLoop);
await sleep(1500);
const start = Date.now();
const progress = setInterval(() => {
  const all = [...orders.values()];
  console.log(`${String(Math.round((Date.now() - start) / 1000)).padStart(4)}s  ready ${all.length}  assigned ${all.filter((o) => o.acceptedBy.length).length}  delivered ${all.filter((o) => o.done).length}`);
}, 10_000);
const placing: Promise<void>[] = [];
for (let i = 0; i < ORDERS; i++) {
  await sleep(Math.max(0, start + (i * SECONDS * 1000) / ORDERS - Date.now()));
  placing.push(placeOrder(i));
}
await Promise.all(placing);
const deadline = Date.now() + 75_000; // long enough for an ignored offer to time out and be delivered by someone else
while (Date.now() < deadline && [...orders.values()].some((o) => !o.done)) await sleep(250);
clearInterval(progress);
running = false;
await Promise.all(loops);
await sleep(500);

const pct = (xs: number[], p: number) => xs.toSorted((x, y) => x - y)[Math.min(xs.length - 1, Math.floor(xs.length * p))] ?? 0;
const all = [...orders.values()];
const double = all.filter((o) => new Set(o.acceptedBy).size > 1).length;
const wait = all.flatMap((o) => o.assignedMs ?? []);
console.table(Object.fromEntries(Object.entries(latency).map(([k, v]) => [k, { calls: v.length, p50_ms: Math.round(pct(v, 0.5)), p95_ms: Math.round(pct(v, 0.95)), max_ms: Math.round(Math.max(...v)) }])));
console.log('failed calls:', Object.keys(failures).length ? failures : 'none');
console.log(`READY to accepted: p50 ${(pct(wait, 0.5) / 1000).toFixed(1)}s, p95 ${(pct(wait, 0.95) / 1000).toFixed(1)}s (riders look for offers once a second)`);
console.log(`tracking: ${tracked.streams} streams, ${tracked.locations} location events, ${tracked.etas} ETAs, ${tracked.ended} followed to delivery`);
const checks: [string, boolean, string][] = [
  ['every order created', all.length === ORDERS, `${all.length}/${ORDERS}`],
  ['every order delivered', all.every((o) => o.done), `${all.filter((o) => o.done).length}/${ORDERS}`],
  ['zero double assignments', double === 0, String(double)],
  ['no rider over capacity', overloaded === 0, `peak load ${Math.max(...riders.map((r) => r.peak))} of ${CAPACITY}`],
  ['tracking followed to delivery', tracked.ended === tracked.streams, `${tracked.ended}/${tracked.streams}`],
];
for (const [name, ok, detail] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`);
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
