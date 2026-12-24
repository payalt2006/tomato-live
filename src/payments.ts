import { createHmac, timingSafeEqual } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { one, tx } from './db.js';
import { AppError, isUuid, notFound } from './errors.js';
import { announce, logEvent } from './orders.js';
import { errors } from './schemas.js';

export const sign = (secret: string, t: number, raw: string | Buffer) =>
  createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex');

/** Checks the signature over the exact bytes received, then the age of the timestamp it covers. */
export function verifySignature(header: unknown, raw: Buffer, nowSec = Date.now() / 1000) {
  const bad = (msg: string) => new AppError(401, 'INVALID_SIGNATURE', msg);
  if (typeof header !== 'string') throw bad('X-Signature header is missing');
  const parts = header.split(',').map((p) => p.trim().split('='));
  const t = parts.find(([k]) => k === 't')?.[1];
  const sigs = parts.filter(([k]) => k === 'v1').map(([, v]) => v ?? '');
  if (!t || !/^\d{1,12}$/.test(t) || !sigs.length) throw bad('X-Signature must look like t=<unix seconds>,v1=<hex>');
  const expected = Buffer.from(sign(config.webhookSecret, Number(t), raw), 'hex');
  const ok = sigs.some((s) => /^[0-9a-f]{64}$/i.test(s) && timingSafeEqual(Buffer.from(s, 'hex'), expected));
  if (!ok) throw bad('Signature does not match');
  if (Math.abs(nowSec - Number(t)) > config.webhookToleranceSec)
    throw new AppError(401, 'STALE_SIGNATURE', 'Signature timestamp is too old: possible replay');
}

type Event = { id: string; type: string; data: { order_id: string; amount: number } };

async function applyEvent(e: Event) {
  if (!isUuid(e.data.order_id)) throw notFound('Order');
  return tx(async (t) => {
    const o = await one('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [e.data.order_id], t);
    if (!o) throw notFound('Order');
    const amount = Math.round(e.data.amount * 100);
    // The primary key on the event id makes each event count once, even when copies arrive together.
    const fresh = await one(
      `INSERT INTO payment_events(id, type, order_id, amount_paise, outcome) VALUES ($1,$2,$3,$4,'RECEIVED') ON CONFLICT (id) DO NOTHING RETURNING id`,
      [e.id, e.type, o.id, amount], t);
    if (!fresh) return { order: o, outcome: 'DUPLICATE', changed: false };

    const finish = async (outcome: string, set?: string) => {
      await t.query('UPDATE payment_events SET outcome = $2 WHERE id = $1', [e.id, outcome]);
      if (!set) return { order: o, outcome, changed: false };
      const order = await one(`UPDATE orders SET ${set} WHERE id = $1 RETURNING *`, [o.id], t);
      await logEvent(t, o.id, outcome, 'payment', null, { event_id: e.id });
      return { order, outcome, changed: true };
    };
    if (e.type === 'payment.failed') return o.payment_status === 'PENDING' ? finish('PAYMENT_FAILED', `payment_status = 'FAILED'`) : finish('IGNORED');
    if (e.type !== 'payment.succeeded') return finish('IGNORED');
    // Throwing rolls back the event row too, so a corrected delivery with the same id can still succeed.
    if (amount !== o.total_paise)
      throw new AppError(422, 'AMOUNT_MISMATCH', 'Paid amount does not match the order total', { expected: o.total_paise / 100, received: e.data.amount });
    if (o.payment_status === 'PAID' || o.payment_status === 'REFUND_PENDING') return finish('ALREADY_PAID');
    if (o.status === 'CANCELLED') return finish('PAID_AFTER_CANCEL', `payment_status = 'REFUND_PENDING', paid_at = now()`);
    return finish('PAYMENT_SUCCEEDED',
      `payment_status = 'PAID', paid_at = now()` + (config.autoAcceptOnPayment ? `, status = 'ACCEPTED', accepted_at = now()` : ''));
  });
}

export function paymentRoutes(app: FastifyInstance) {
  app.post(
    '/api/payments/webhook',
    {
      // Before validation, so an unsigned caller learns nothing about what a valid body looks like.
      preValidation: async (req: FastifyRequest) => verifySignature(req.headers['x-signature'], req.rawBody ?? Buffer.alloc(0)),
      schema: {
        tags: ['payments'],
        summary: 'Signed events from the payment provider',
        description:
          'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Forged signatures and timestamps more than 5 minutes off are 401. ' +
          'A repeated event id is acknowledged with `duplicate: true` and changes nothing. `amount` is in rupees and must equal the order total. ' +
          'A successful payment moves the order from PLACED to ACCEPTED.',
        body: Type.Object({
          id: Type.String({ minLength: 1, maxLength: 200 }),
          type: Type.String({ examples: ['payment.succeeded'] }),
          data: Type.Object({ order_id: Type.String(), amount: Type.Number({ minimum: 0, maximum: 1_000_000 }) }),
        }),
        response: {
          200: Type.Object({ received: Type.Boolean(), duplicate: Type.Boolean(), outcome: Type.String(), order_id: Type.String(), order_status: Type.String(), payment_status: Type.String() }),
          ...errors(400, 401, 404, 422),
        },
      },
    },
    async (req) => {
      const { order, outcome, changed } = await applyEvent(req.body as Event);
      if (changed) await announce(order);
      return {
        received: true, duplicate: outcome === 'DUPLICATE', outcome,
        order_id: order.id, order_status: order.status, payment_status: order.payment_status,
      };
    },
  );
}
