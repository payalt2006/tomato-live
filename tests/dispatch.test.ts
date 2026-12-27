import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { boot, north, sleep, until, type Actor } from './helpers.js';

let api: Awaited<ReturnType<typeof boot>>;
let rows: typeof import('../src/db.js').rows;
let dispatch: typeof import('../src/dispatch.js');
let config: typeof import('../src/config.js').config;
beforeAll(async () => {
  api = await boot('dispatch', 3, { RATE_LIMIT_ENABLED: 'false' });
  ({ rows } = await import('../src/db.js'));
  dispatch = await import('../src/dispatch.js');
  ({ config } = await import('../src/config.js'));
});
// Offers last the real 30 seconds, except in the tests about running out of time.
afterEach(() => { config.offerTimeoutMs = 30_000; });
afterAll(() => api.close());

/** Each test gets its own town, far from the others. */
let town = 0;
const place = () => ({ lat: 10 + ++town, lng: 70 });
const offerOf = (r: Actor, orderId?: string) =>
  until('an offer', async () => (await api.offers(r)).find((o) => !orderId || o.order_id === orderId));
/** Load must always equal what the rows say it is. */
async function checkInvariants() {
  const wrong = await rows(`SELECT r.id, r.load, r.capacity FROM riders r WHERE r.load > r.capacity OR r.load <>
      (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY','PICKED_UP')) +
      (SELECT count(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING')`);
  expect(wrong).toEqual([]);
  expect(await rows(`SELECT order_id FROM offers WHERE status IN ('ACCEPTED','PENDING') GROUP BY 1 HAVING count(*) > 1`)).toEqual([]);
}

it('offers to the nearest rider, and only once the food is ready', async () => {
  const near = place();
  const { riders: [far, close, away], restaurants: [r], customers: [c] } = await api.actors({ riders: 3, restaurants: 1, customers: 1, near });
  await api.ping(far, ...north(near, 2500));
  await api.ping(close, ...north(near, 900));
  await api.ping(away, ...north(near, 40_000));
  const { body: o } = await api.place(c, r);
  await api.pay(o);
  await sleep(400);
  expect(await api.offers(close)).toEqual([]);
  await api.status(o.id, r, 'READY');
  const offer = await offerOf(close);
  expect(offer).toMatchObject({ offer_id: expect.any(String), order_id: o.id });
  expect(Math.abs(offer.distance_m - 900)).toBeLessThan(20);
  expect(await api.offers(far)).toEqual([]);
  expect((await api.accept(far, offer.offer_id)).status).toBe(404); // someone else's offer
  expect((await api.accept(close, offer.offer_id)).body).toMatchObject({ ok: true, order_id: o.id, rider_id: close.id });
  expect((await api.order(o.id, c)).rider_id).toBe(close.id);
});

it('prefers riders who really ping over seeded ones', async () => {
  const near = place();
  const { riders, restaurants: [r], customers: [c] } = await api.actors({ riders: 10, restaurants: 1, customers: 1, near });
  await api.ping(riders[9], ...north(near, 3000));
  const o = await api.ready(c, r);
  await offerOf(riders[9], o.id);
});

it('moves to the next rider on timeout, and refuses the late accept', async () => {
  config.offerTimeoutMs = 1500;
  const near = place();
  const { riders: [a, b], restaurants: [r], customers: [c] } = await api.actors({ riders: 2, restaurants: 1, customers: 1, near });
  await api.ping(a, ...north(near, 100));
  await api.ping(b, ...north(near, 1000));
  const o = await api.ready(c, r);
  const first = await offerOf(a);
  const second = await offerOf(b);
  expect(second.order_id).toBe(o.id);
  const late = await api.accept(a, first.offer_id);
  expect(late.status).toBe(409);
  expect(late.body.error.code).toBe('OFFER_EXPIRED');
  expect((await api.accept(b, second.offer_id)).status).toBe(200);
  expect((await api.accept(a, first.offer_id)).status).toBe(409);
  expect((await api.order(o.id, c)).rider_id).toBe(b.id);
  await checkInvariants();
});

it('moves on at once when a rider declines', async () => {
  const near = place();
  const { riders: [a, b], restaurants: [r], customers: [c] } = await api.actors({ riders: 2, restaurants: 1, customers: 1, near });
  await api.ping(a, ...north(near, 100));
  await api.ping(b, ...north(near, 1000));
  await api.ready(c, r);
  await api.reject(a, (await offerOf(a)).offer_id);
  const t = Date.now();
  await offerOf(b);
  expect(Date.now() - t).toBeLessThan(1200);
});

it('treats repeated accepts as one', async () => {
  const near = place();
  const { riders: [a], restaurants: [r], customers: [c] } = await api.actors({ riders: 1, restaurants: 1, customers: 1, near });
  const o = await api.ready(c, r);
  const offer = await offerOf(a);
  const res = await Promise.all(Array.from({ length: 10 }, () => api.accept(a, offer.offer_id)));
  expect(res.every((x) => x.status === 200 && x.body.order_id === o.id)).toBe(true);
  expect(await rows(`SELECT load FROM riders WHERE id = $1`, [a.id])).toEqual([{ load: 1 }]);
  expect(await rows(`SELECT 1 FROM order_events WHERE order_id = $1 AND type = 'ASSIGNED'`, [o.id])).toHaveLength(1);
});

it('RACE: accept against timeout has exactly one winner, 25 times over', async () => {
  const near = place();
  const { riders, restaurants: [r], customers: [c] } = await api.actors({ riders: 25, restaurants: 1, customers: 1, near, rider_capacity: 1 });
  const orders = await Promise.all(riders.map(() => api.ready(c, r)));
  const offers = await until('25 offers', async () => {
    const list = (await Promise.all(riders.map(async (x) => (await api.offers(x)).map((o) => ({ ...o, rider: x }))))).flat();
    return list.length === 25 && list;
  });
  // Bring every deadline to right now, then fire the accept and the expiry together.
  await rows(`UPDATE offers SET expires_at = clock_timestamp() + interval '15 milliseconds' WHERE id = ANY($1::uuid[])`, [offers.map((o) => o.offer_id)]);
  const res = await Promise.all(offers.map(async (o, i) => {
    await sleep(i);
    const [acc] = await Promise.all([api.accept(o.rider, o.offer_id), dispatch.expireOffer(o.offer_id)]);
    return { ...o, status: acc.status };
  }));
  for (const x of res) {
    const [row] = await rows('SELECT status FROM offers WHERE id = $1', [x.offer_id]);
    expect(row.status).toBe(x.status === 200 ? 'ACCEPTED' : 'EXPIRED');
  }
  expect(orders).toHaveLength(25);
  await checkInvariants();
});

it('RACE: 40 parallel dispatches of one order make one offer', async () => {
  const near = place();
  const { riders, restaurants: [r], customers: [c] } = await api.actors({ riders: 8, restaurants: 1, customers: 1, near });
  const o = await api.ready(c, r);
  await Promise.all(Array.from({ length: 40 }, () => dispatch.dispatchOrder(o.id)));
  expect(await rows(`SELECT id FROM offers WHERE order_id = $1`, [o.id])).toHaveLength(1);
  expect((await rows(`SELECT sum(load)::int AS load FROM riders WHERE id = ANY($1::uuid[])`, [riders.map((x) => x.id)]))[0].load).toBe(1);
});

it('RACE: 30 orders never overload one rider with capacity 2', async () => {
  const near = place();
  const { riders: [a], restaurants: [r], customers: [c] } = await api.actors({ riders: 1, restaurants: 1, customers: 1, near });
  const orders = await Promise.all(Array.from({ length: 30 }, () => api.ready(c, r)));
  await Promise.all(orders.flatMap((o) => [dispatch.dispatchOrder(o.id), dispatch.dispatchOrder(o.id)]));
  const offers = await api.offers(a);
  expect(offers).toHaveLength(2);
  await Promise.all(offers.map((o) => api.accept(a, o.offer_id)));
  await Promise.all(orders.map((o) => dispatch.dispatchOrder(o.id)));
  expect(await api.offers(a)).toEqual([]);
  // Delivering one frees one slot, and a waiting order takes it quickly.
  await api.status(offers[0].order_id, a, 'PICKED_UP');
  expect((await api.status(offers[0].order_id, a, 'DELIVERED')).body.status).toBe('DELIVERED');
  await until('the freed slot to refill', async () => (await api.offers(a)).length === 1);
  await checkInvariants();
});

it('refuses a second acceptance at the database level too', async () => {
  const [acc] = await rows(`SELECT * FROM offers WHERE status = 'ACCEPTED' LIMIT 1`);
  await expect(rows(`INSERT INTO offers(id, order_id, rider_id, status, distance_m, payout_paise, expires_at)
    VALUES (gen_random_uuid(), $1, $2, 'ACCEPTED', 1, 1, now())`, [acc.order_id, acc.rider_id])).rejects.toThrow(/one_accepted_offer_per_order/);
  await expect(rows('UPDATE riders SET load = capacity + 1 WHERE id = $1', [acc.rider_id])).rejects.toThrow(/rider_load_within_capacity/);
});

it('withdraws the offer and frees the rider when the order is cancelled', async () => {
  const near = place();
  const { riders: [a], restaurants: [r], customers: [c] } = await api.actors({ riders: 1, restaurants: 1, customers: 1, near });
  const o = await api.ready(c, r);
  const offer = await offerOf(a);
  await api.status(o.id, r, 'CANCELLED');
  expect(await api.offers(a)).toEqual([]);
  expect((await api.accept(a, offer.offer_id)).body.error.code).toBe('OFFER_CLOSED');
  expect(await rows('SELECT load FROM riders WHERE id = $1', [a.id])).toEqual([{ load: 0 }]);
});

it('recovers orders and expiries whose queue jobs were lost', async () => {
  config.offerTimeoutMs = 1500;
  const near = place();
  const { riders: [a], restaurants: [r], customers: [c] } = await api.actors({ riders: 1, restaurants: 1, customers: 1, near });
  const o = await api.ready(c, r);
  const offer = await offerOf(a);
  const { queue } = await import('../src/queue.js');
  await queue.remove(`expire-${offer.offer_id}`);
  await until('the sweeper to expire it', async () => (await rows('SELECT status FROM offers WHERE id = $1', [offer.offer_id]))[0].status === 'EXPIRED');
  expect((await api.order(o.id, c)).rider_id).toBeNull();
});

it('BONUS: batches two orders from one kitchen onto one rider and plans one route', async () => {
  const near = place();
  const { riders: [a, b], restaurants: [r], customers: [c1, c2] } = await api.actors({ riders: 2, restaurants: 1, customers: 2, near });
  await api.ping(a, ...north(near, 1000));
  await api.ping(b, ...north(near, 3000));
  const drop = (m: number) => { const [lat, lng] = north(near, m); return { drop: { lat, lng } }; };
  const o1 = await api.ready(c1, r, drop(-2000));
  await api.accept(a, (await offerOf(a)).offer_id);
  await api.ping(b, ...north(near, 500)); // now closer, but a is already on the way to this kitchen
  const o2 = await api.ready(c2, r, drop(-2600));
  const offer = await offerOf(a, o2.id);
  expect(offer.batch_with).toBe(o1.id);
  await api.accept(a, offer.offer_id);
  const [v1, v2] = await Promise.all([api.order(o1.id, c1), api.order(o2.id, c2)]);
  expect(v1.batch_id).toBeTruthy();
  expect(v1.batch_id).toBe(v2.batch_id);
  const route = (await api.call('GET', `/api/riders/${a.id}/route`, a.token)).body.stops;
  expect(route.map((s: any) => s.type)).toEqual(['pickup', 'pickup', 'drop', 'drop']);
  expect(route.slice(2).map((s: any) => s.order_id)).toEqual([o1.id, o2.id]);
  expect(v2.eta_seconds).toBeGreaterThan(v1.eta_seconds);
});

it('BONUS: surge rises when orders outnumber riders', async () => {
  const near = place();
  const { riders: [a], restaurants: [r], customers: [c] } = await api.actors({ riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 1 });
  await Promise.all(Array.from({ length: 6 }, () => api.ready(c, r)));
  await offerOf(a);
  const s = await until('surge', async () => {
    const { body } = await api.call('GET', `/api/ops/surge?lat=${near.lat}&lng=${near.lng}`, c.token);
    return body.multiplier > 1.5 && body;
  });
  expect(s.search_radius_m).toBeGreaterThan(6000);
});

it('survives losing a database connection mid-transaction', async () => {
  const { tx } = await import('../src/db.js');
  await expect(tx(async (t) => {
    const { pid } = (await t.query('SELECT pg_backend_pid() AS pid')).rows[0];
    await rows('SELECT pg_terminate_backend($1)', [pid]);
    await sleep(200);
    await t.query('SELECT 1');
  })).rejects.toThrow();
  expect(await rows('SELECT 1 AS ok')).toEqual([{ ok: 1 }]);
});
