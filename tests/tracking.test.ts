import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, north, openStream, sleep, until, type Actor } from './helpers.js';

let api: Awaited<ReturnType<typeof boot>>;
beforeAll(async () => {
  api = await boot('tracking', 4, { RIDER_OFFLINE_MS: '2500' });
});
afterAll(() => api.close());
const bearer = (a: Actor) => ({ authorization: `Bearer ${a.token}` });
const near = { lat: 12.95, lng: 77.6 };

it('streams assignment, movement and a falling ETA until delivery', async () => {
  const { riders: [a], restaurants: [r], customers: [c, other] } = await api.actors({ riders: 1, restaurants: 1, customers: 2, near });
  await api.ping(a, ...north(near, 1500));
  const [dLat, dLng] = north(near, -3000);
  const o = await api.ready(c, r, { drop: { lat: dLat, lng: dLng } });
  const url = `${api.base}/api/orders/${o.id}/track`;

  expect((await fetch(url)).status).toBe(401);
  expect((await fetch(url, { headers: bearer(other) })).status).toBe(403);

  const s = await openStream(url, bearer(c));
  const viaQuery = await openStream(`${url}?token=${c.token}`);
  expect(s.res.headers.get('content-type')).toContain('text/event-stream');
  await until('snapshots', async () => s.events[0] && viaQuery.events[0]);
  expect(s.events[0]).toMatchObject({ event: 'snapshot', data: { status: 'READY', order_id: o.id } });

  const offer = await until('offer', async () => (await api.offers(a))[0]);
  await api.accept(a, offer.offer_id);
  await until('assignment', async () => s.events.some((e) => e.event === 'status' && e.data.rider_id === a.id && e.data.location));

  const seen = () => s.events.filter((e) => e.event === 'location');
  const go = async (m: number) => {
    const n = seen().length;
    const t = Date.now();
    await api.ping(a, ...north(near, m));
    await until('location event', async () => seen().length > n);
    expect(Date.now() - t).toBeLessThan(1000);
  };
  for (const m of [1000, 500, 0]) await go(m);
  await api.status(o.id, a, 'PICKED_UP');
  await until('picked up', async () => s.events.some((e) => e.event === 'status' && e.data.status === 'PICKED_UP'));
  for (const m of [-1000, -2000, -2900]) await go(m);
  const etas = seen().map((e) => e.data.eta_seconds);
  expect(etas).toEqual([...etas].sort((x, y) => y - x));
  // 4.5 km of road at city speed is roughly a quarter hour; at the door it is about a minute.
  expect(etas[0]).toBeGreaterThan(600);
  expect(etas[0]).toBeLessThan(1500);
  expect(etas.at(-1)).toBeLessThan(120);
  expect(seen().at(-1)!.data.location.lat).toBeCloseTo(north(near, -2900)[0], 5);

  await api.status(o.id, a, 'DELIVERED');
  await until('the streams to end', async () => s.state.ended && viaQuery.state.ended);
  expect(s.events.at(-1)!.data).toMatchObject({ status: 'DELIVERED', eta_seconds: null });

  const after = await openStream(url, bearer(c));
  await until('a finished stream', async () => after.state.ended);
  expect(after.events).toHaveLength(1);
});

it('does not leak the rider to other orders', async () => {
  const { riders: [a], restaurants: [r], customers: [c] } = await api.actors({ riders: 1, restaurants: 1, customers: 1, near: { lat: 20, lng: 70 } });
  const o = (await api.place(c, r)).body;
  const s = await openStream(`${api.base}/api/orders/${o.id}/track`, bearer(c));
  await api.ping(a, 20, 70);
  await sleep(300);
  expect(s.events.every((e) => e.data.location === null)).toBe(true);
  s.close();
});

it('takes silent riders offline and brings them back on the next ping', async () => {
  const at = { lat: 30, lng: 70 };
  const { riders: [quiet, live], restaurants: [r], customers: [c] } = await api.actors({ riders: 2, restaurants: 1, customers: 1, near: at });
  const state = async (x: Actor) => (await api.call('GET', `/api/riders/${x.id}`, x.token)).body;
  await api.ping(quiet, ...north(at, 50));
  expect(await state(quiet)).toMatchObject({ online: true, status: 'ONLINE' });
  const keep = setInterval(() => void api.ping(live, ...north(at, 2000)), 500);
  try {
    await sleep(2700);
    expect(await state(quiet)).toMatchObject({ online: false, status: 'OFFLINE' });
    const o = await api.ready(c, r);
    // The offline rider is nearer, but the offer goes to the one still pinging.
    const offer = await until('offer', async () => (await api.offers(live))[0]);
    expect(offer.order_id).toBe(o.id);
    await api.ping(quiet, ...north(at, 50));
    expect((await state(quiet)).online).toBe(true);
  } finally {
    clearInterval(keep);
  }
});
