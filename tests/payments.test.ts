import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Actor } from './helpers.js';

let api: Awaited<ReturnType<typeof boot>>;
let c: Actor, r: Actor;
beforeAll(async () => {
  api = await boot('payments', 2);
  const a = await api.actors({ riders: 0, restaurants: 1, customers: 1 });
  [c] = a.customers;
  [r] = a.restaurants;
});
afterAll(() => api.close());
const fresh = async () => (await api.place(c, r)).body;
const now = () => Math.floor(Date.now() / 1000);

it('accepts the order after a genuine payment', async () => {
  const o = await fresh();
  const res = await api.pay(o);
  expect(res.body).toMatchObject({ received: true, duplicate: false, order_status: 'ACCEPTED', payment_status: 'PAID' });
});
it('rejects forged, unsigned, malformed and tampered webhooks', async () => {
  const o = await fresh();
  expect((await api.pay(o, { secret: 'wrong' })).status).toBe(401);
  const body = JSON.stringify({ id: 'e1', type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  for (const sig of [undefined, '', 'nonsense', `t=${now()}`, `t=${now()},v1=`, `t=${now()},v1=zz`, `t=,v1=${'0'.repeat(64)}`, `t=${now()},v1=${'0'.repeat(64)}`])
    expect((await api.call('POST', '/api/payments/webhook', null, body, sig === undefined ? {} : { 'X-Signature': sig })).status, sig).toBe(401);
  // A real signature moved onto another body.
  const { sign } = await import('../src/payments.js');
  const t = now();
  const v1 = sign('whsec_aiopen_r2_test', t, body);
  expect((await api.call('POST', '/api/payments/webhook', null, body.replace('e1', 'e2'), { 'X-Signature': `t=${t},v1=${v1}` })).status).toBe(401);
  // Moving the timestamp breaks the signature too.
  expect((await api.call('POST', '/api/payments/webhook', null, body, { 'X-Signature': `t=${t + 1},v1=${v1}` })).status).toBe(401);
  expect((await api.order(o.id, c)).payment_status).toBe('PENDING');
});
it('rejects old and far-future timestamps even when correctly signed', async () => {
  const o = await fresh();
  expect((await api.pay(o, { t: now() - 301 })).body.error.code).toBe('STALE_SIGNATURE');
  expect((await api.pay(o, { t: now() + 400 })).body.error.code).toBe('STALE_SIGNATURE');
  expect((await api.order(o.id, c)).payment_status).toBe('PENDING');
});
it('applies one event once, even when 10 copies arrive together', async () => {
  const o = await fresh();
  const res = await Promise.all(Array.from({ length: 10 }, () => api.pay(o, { id: `evt_same_${o.id}` })));
  expect(res.every((x) => x.status === 200)).toBe(true);
  expect(res.filter((x) => !x.body.duplicate)).toHaveLength(1);
  expect((await api.pay(o)).body.outcome).toBe('ALREADY_PAID');
});
it('refuses a wrong amount, and still takes the right one under the same event id', async () => {
  const o = await fresh();
  const id = `evt_${o.id}`;
  expect((await api.pay(o, { id, amount: 1 })).body.error.code).toBe('AMOUNT_MISMATCH');
  expect((await api.order(o.id, c)).status).toBe('PLACED');
  expect((await api.pay(o, { id })).body.order_status).toBe('ACCEPTED');
});
it('handles unknown orders, other event types and payment after cancellation', async () => {
  expect((await api.pay({ id: '00000000-0000-4000-8000-000000000000', total: 1 })).status).toBe(404);
  const o = await fresh();
  expect((await api.pay(o, { type: 'payment.refunded' })).body.outcome).toBe('IGNORED');
  expect((await api.pay(o, { type: 'payment.failed' })).body.payment_status).toBe('FAILED');
  expect((await api.pay(o)).body.payment_status).toBe('PAID'); // the customer retried
  const gone = await fresh();
  await api.status(gone.id, c, 'CANCELLED');
  expect((await api.pay(gone)).body).toMatchObject({ order_status: 'CANCELLED', payment_status: 'REFUND_PENDING' });
});
