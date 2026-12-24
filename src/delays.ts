import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { auth } from './auth.js';
import { one, rows } from './db.js';
import { conflict, isUuid, notFound } from './errors.js';
import { distanceM, travelSec } from './geo.js';
import { riderPosition } from './locations.js';
import { describe, dropOf, loadOrder, pickupOf } from './orders.js';
import { enqueueDispatch } from './queue.js';
import { IdParam, errors, secured } from './schemas.js';
import { surgeAt } from './surge.js';

export type DelayReason =
  | 'ON_TIME' | 'CANCELLED' | 'PAYMENT_PENDING' | 'RESTAURANT_SLOW_TO_ACCEPT' | 'KITCHEN_DELAY'
  | 'NO_RIDER_AVAILABLE' | 'RIDERS_NOT_RESPONDING' | 'RIDER_OFFLINE' | 'RIDER_SLOW_TO_PICKUP' | 'SLOW_DELIVERY';

export const EXPLAIN: Record<DelayReason, string> = {
  ON_TIME: 'The order is on schedule.',
  CANCELLED: 'The order was cancelled.',
  PAYMENT_PENDING: 'The payment has not been confirmed yet, so the restaurant has not started.',
  RESTAURANT_SLOW_TO_ACCEPT: 'The restaurant took longer than usual to accept the order.',
  KITCHEN_DELAY: 'The kitchen is taking longer than its usual preparation time.',
  NO_RIDER_AVAILABLE: 'The food is ready, but every rider nearby has been busy.',
  RIDERS_NOT_RESPONDING: 'The food is ready, but riders who were offered the order did not take it.',
  RIDER_OFFLINE: "We have lost contact with the rider's phone.",
  RIDER_SLOW_TO_PICKUP: 'The rider is taking longer than usual to reach the restaurant.',
  SLOW_DELIVERY: 'The ride to the customer is taking longer than usual.',
};

type Evidence = { missedOffers: number; riderOffline: boolean; etaSeconds: number | null };

/** Rules only: compares each stage of the real timeline with its budget and blames the one that overran most. */
export function classifyDelay(o: any, ev: Evidence, now = Date.now()) {
  const ms = (d: any) => (d ? new Date(d).getTime() : null);
  const end = ms(o.delivered_at) ?? ms(o.cancelled_at) ?? now;
  const span = (from: number | null, to: number | null) => (from === null ? 0 : Math.max(0, ((to ?? end) - from) / 1000));
  const ride = travelSec(distanceM(pickupOf(o), dropOf(o)));
  const stages: { reason: DelayReason; took: number; budget: number }[] = [
    { reason: 'PAYMENT_PENDING', took: span(ms(o.placed_at), ms(o.paid_at)), budget: 120 },
    { reason: 'RESTAURANT_SLOW_TO_ACCEPT', took: span(ms(o.paid_at), ms(o.accepted_at)), budget: 180 },
    { reason: 'KITCHEN_DELAY', took: span(ms(o.accepted_at), ms(o.ready_at)), budget: o.prep_minutes * 60 },
    { reason: ev.missedOffers ? 'RIDERS_NOT_RESPONDING' : 'NO_RIDER_AVAILABLE', took: span(ms(o.ready_at), ms(o.assigned_at)), budget: 120 },
    { reason: 'RIDER_SLOW_TO_PICKUP', took: span(ms(o.assigned_at), ms(o.picked_up_at)), budget: 600 },
    { reason: 'SLOW_DELIVERY', took: span(ms(o.picked_up_at), ms(o.delivered_at)), budget: ride + 300 },
  ];
  const expected = ms(o.delivered_at) ?? now + (ev.etaSeconds ?? 0) * 1000;
  const lateSec = (expected - ms(o.promised_at)!) / 1000;
  const worst = stages.reduce((a, b) => (b.took - b.budget > a.took - a.budget ? b : a));
  const carrying = o.status === 'PICKED_UP' || (o.status === 'READY' && o.rider_id);

  let reason: DelayReason = 'ON_TIME';
  if (o.status === 'CANCELLED') reason = 'CANCELLED';
  else if (carrying && ev.riderOffline) reason = 'RIDER_OFFLINE';
  else if (lateSec > 60 || worst.took > worst.budget) reason = worst.reason;
  const isLate = o.status !== 'CANCELLED' && lateSec > 60;
  return {
    is_late: isLate,
    late_by_minutes: isLate ? Math.ceil(lateSec / 60) : 0,
    reason,
    explanation: EXPLAIN[reason],
    evidence: {
      missed_offers: ev.missedOffers,
      rider_offline: ev.riderOffline,
      stages: stages.filter((s) => s.took > 0).map((s) => ({ stage: s.reason, took_seconds: Math.round(s.took), budget_seconds: Math.round(s.budget) })),
    },
  };
}

export async function delayFor(o: any) {
  const [view, missed, pos] = await Promise.all([
    describe(o),
    one(`SELECT count(*)::int AS n FROM offers WHERE order_id = $1 AND status IN ('EXPIRED','REJECTED')`, [o.id]),
    o.rider_id ? riderPosition(o.rider_id) : null,
  ]);
  const delay = classifyDelay(o, { missedOffers: missed.n, riderOffline: Boolean(o.rider_id) && !pos?.online, etaSeconds: view.eta_seconds });
  return { view, delay };
}

export function opsRoutes(app: FastifyInstance) {
  app.get(
    '/api/orders/:id/delay',
    { onRequest: auth(), schema: { tags: ['orders'], summary: 'Is this order late, and why (classified from its real timeline)', security: secured, params: IdParam } },
    async (req) => {
      const { view, delay } = await delayFor(await loadOrder((req.params as any).id, req.actor));
      return { order_id: view.id, status: view.status, eta_minutes: view.eta_minutes, promised_at: view.promised_at, ...delay };
    },
  );

  app.get(
    '/api/ops/delays',
    { onRequest: auth('admin'), schema: { tags: ['ops'], summary: 'Live orders with a problem, classified by reason', security: secured, response: { 200: Type.Any(), ...errors(401, 403) } } },
    async () => {
      const live = await rows(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY placed_at LIMIT 200`);
      const checked = await Promise.all(live.map(delayFor));
      const problems = checked.filter((c) => c.delay.reason !== 'ON_TIME');
      const by: Record<string, number> = {};
      for (const p of problems) by[p.delay.reason] = (by[p.delay.reason] ?? 0) + 1;
      return {
        checked: checked.length,
        by_reason: by,
        orders: problems.map(({ view, delay }) => ({ order_id: view.id, status: view.status, dispatch_state: view.dispatch_state, ...delay })),
      };
    },
  );

  app.get(
    '/api/ops/stats',
    { onRequest: auth('admin'), schema: { tags: ['ops'], summary: 'Order counts and dispatch invariants, checked against the raw rows', security: secured } },
    async () => {
      const s = await one(`SELECT
        (SELECT json_object_agg(status, n) FROM (SELECT status, count(*) n FROM orders GROUP BY 1) x) AS orders,
        (SELECT json_object_agg(status, n) FROM (SELECT status, count(*) n FROM offers GROUP BY 1) x) AS offers,
        (SELECT count(*)::int FROM (SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY 1 HAVING count(*) > 1) x) AS double_assigned_orders,
        (SELECT count(*)::int FROM (SELECT o.rider_id FROM orders o JOIN riders r ON r.id = o.rider_id WHERE o.status IN ('READY','PICKED_UP')
                                    GROUP BY o.rider_id, r.capacity HAVING count(*) > r.capacity) x) AS riders_over_capacity,
        (SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM assigned_at - ready_at))::numeric, 2)::float FROM orders WHERE assigned_at IS NOT NULL) AS p50_assign_seconds,
        (SELECT round(percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM assigned_at - ready_at))::numeric, 2)::float FROM orders WHERE assigned_at IS NOT NULL) AS p95_assign_seconds`);
      return s;
    },
  );

  app.get(
    '/api/ops/surge',
    {
      onRequest: auth(),
      schema: {
        tags: ['ops'], summary: 'Demand against free riders at a point, and the resulting surge', security: secured,
        querystring: Type.Object({ lat: Type.String({ pattern: '^-?\\d+(\\.\\d+)?$' }), lng: Type.String({ pattern: '^-?\\d+(\\.\\d+)?$' }) }),
      },
    },
    async (req) => {
      const q = req.query as any;
      const s = await surgeAt({ lat: Math.max(-85, Math.min(85, Number(q.lat))), lng: Math.max(-180, Math.min(180, Number(q.lng))) });
      return { multiplier: s.multiplier, waiting_orders: s.waiting, free_rider_slots: s.freeSlots, search_radius_m: s.radiusM };
    },
  );

  app.post(
    '/api/ops/orders/:id/redispatch',
    { onRequest: auth('admin'), schema: { tags: ['ops'], summary: 'Restart the rider search for an escalated order', security: secured, params: IdParam } },
    async (req) => {
      const { id } = req.params as any;
      const o = isUuid(id) && (await one(
        `UPDATE orders SET dispatch_state = 'SEARCHING', dispatch_tries = 0, next_dispatch_at = now()
         WHERE id = $1 AND status = 'READY' AND rider_id IS NULL AND dispatch_state <> 'OFFERED' RETURNING id`, [id]));
      if (!o) throw isUuid(id) ? conflict('NOT_WAITING', 'This order is not waiting for a rider') : notFound('Order');
      await rows('INSERT INTO order_events(order_id, type, actor_role, actor_id) VALUES ($1,$2,$3,$4)', [id, 'REDISPATCHED', 'admin', req.actor.id]);
      await enqueueDispatch(id);
      return { ok: true };
    },
  );
}
