import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Actor } from './helpers.js';

let api: Awaited<ReturnType<typeof boot>>;
let c: Actor, c2: Actor, r: Actor, r2: Actor, rider: Actor;
beforeAll(async () => {
  api = await boot('api', 1);
  const a = await api.actors({ riders: 1, restaurants: 2, customers: 2, near: { lat: 12.9, lng: 77.6 }, rider_capacity: 2 });
  [c, c2] = a.customers;
  [r, r2] = a.restaurants;
  [rider] = a.riders;
});
afterAll(() => api.close());

describe('auth, validation, errors', () => {
  it('returns the exact eval actor shape', async () => {
    const a = await api.actors({ riders: 2, restaurants: 1, customers: 1, near: { lat: 1, lng: 1 }, rider_capacity: 3 });
    expect(Object.keys(a).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect(a.riders).toHaveLength(2);
    expect(Object.keys(a.riders[0]).sort()).toEqual(['capacity', 'id', 'token']);
    expect(a.riders[0].capacity).toBe(3);
    expect(Object.keys(a.customers[0]).sort()).toEqual(['id', 'token']);
  });
  it('registers, logs in, and never lets anyone register as admin', async () => {
    const who = { role: 'customer', name: 'Asha', email: 'Asha@example.test', password: 'long-enough-1' };
    expect((await api.call('POST', '/api/auth/register', null, who)).status).toBe(201);
    expect((await api.call('POST', '/api/auth/register', null, who)).body.error.code).toBe('EMAIL_TAKEN');
    expect((await api.call('POST', '/api/auth/login', null, { email: who.email, password: who.password })).body.token).toBeTruthy();
    expect((await api.call('POST', '/api/auth/login', null, { email: who.email, password: 'wrong' })).status).toBe(401);
    expect((await api.call('POST', '/api/auth/register', null, { ...who, role: 'admin', email: 'x@example.test' })).status).toBe(400);
  });
  it('has a working demo login for every role', async () => {
    const as: Record<string, Actor> = {};
    for (const role of ['customer', 'restaurant', 'rider', 'admin']) {
      const res = await api.call('POST', '/api/auth/login', null, { email: `${role}@demo.test`, password: 'tomato-demo-2026' });
      expect([res.status, res.body.role]).toEqual([200, role]);
      as[role] = res.body;
    }
    const order = await api.ready(as.customer, as.restaurant);
    expect(order.id).toBeTruthy();
    expect((await api.ping(as.rider, 12.9716, 77.5946)).status).toBe(200);
    expect((await api.call('GET', '/api/ops/delays', as.admin.token)).status).toBe(200);
  });
  it('uses one error shape for every failure', async () => {
    const order = (await api.place(c, r)).body;
    const cases: [number, Promise<any>][] = [
      [401, api.call('GET', `/api/orders/${order.id}`)],
      [401, api.call('GET', `/api/orders/${order.id}`, 'garbage')],
      [403, api.call('GET', `/api/orders/${order.id}`, c2.token)],
      [403, api.call('POST', '/api/orders', r.token, {}, { 'Idempotency-Key': 'x' })],
      [404, api.call('GET', `/api/orders/${randomUUID()}`, c.token)],
      [404, api.call('GET', '/api/orders/not-a-uuid', c.token)],
      [404, api.call('GET', '/nope')],
      [400, api.call('POST', '/api/orders', c.token, '{broken', { 'Idempotency-Key': 'x' })],
      [400, api.call('POST', `/api/riders/${rider.id}/location`, rider.token, { lat: 999, lng: 0 })],
      [400, api.call('POST', `/api/riders/${rider.id}/location`, rider.token, { lat: '12', lng: 0 })],
      [400, api.call('POST', `/api/orders/${order.id}/status`, r.token, { status: 'TELEPORTED' })],
      [403, api.call('POST', `/api/riders/${randomUUID()}/location`, rider.token, { lat: 1, lng: 1 })],
      [403, api.call('GET', '/api/ops/stats', c.token)],
    ];
    for (const [status, p] of cases) {
      const res = await p;
      expect(res.status, JSON.stringify(res.body)).toBe(status);
      expect(res.body.error).toMatchObject({ code: expect.any(String), message: expect.any(String), request_id: expect.any(String) });
    }
  });
  it('rejects a token signed with "none" or another secret', async () => {
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const forged = `${enc({ alg: 'none', typ: 'JWT' })}.${enc({ sub: c.id, role: 'admin' })}.`;
    expect((await api.call('GET', '/api/ops/stats', forged)).status).toBe(401);
  });
  it('serves docs that cover the required contract', async () => {
    expect((await api.call('GET', '/docs')).status).toBe(200);
    const { paths } = (await api.call('GET', '/docs/json')).body;
    for (const p of ['/api/orders', '/api/orders/{id}/status', '/api/riders/{id}/location', '/api/riders/{id}/offers/{offerId}/accept', '/api/orders/{id}/track', '/api/payments/webhook', '/api/support/ask'])
      expect(paths).toHaveProperty([p]);
  });
  it('serves the demo page, whose payments go through the real webhook', async () => {
    const page = await api.call('GET', '/');
    expect(page.status).toBe(200);
    expect(page.body).toContain('Tomato Live');
    for (const f of ['/main.js', '/engine.js', '/sprites.js', '/net.js', '/sound.js', '/game.css', '/fonts/jersey-10.woff2']) expect((await api.call('GET', f)).status, f).toBe(200);
    const o = (await api.place(c, r)).body;
    const pay = () => api.call('POST', `/api/eval/orders/${o.id}/pay`, null, { event_id: `demo-${o.id}` });
    expect((await pay()).body).toMatchObject({ order_status: 'ACCEPTED', duplicate: false });
    expect((await pay()).body.duplicate).toBe(true);
  });
  it('rate limits sign-in attempts', async () => {
    const tries = await Promise.all(Array.from({ length: 45 }, () => api.call('POST', '/api/auth/login', null, { email: 'nobody@example.test', password: 'x' })));
    const blocked = tries.filter((t) => t.status === 429);
    expect(blocked.length).toBeGreaterThan(0);
    expect(Number(blocked[0].headers.get('retry-after'))).toBeGreaterThan(0);
  });
});

describe('idempotent creation', () => {
  it('needs a key', async () => {
    expect((await api.call('POST', '/api/orders', c.token, { restaurant_id: r.id, items: [{ name: 'Masala Dosa' }] })).body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });
  it('creates one order from 20 simultaneous copies', async () => {
    const key = randomUUID();
    const res = await Promise.all(Array.from({ length: 20 }, () => api.place(c, r, {}, key)));
    expect(new Set(res.map((x) => x.body.id)).size).toBe(1);
    expect(res.filter((x) => x.status === 201)).toHaveLength(1);
    expect(res.filter((x) => x.status === 200)).toHaveLength(19);
  });
  it('refuses the key for a different body, but keeps keys per customer', async () => {
    const key = randomUUID();
    const first = await api.place(c, r, {}, key);
    expect((await api.place(c, r, { items: [{ name: 'Veg Biryani', qty: 1 }] }, key)).status).toBe(422);
    const other = await api.place(c2, r, {}, key);
    expect(other.status).toBe(201);
    expect(other.body.id).not.toBe(first.body.id);
  });
  it('takes the price from the menu, not from the client', async () => {
    const { body } = await api.place(c, r, { items: [{ name: 'Masala Dosa', qty: 2, price: 1 }] });
    expect(body.total).toBe(258);
  });
  it.each([[{ items: [] }], [{ items: [{ name: 'Masala Dosa', qty: 0 }] }], [{ items: [{ name: 'Masala Dosa', qty: -3 }] }], [{ drop: { lat: 200, lng: 0 } }], [{ items: 'pizza' }]])(
    'rejects bad input %j', async (extra) => expect((await api.place(c, r, extra)).status).toBe(400));
});

describe('state machine', () => {
  it('will not cook an unpaid order', async () => {
    const { body: o } = await api.place(c, r);
    expect((await api.status(o.id, r, 'ACCEPTED')).body.error.code).toBe('PAYMENT_REQUIRED');
    expect((await api.status(o.id, r, 'READY')).status).toBe(409);
    expect((await api.order(o.id, c)).status).toBe('PLACED');
  });
  it('rejects every illegal jump and leaves the order alone', async () => {
    const { body: o } = await api.place(c, r);
    await api.pay(o);
    for (const s of ['PICKED_UP', 'DELIVERED', 'PLACED']) expect((await api.status(o.id, r, s)).status, s).toBe(409);
    expect((await api.order(o.id, c)).status).toBe('ACCEPTED');
    expect((await api.status(o.id, r, 'ACCEPTED')).status).toBe(200); // the kitchen acknowledges once
    expect((await api.status(o.id, r, 'ACCEPTED')).status).toBe(409);
    expect((await api.status(o.id, r, 'READY')).status).toBe(200);
    expect((await api.status(o.id, r, 'READY')).status).toBe(409);
  });
  it('enforces who may do what', async () => {
    const { body: o } = await api.place(c, r);
    await api.pay(o);
    expect((await api.status(o.id, c, 'READY')).status).toBe(403);
    expect((await api.status(o.id, r2, 'READY')).status).toBe(403);
    expect((await api.status(o.id, rider, 'PICKED_UP')).status).toBe(403);
  });
  it('applies the cancellation rules and marks refunds', async () => {
    const unpaid = (await api.place(c, r)).body;
    expect((await api.status(unpaid.id, c, 'CANCELLED')).body).toMatchObject({ status: 'CANCELLED', payment_status: 'PENDING', eta_seconds: null });
    expect((await api.status(unpaid.id, c, 'CANCELLED')).status).toBe(409);
    const paid = (await api.place(c, r)).body;
    await api.pay(paid);
    expect((await api.status(paid.id, c, 'CANCELLED')).body.payment_status).toBe('REFUND_PENDING');
    const cooked = await api.ready(c, r);
    expect((await api.status(cooked.id, c, 'CANCELLED')).status).toBe(409);
    expect((await api.status(cooked.id, r, 'CANCELLED')).status).toBe(200);
  });
  it('lets exactly one of many simultaneous identical transitions through', async () => {
    const { body: o } = await api.place(c, r);
    await api.pay(o);
    const res = await Promise.all(Array.from({ length: 10 }, () => api.status(o.id, r, 'READY')));
    expect(res.filter((x) => x.status === 200)).toHaveLength(1);
    expect(res.filter((x) => x.status === 409)).toHaveLength(9);
  });
});
