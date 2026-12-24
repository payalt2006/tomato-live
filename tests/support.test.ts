import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, until, type Actor } from './helpers.js';

let api: Awaited<ReturnType<typeof boot>>;
let c: Actor, c2: Actor, r: Actor, a: Actor;
let fake: Server;
let modelSays = '';
const requests: any[] = [];

/** Stands in for the Claude API: asks for get_order first, then answers with whatever the test wants. */
beforeAll(async () => {
  fake = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d)).on('end', () => {
      const body = JSON.parse(raw);
      requests.push(body);
      const id = JSON.stringify(body.messages[0].content).match(/order ([0-9a-f-]{36})/)![1];
      const looked = body.messages.length > 1;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model: body.model, usage: { input_tokens: 1, output_tokens: 1 }, stop_sequence: null,
        ...(looked || modelSays === 'SKIP_TOOLS'
          ? { stop_reason: 'end_turn', content: [{ type: 'text', text: modelSays }] }
          : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_1', name: 'get_order', input: { order_id: id } }] }),
      }));
    });
  });
  await new Promise<void>((ok) => fake.listen(0, '127.0.0.1', ok));
  api = await boot('support', 5, { ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${(fake.address() as any).port}` });
  const x = await api.actors({ riders: 1, restaurants: 1, customers: 2 });
  [c, c2] = x.customers;
  [r] = x.restaurants;
  [a] = x.riders;
});
afterAll(async () => {
  await api.close();
  fake.close();
});
const ask = (who: Actor, question: string, order_id?: string) => api.call('POST', '/api/support/ask', who.token, { question, order_id });

it('uses the model answer when it matches the tool results', async () => {
  const { body: o } = await api.place(c, r);
  modelSays = 'Your order has been placed and is waiting for payment.';
  const res = await ask(c, 'Where is my order?', o.id);
  expect(res.body).toMatchObject({ answer: modelSays, source: 'model', status: 'PLACED', order_id: o.id });
  expect(res.body.tool_calls[0]).toMatchObject({ tool: 'get_order', result: { status: 'PLACED' } });
  expect(requests.at(-1).messages.at(-1).content[0].type).toBe('tool_result');
});

it.each(['Good news, your order was delivered!', 'It will arrive in 3 minutes.', 'Status: PICKED_UP', 'SKIP_TOOLS'])('discards an invented answer: %s', async (lie) => {
  const { body: o } = await api.place(c, r);
  modelSays = lie;
  const { body } = await ask(c, 'Where is my order?', o.id);
  expect(body.source).toBe('template');
  expect(body.answer).toContain('PLACED');
});

it('answers from real data at each stage', async () => {
  modelSays = 'SKIP_TOOLS';
  const o = (await api.place(c, r)).body;
  expect((await ask(c, 'where is my order?', o.id)).body.answer).toContain('waiting for payment');
  await api.pay(o);
  const late = (await ask(c, 'Why is it late?', o.id)).body;
  expect(late).toMatchObject({ is_late: false, status: 'ACCEPTED' });
  expect(late.answer).toContain('not late');
  await api.status(o.id, r, 'READY');
  await api.accept(a, (await until('offer', async () => (await api.offers(a)).find((x) => x.order_id === o.id))).offer_id);
  await api.status(o.id, a, 'PICKED_UP');
  expect((await ask(c, 'My order was delivered, right?')).body).toMatchObject({ status: 'PICKED_UP' });
  await api.status(o.id, a, 'DELIVERED');
  expect((await ask(c, 'where is it', o.id)).body.answer).toContain('has been delivered');
});

it('never answers about missing or foreign orders', async () => {
  const o = (await api.place(c, r)).body;
  expect((await ask(c2, 'where is my order?', o.id)).status).toBe(403);
  expect((await ask(c, 'where is my order?', '00000000-0000-4000-8000-000000000000')).status).toBe(404);
  expect((await ask(c2, 'where is my order?')).body).toMatchObject({ order_id: null, status: null });
  expect((await ask(c, '')).status).toBe(400);
});

it('classifies delays for ops from the timeline', async () => {
  const { rows } = await import('../src/db.js');
  const o = (await api.place(c, r)).body;
  await api.pay(o);
  await rows(`UPDATE orders SET placed_at = now() - interval '70 min', paid_at = now() - interval '69 min', accepted_at = now() - interval '69 min',
              promised_at = now() - interval '30 min' WHERE id = $1`, [o.id]);
  const mine = (await ask(c, 'why is it late?', o.id)).body;
  expect(mine).toMatchObject({ is_late: true, delay_reason: 'KITCHEN_DELAY' });
  expect(mine.answer).toContain('kitchen');
  const { token } = (await api.call('POST', '/api/auth/login', null, { email: 'ops@tomato.test', password: 'test-only-admin-pass' })).body;
  const ops = (await api.call('GET', '/api/ops/delays', token)).body;
  expect(ops.by_reason.KITCHEN_DELAY).toBe(1);
  expect(ops.orders.find((x: any) => x.order_id === o.id).late_by_minutes).toBeGreaterThan(30);
});

describe('pure rules', () => {
  it('names the stage that overran', async () => {
    const { classifyDelay } = await import('../src/delays.js');
    const now = Date.now();
    const ago = (min: number) => new Date(now - min * 60_000);
    const base = { pickup_lat: 12.9, pickup_lng: 77.6, drop_lat: 12.92, drop_lng: 77.6, prep_minutes: 15, placed_at: ago(60), promised_at: ago(15) };
    const ev = { missedOffers: 0, riderOffline: false, etaSeconds: 600 };
    const run = (o: object, e = ev) => classifyDelay({ ...base, ...o }, e, now).reason;
    expect(run({ status: 'PLACED' })).toBe('PAYMENT_PENDING');
    const cooked = { paid_at: ago(60), accepted_at: ago(59), ready_at: ago(45) };
    expect(run({ status: 'READY', ...cooked })).toBe('NO_RIDER_AVAILABLE');
    expect(run({ status: 'READY', ...cooked }, { ...ev, missedOffers: 3 })).toBe('RIDERS_NOT_RESPONDING');
    expect(run({ status: 'READY', ...cooked, rider_id: 'x', assigned_at: ago(44) })).toBe('RIDER_SLOW_TO_PICKUP');
    expect(run({ status: 'PICKED_UP', ...cooked, rider_id: 'x', assigned_at: ago(44), picked_up_at: ago(40) })).toBe('SLOW_DELIVERY');
    expect(run({ status: 'PICKED_UP', ...cooked, rider_id: 'x', assigned_at: ago(44), picked_up_at: ago(40) }, { ...ev, riderOffline: true })).toBe('RIDER_OFFLINE');
  });
  it('trusts only the real durations, never digits from ids or timestamps', async () => {
    const { ungroundedClaim } = await import('../src/support.js');
    const f = { order_id: '3-15-20', promised_at: '2026-01-03T15:20:00Z', total: 45, status: 'PICKED_UP', eta_minutes: 12, late_by_minutes: 7 };
    for (const ok of ['It is on its way to you, about 12 minutes away.', 'It is running 7 minutes late.', 'It has not been delivered yet.'])
      expect(ungroundedClaim(ok, f), ok).toBeNull();
    for (const lie of ['It will arrive in 3 minutes.', 'About 15 min.', '20 minutes left.', '45 minutes.', 'In 12 hours.', 'In five minutes.', 'It arrives at 15:20.', 'By 8 pm.', 'It was delivered.', 'It was cancelled.', 'Status READY.'])
      expect(ungroundedClaim(lie, f), lie).not.toBeNull();
  });
  it('keeps surge between 1x and 2x', async () => {
    const { surgeFor } = await import('../src/surge.js');
    expect(surgeFor(0, 0).multiplier).toBe(1);
    expect(surgeFor(5, 10).multiplier).toBe(1);
    expect(surgeFor(30, 10).multiplier).toBe(1.5);
    expect(surgeFor(1000, 0).multiplier).toBe(2);
  });
});
