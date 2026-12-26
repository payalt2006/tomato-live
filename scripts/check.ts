/**
 * Checks a running deployment against the brief, over the public API only. Takes about 40 seconds,
 * because one check waits for a real 30 second offer timeout.
 *
 *   npm run check -- --url https://your-app.onrender.com
 */
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { client, north, openStream, SECRET, sleep, until } from '../tests/helpers.js';

const { values: a } = parseArgs({
  options: {
    url: { type: 'string', default: process.env.BASE_URL ?? 'http://localhost:3000' },
    secret: { type: 'string', default: process.env.PAYMENT_WEBHOOK_SECRET ?? SECRET },
  },
});
const base = a.url!.replace(/\/+$/, '');
const api = client(base);
const pay = (order: any, o: Parameters<typeof api.pay>[1] = {}) => api.pay(order, { secret: a.secret, ...o });
// Every group works in its own part of the map, so groups can run side by side.
const spot = () => ({ lat: 8 + Math.random() * 20, lng: 72 + Math.random() * 15 });

const results: [string, string, boolean, string][] = [];
const check = (area: string, name: string, ok: boolean, detail: unknown = '') => void results.push([area, name, ok, String(detail)]);
async function group(area: string, fn: () => Promise<void>) {
  try { await fn(); } catch (err: any) { check(area, 'finished without an error', false, err.message); }
}
async function ready(c: any, r: any) {
  const { body } = await api.place(c, r);
  await pay(body);
  const res = await api.status(body.id, r, 'READY');
  if (res.status !== 200) throw new Error(`READY failed: ${JSON.stringify(res.body)}`);
  return res.body;
}

console.log(`Checking ${base} (a sleeping free server can take a minute to wake)`);
await until('the server to answer /health', async () => (await api.call('GET', '/health').catch(() => null))?.status === 200, 120_000);

const probe = await api.call('POST', '/api/eval/actors', null, { riders: 1, restaurants: 1, customers: 1, near: spot(), rider_capacity: 2 });
if (probe.status !== 200) {
  console.log(`FAIL  POST /api/eval/actors answered ${probe.status}. Set EVAL_HOOKS_ENABLED=true on the deployment.`);
  process.exit(1);
}

await Promise.all([
  group('API and auth', async () => {
    const { riders: [r], restaurants: [k], customers: [c] } = probe.body;
    check('API and auth', 'eval actors have the agreed shape', !!(r.id && r.token && r.capacity === 2 && k.token && c.token));
    const [docs, spec, noToken, wrongRole, invalid] = await Promise.all([
      api.call('GET', '/docs/'), api.call('GET', '/docs/json'), api.call('GET', `/api/orders/${r.id}`),
      api.place(r, k), api.place(c, k, { items: [] }),
    ]);
    check('API and auth', 'Swagger UI at /docs', docs.status === 200, docs.status);
    const paths = Object.keys(spec.body.paths ?? {});
    check('API and auth', 'OpenAPI lists the contract', ['/api/orders', '/api/payments/webhook', '/api/support/ask'].every((p) => paths.some((q) => q.replace(/\/$/, '') === p)), `${paths.length} paths`);
    check('API and auth', 'no token is 401', noToken.status === 401, noToken.status);
    check('API and auth', 'wrong role is 403', wrongRole.status === 403, wrongRole.status);
    check('API and auth', 'invalid body is 400', invalid.status === 400, invalid.status);
    check('API and auth', 'errors share one format', [noToken, wrongRole, invalid].every((x) => x.body?.error?.code && x.body.error.message));
  }),

  group('Orders and payment', async () => {
    const { restaurants: [k], customers: [c] } = await api.actors({ riders: 0, restaurants: 1, customers: 1, near: spot() });
    const key = randomUUID();
    const same = await Promise.all(Array.from({ length: 10 }, () => api.place(c, k, {}, key)));
    check('Orders and payment', '10 parallel copies make one order', new Set(same.map((x) => x.body.id)).size === 1 && same.filter((x) => x.status === 201).length === 1);
    const order = same[0].body;
    check('Orders and payment', 'order has id, status and total', !!order.id && order.status === 'PLACED' && order.total > 0, `total ${order.total}`);
    const early = await api.status(order.id, k, 'READY');
    check('Orders and payment', 'illegal transition is 409', early.status === 409, early.status);
    const forged = await pay(order, { secret: 'not-the-secret' });
    const stale = await pay(order, { t: Math.floor(Date.now() / 1000) - 3600 });
    check('Orders and payment', 'forged webhook is 401', forged.status === 401, forged.status);
    check('Orders and payment', 'hour-old webhook is 401', stale.status === 401, stale.status);
    check('Orders and payment', 'still unpaid after those', (await api.order(order.id, c)).status === 'PLACED');
    const id = `evt_check_${order.id}`;
    const paid = await pay(order, { id });
    const again = await pay(order, { id });
    check('Orders and payment', 'genuine webhook accepts the order', paid.status === 200 && (await api.order(order.id, c)).status === 'ACCEPTED', paid.status);
    check('Orders and payment', 'replayed webhook has no effect', again.body.duplicate === true, `duplicate: ${again.body.duplicate}`);
  }),

  group('Dispatch and tracking', async () => {
    const area = 'Dispatch and tracking';
    const near = spot();
    const { riders: [close, far], restaurants: [k], customers: [c, other] } = await api.actors({ riders: 2, restaurants: 1, customers: 2, near });
    await Promise.all([api.ping(close, ...north(near, 100)), api.ping(far, ...north(near, 900))]);
    const order = await ready(c, k);
    const stream = await openStream(`${base}/api/orders/${order.id}/track`, { authorization: `Bearer ${c.token}` });
    const t0 = Date.now();
    const offer = await until('an offer', async () => (await api.offers(close)).find((o) => o.order_id === order.id), 15_000);
    check(area, 'nearest rider gets the offer', true, `after ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    const taken = await Promise.all(Array.from({ length: 5 }, () => api.accept(close, offer.offer_id)));
    check(area, 'rider can accept', taken.some((x) => x.status === 200), taken.map((x) => x.status).join(' '));
    const thief = await api.accept(far, offer.offer_id);
    check(area, 'another rider cannot take it', thief.status >= 400 && thief.status < 500, thief.status);
    await api.ping(close, ...north(near, 50));
    await api.status(order.id, close, 'PICKED_UP');
    await api.ping(close, ...north(near, 300));
    const loc = await until('a live location event', async () => stream.events.find((e) => e.event === 'location'), 10_000);
    check(area, 'live location with an ETA arrives', loc.data.eta_seconds > 0, `ETA ${loc.data.eta_minutes} min`);
    const [ask, peek] = await Promise.all([
      api.call('POST', '/api/support/ask', c.token, { question: 'Where is my order?', order_id: order.id }),
      api.call('POST', '/api/support/ask', other.token, { question: 'Where is my order?', order_id: order.id }),
    ]);
    check('Support', 'answer matches the real status', ask.status === 200 && ask.body.status === 'PICKED_UP' && ask.body.tool_calls?.length > 0, `by ${ask.body.model ?? 'template'}: "${ask.body.answer}"`);
    check('Support', "someone else's order is refused", peek.status === 403 || peek.status === 404, peek.status);
    await api.status(order.id, close, 'DELIVERED');
    await until('the delivered event', async () => stream.events.some((e) => e.data.status === 'DELIVERED'), 10_000);
    check(area, 'stream follows to DELIVERED', true);
    stream.close();
  }),

  group('Races', async () => {
    const near = spot();
    const { riders, restaurants, customers } = await api.actors({ riders: 5, restaurants: 1, customers: 5, near, rider_capacity: 2 });
    const byId = new Map<string, string[]>();
    // 14 orders at once for 10 slots: exactly 10 may be taken, two per rider, each by one rider.
    const orders = await Promise.all(Array.from({ length: 14 }, (_, i) => ready(customers[i % 5], restaurants[0])));
    const held = new Map(riders.map((r) => [r.id, 0]));
    const end = Date.now() + 20_000;
    while (Date.now() < end && [...held.values()].some((n) => n < 2)) {
      await Promise.all(riders.map(async (r) => {
        for (const o of await api.offers(r)) {
          if ((await api.accept(r, o.offer_id)).status !== 200) continue;
          held.set(r.id, held.get(r.id)! + 1);
          byId.set(o.order_id, [...(byId.get(o.order_id) ?? []), r.id]);
        }
      }));
      await sleep(300);
    }
    check('Races', 'no order went to two riders', orders.every((o) => (byId.get(o.id) ?? []).length <= 1), `${byId.size} assigned`);
    check('Races', 'every rider is full, none over capacity', [...held.values()].every((n) => n === 2), [...held.values()].join(' '));
  }),

  group('Timeout', async () => {
    const near = spot();
    const { riders: [first, second], restaurants: [k], customers: [c] } = await api.actors({ riders: 2, restaurants: 1, customers: 1, near });
    const stay = () => Promise.all([api.ping(first, ...north(near, 100)), api.ping(second, ...north(near, 900))]);
    await stay();
    const order = await ready(c, k);
    const offer = await until('the first offer', async () => (await api.offers(first)).find((o) => o.order_id === order.id), 15_000);
    const t0 = Date.now();
    await sleep(15_000);
    await stay();
    const next = await until('the second rider to be asked', async () => (await api.offers(second)).find((o) => o.order_id === order.id), 35_000);
    const waited = (Date.now() - t0) / 1000;
    check('Timeout', 'silent rider loses the offer after 30s', waited > 25 && waited < 40, `${waited.toFixed(1)}s`);
    const late = await api.accept(first, offer.offer_id);
    check('Timeout', 'late accept is 409', late.status === 409, `${late.status} ${late.body?.error?.code}`);
    check('Timeout', 'next rider can accept', (await api.accept(second, next.offer_id)).status === 200);
  }),
]);

let area = '';
for (const [g, name, ok, detail] of results.toSorted((x, y) => x[0].localeCompare(y[0]))) {
  if (g !== area) console.log(`\n${(area = g)}`);
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
const failed = results.filter(([, , ok]) => !ok).length;
console.log(`\n${results.length - failed} of ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
