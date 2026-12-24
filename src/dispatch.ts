import { randomUUID } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import { Worker } from 'bullmq';
import type { FastifyInstance } from 'fastify';
import { selfRider } from './auth.js';
import { config } from './config.js';
import { one, rows, tx } from './db.js';
import { conflict, isUuid, notFound } from './errors.js';
import { distanceM } from './geo.js';
import { flushPositions, nearbyRiders, nudgeWaiting, riderPosition, sweepOffline, type Nearby } from './locations.js';
import { announce, describe, dropOf, freeRider, logEvent, pickupOf } from './orders.js';
import { enqueueDispatch, enqueueExpiry, type DispatchJob } from './queue.js';
import { limit } from './ratelimit.js';
import { workerConnection } from './redis.js';
import { errors, secured } from './schemas.js';
import { surgeAt } from './surge.js';

/** A rider already heading to the same kitchen counts as this much closer, so one trip can carry both orders. */
const BATCH_BONUS_M = 700;
const BATCH_MAX_DROP_GAP_M = 2_500;

type Candidate = Nearby & { batchWith: string | null; score: number };

/** Riders who may be offered this order, best first: free capacity, not already asked, batch-friendly, near. */
async function rankCandidates(order: any, near: Nearby[]): Promise<Candidate[]> {
  if (!near.length) return [];
  const ids = near.map((n) => n.id);
  const free = await rows(
    `SELECT r.id, r.load,
            (SELECT json_agg(json_build_object('id', o.id, 'lat', o.drop_lat, 'lng', o.drop_lng))
               FROM orders o WHERE r.load > 0 AND o.rider_id = r.id AND o.status = 'READY' AND o.restaurant_id = $2) AS same_kitchen
     FROM riders r
     WHERE r.id = ANY($1::uuid[]) AND r.load < r.capacity
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = $3 AND f.rider_id = r.id
                         AND (f.status = 'REJECTED' OR (f.status = 'EXPIRED' AND f.closed_at > now() - make_interval(secs => $4))))`,
    [ids, order.restaurant_id, order.id, config.reofferCooldownMs / 1000],
  );
  const byId = new Map(free.map((r) => [r.id, r]));
  return near
    .filter((n) => byId.has(n.id))
    .map((n) => {
      const partner = (byId.get(n.id).same_kitchen ?? []).find((o: any) => distanceM(o, dropOf(order)) <= BATCH_MAX_DROP_GAP_M);
      return { ...n, batchWith: partner?.id ?? null, score: n.distance - (partner ? BATCH_BONUS_M : 0) };
    })
    .sort((a, b) => Number(a.seeded) - Number(b.seeded) || a.score - b.score);
}

export type DispatchOutcome = 'OFFERED' | 'NO_RIDER' | 'NOT_NEEDED';

/** Finds the best rider for one READY order and reserves a slot for them. Safe to run any number of times in parallel. */
export async function dispatchOrder(orderId: string): Promise<DispatchOutcome> {
  const order = await one(
    `SELECT * FROM orders o WHERE id = $1 AND status = 'READY' AND rider_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM offers WHERE order_id = o.id AND status = 'PENDING')`, [orderId]);
  if (!order) return 'NOT_NEEDED';
  const surge = await surgeAt(pickupOf(order));
  let ranked = await rankCandidates(order, await nearbyRiders(pickupOf(order), surge.radiusM, 50));
  // The 50 nearest can all be full in a rush, so look at everyone in range before giving up.
  if (!ranked.length) ranked = await rankCandidates(order, await nearbyRiders(pickupOf(order), surge.radiusM, 1000));

  for (const c of ranked.slice(0, 15)) {
    // Each attempt is its own transaction holding one order lock and at most one rider lock: no deadlocks.
    const res = await tx(async (t) => {
      const o = await one(`SELECT id FROM orders WHERE id = $1 AND status = 'READY' AND rider_id IS NULL FOR UPDATE`, [orderId], t);
      if (!o || (await one(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId], t))) return 'NOT_NEEDED' as const;
      // The slot is reserved when the offer is made. Parallel dispatchers queue on this row and re-check load < capacity.
      const slot = await one('UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity RETURNING id', [c.id], t);
      if (!slot) return null;
      const trip = c.distance + distanceM(pickupOf(order), dropOf(order));
      const payout = Math.round((2500 + (trip / 1000) * 800) * surge.multiplier);
      const offerId = randomUUID();
      await t.query(
        `INSERT INTO offers(id, order_id, rider_id, distance_m, payout_paise, surge, batch_with, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7, clock_timestamp() + make_interval(secs => $8))`,
        [offerId, orderId, c.id, Math.round(c.distance), payout, surge.multiplier, c.batchWith, config.offerTimeoutMs / 1000]);
      await t.query(`UPDATE orders SET dispatch_state = 'OFFERED', next_dispatch_at = NULL WHERE id = $1`, [orderId]);
      await logEvent(t, orderId, 'OFFERED', 'dispatcher', null, { rider_id: c.id, distance_m: Math.round(c.distance), surge: surge.multiplier });
      return offerId;
    });
    if (res === 'NOT_NEEDED') return res;
    if (res) {
      await enqueueExpiry(res, config.offerTimeoutMs + 50);
      return 'OFFERED';
    }
  }

  // Nobody free: retry with backoff (2 s up to 6 s). A rider finishing a delivery nearby wakes the order sooner.
  await rows(
    `UPDATE orders SET dispatch_tries = dispatch_tries + 1,
       dispatch_state = CASE WHEN ready_at < now() - make_interval(secs => $2) THEN 'ESCALATED' ELSE 'SEARCHING' END,
       next_dispatch_at = CASE WHEN ready_at < now() - make_interval(secs => $2) THEN NULL
                               ELSE now() + make_interval(secs => LEAST(6, 2 + dispatch_tries * 0.5)) END
     WHERE id = $1 AND status = 'READY' AND rider_id IS NULL AND dispatch_state <> 'OFFERED'`,
    [orderId, config.escalateAfterMs / 1000]);
  return 'NO_RIDER';
}

/** Closes a pending offer and frees the reserved slot. Must run inside a transaction that holds the order lock. */
async function closeOffer(t: any, offer: any, status: 'EXPIRED' | 'REJECTED') {
  await t.query('UPDATE offers SET status = $2, closed_at = now() WHERE id = $1', [offer.id, status]);
  await freeRider(t, offer.rider_id);
  await t.query(`UPDATE orders SET dispatch_state = 'SEARCHING', dispatch_tries = 0, next_dispatch_at = now() + interval '1 second' WHERE id = $1`, [offer.order_id]);
  await logEvent(t, offer.order_id, `OFFER_${status}`, status === 'EXPIRED' ? 'dispatcher' : 'rider', offer.rider_id, { offer_id: offer.id });
}
const lockOffer = async (t: any, offerId: string) => {
  const ref = await one('SELECT order_id FROM offers WHERE id = $1', [offerId], t);
  if (!ref) return null;
  const order = await one('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [ref.order_id], t);
  // clock_timestamp, not now(): time spent waiting for the lock counts against the 30 seconds.
  const offer = await one('SELECT *, expires_at <= clock_timestamp() AS overdue FROM offers WHERE id = $1 FOR UPDATE', [offerId], t);
  return { order, offer };
};

/** The timeout. Moves the order on to the next rider. */
export async function expireOffer(offerId: string) {
  const orderId = await tx(async (t) => {
    const l = await lockOffer(t, offerId);
    if (!l || l.offer.status !== 'PENDING' || !l.offer.overdue) return null;
    await closeOffer(t, l.offer, 'EXPIRED');
    return l.order.id as string;
  });
  if (orderId) await enqueueDispatch(orderId);
  return orderId !== null;
}

export async function acceptOffer(riderId: string, offerId: string) {
  if (!isUuid(offerId)) throw notFound('Offer');
  const res = await tx(async (t) => {
    const l = await lockOffer(t, offerId);
    if (!l || l.offer.rider_id !== riderId) throw notFound('Offer');
    const { offer, order } = l;
    if (offer.status === 'ACCEPTED') return { kind: 'again' as const, order, offer };
    if (offer.status === 'PENDING' && offer.overdue) {
      // The timeout job has not run yet, but the clock decides, not the job.
      await closeOffer(t, offer, 'EXPIRED');
      return { kind: 'late' as const, order, offer };
    }
    if (offer.status !== 'PENDING') return { kind: offer.status === 'EXPIRED' ? ('late' as const) : ('closed' as const), order: null, offer };
    if (order.status !== 'READY' || order.rider_id) return { kind: 'closed' as const, order: null, offer };

    await t.query(`UPDATE offers SET status = 'ACCEPTED', closed_at = now() WHERE id = $1`, [offerId]);
    // Orders this rider will collect from the same kitchen become one batch.
    const partner = await one(
      `SELECT id, batch_id FROM orders WHERE rider_id = $1 AND status = 'READY' AND restaurant_id = $2 AND id <> $3 ORDER BY assigned_at LIMIT 1`,
      [riderId, order.restaurant_id, order.id], t);
    const batchId = partner ? (partner.batch_id ?? partner.id) : null;
    // The slot was reserved with the offer, so rider load does not change here.
    const next = await one(
      `UPDATE orders SET rider_id = $2, assigned_at = now(), dispatch_state = 'ASSIGNED', next_dispatch_at = NULL, batch_id = $3
       WHERE id = $1 AND rider_id IS NULL AND status = 'READY' RETURNING *`, [order.id, riderId, batchId], t);
    await logEvent(t, order.id, 'ASSIGNED', 'rider', riderId, { offer_id: offerId, batch_id: batchId });
    return { kind: 'accepted' as const, order: next, offer, joined: partner && !partner.batch_id ? partner.id : null, batchId };
  });

  if (res.kind === 'late') {
    if (res.order) await enqueueDispatch(res.order.id);
    throw conflict('OFFER_EXPIRED', 'This offer timed out and the order has moved to another rider');
  }
  if (res.kind === 'closed') throw conflict('OFFER_CLOSED', `This offer is no longer open (${res.offer.status})`);
  if (res.kind === 'accepted') {
    // Label only, so it stays outside the assignment transaction, which may lock just one order.
    if (res.joined) await rows('UPDATE orders SET batch_id = $2 WHERE id = $1 AND batch_id IS NULL', [res.joined, res.batchId]);
    await announce(res.order);
  }
  return res.order;
}

export async function rejectOffer(riderId: string, offerId: string) {
  if (!isUuid(offerId)) throw notFound('Offer');
  const orderId = await tx(async (t) => {
    const l = await lockOffer(t, offerId);
    if (!l || l.offer.rider_id !== riderId) throw notFound('Offer');
    if (l.offer.status === 'REJECTED') return null;
    if (l.offer.status !== 'PENDING') throw conflict('OFFER_CLOSED', `This offer is no longer open (${l.offer.status})`);
    await closeOffer(t, l.offer, 'REJECTED');
    return l.order.id as string;
  });
  if (orderId) {
    await enqueueDispatch(orderId);
    const pos = await riderPosition(riderId);
    if (pos?.online) await nudgeWaiting(pos, 1);
  }
}

/** Safety net: everything the queue does can be rediscovered from Postgres, so a lost job only costs a second. */
export async function sweepDispatch() {
  const overdue = await rows(`SELECT id FROM offers WHERE status = 'PENDING' AND expires_at < now() - interval '500 milliseconds' ORDER BY expires_at LIMIT 100`);
  for (const o of overdue) await expireOffer(o.id);
  const due = await rows(
    `SELECT id FROM orders WHERE status = 'READY' AND rider_id IS NULL AND next_dispatch_at <= now() ORDER BY ready_at LIMIT 50`);
  await Promise.all(due.map((o) => enqueueDispatch(o.id)));
}

export function startWorker() {
  const worker = new Worker<DispatchJob>(
    'dispatch',
    async (job) => {
      if ('orderId' in job.data) return dispatchOrder(job.data.orderId);
      return expireOffer(job.data.offerId);
    },
    { connection: workerConnection as any, prefix: 'tl:bull', concurrency: config.dispatchConcurrency },
  );
  worker.on('error', (err) => console.error('worker error:', err.message));
  worker.on('failed', (job, err) => console.error(`job ${job?.id} failed:`, err.message));

  const every = (ms: number, name: string, fn: () => Promise<unknown>) => {
    let busy = false;
    return setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        await fn();
      } catch (err: any) {
        console.error(`${name} failed:`, err.message);
      } finally {
        busy = false;
      }
    }, ms);
  };
  const timers = [
    every(1_000, 'dispatch sweep', sweepDispatch),
    every(Math.min(5_000, config.riderOfflineMs / 2), 'offline sweep', sweepOffline),
  ];
  return {
    async close() {
      timers.forEach(clearInterval);
      await worker.close();
    },
  };
}

/** Pings land in whichever API process received them, so each API process flushes its own. */
export const startPositionFlush = () => {
  const t = setInterval(() => flushPositions().catch((err) => console.error('position flush failed:', err.message)), 10_000);
  return () => clearInterval(t);
};

export function offerRoutes(app: FastifyInstance) {
  const params = Type.Object({ id: Type.String(), offerId: Type.String() });

  app.get(
    '/api/riders/:id/offers',
    {
      onRequest: selfRider,
      schema: {
        tags: ['riders'],
        summary: 'Offers waiting for this rider to answer',
        security: secured,
        params: Type.Object({ id: Type.String() }),
        response: {
          200: Type.Object({
            offers: Type.Array(Type.Object({ offer_id: Type.String(), order_id: Type.String() }, { additionalProperties: true })),
          }),
          ...errors(401, 403),
        },
      },
    },
    async (req) => {
      const { id } = req.params as any;
      if (!isUuid(id)) throw notFound('Rider');
      const list = await rows(
        `SELECT f.*, o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng FROM offers f JOIN orders o ON o.id = f.order_id
         WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > clock_timestamp() ORDER BY f.created_at`, [id]);
      return {
        offers: list.map((f) => ({
          offer_id: f.id, order_id: f.order_id, expires_at: f.expires_at.toISOString(),
          distance_m: f.distance_m, payout: f.payout_paise / 100, surge: Math.round(f.surge * 100) / 100, batch_with: f.batch_with,
          pickup: pickupOf(f), drop: dropOf(f),
        })),
      };
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      onRequest: [selfRider, limit('offer', 240, 60)],
      schema: {
        tags: ['riders'],
        summary: 'Accept an offer within 30 seconds',
        description: 'Repeating an accept that already succeeded returns the same result. After the timeout: 409 OFFER_EXPIRED.',
        security: secured,
        params,
        response: { 200: Type.Object({ ok: Type.Boolean(), offer_id: Type.String(), order_id: Type.String(), rider_id: Type.String(), order: Type.Any() }), ...errors(401, 403, 404, 409, 429) },
      },
    },
    async (req) => {
      const { id, offerId } = req.params as any;
      const order = await acceptOffer(id, offerId);
      return { ok: true, offer_id: offerId, order_id: order.id, rider_id: id, order: await describe(order) };
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/reject',
    {
      onRequest: [selfRider, limit('offer', 240, 60)],
      schema: { tags: ['riders'], summary: 'Decline an offer so that the next rider is asked at once', security: secured, params, response: { 200: Type.Object({ ok: Type.Boolean() }), ...errors(401, 403, 404, 409, 429) } },
    },
    async (req) => {
      const { id, offerId } = req.params as any;
      await rejectOffer(id, offerId);
      return { ok: true };
    },
  );
}
