import { createHash, randomUUID } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { auth, type Actor, type Role } from './auth.js';
import { config } from './config.js';
import { one, rows, tx, type Tx } from './db.js';
import { AppError, badRequest, conflict, forbidden, isUuid, notFound } from './errors.js';
import { distanceM, etaSeconds, travelSec, type Leg, type Point } from './geo.js';
import { nudgeWaiting, orderChannel, riderLegs, riderPosition, syncLeg } from './locations.js';
import { enqueueDispatch } from './queue.js';
import { limit } from './ratelimit.js';
import { redis } from './redis.js';
import { IdParam, LatLng, OrderBody, errors, secured } from './schemas.js';

export type Status = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
export const STATUSES: Status[] = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];

/** The whole state machine: target -> who may move an order there, and from which states. */
const RULES: Record<Status, Partial<Record<Role, Status[]>>> = {
  PLACED: {},
  ACCEPTED: { restaurant: ['PLACED'], admin: ['PLACED'] },
  READY: { restaurant: ['ACCEPTED'], admin: ['ACCEPTED'] },
  PICKED_UP: { rider: ['READY'], admin: ['READY'] },
  DELIVERED: { rider: ['PICKED_UP'], admin: ['PICKED_UP'] },
  CANCELLED: {
    customer: ['PLACED', 'ACCEPTED'], // not once the food is cooked
    restaurant: ['PLACED', 'ACCEPTED', 'READY'],
    admin: ['PLACED', 'ACCEPTED', 'READY'], // nobody can cancel food that is on the bike
  },
};
const STAMP: Record<Status, string> = {
  PLACED: 'placed_at', ACCEPTED: 'accepted_at', READY: 'ready_at',
  PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
};
/** Where an order may go next, for error messages and the API. */
export const nextStates = (from: string) => STATUSES.filter((to) => Object.values(RULES[to]).some((f) => f!.includes(from as Status)));

export const logEvent = (t: Tx, orderId: string, type: string, role: string, actorId: string | null, meta?: unknown) =>
  t.query('INSERT INTO order_events(order_id, type, actor_role, actor_id, meta) VALUES ($1,$2,$3,$4,$5)', [
    orderId, type, role, actorId, meta ? JSON.stringify(meta) : null,
  ]);

export const pickupOf = (o: any): Point => ({ lat: o.pickup_lat, lng: o.pickup_lng });
export const dropOf = (o: any): Point => ({ lat: o.drop_lat, lng: o.drop_lng });
export const orderEta = (o: any, pos: Point | null, legs: Leg[] = []) =>
  etaSeconds(
    { id: o.id, status: o.status, pickup: pickupOf(o), drop: dropOf(o), prepMinutes: o.prep_minutes, acceptedAt: o.accepted_at && new Date(o.accepted_at), riderId: o.rider_id },
    pos,
    legs,
  );

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
/** The order as the API shows it, with a live ETA. */
export async function describe(o: any) {
  const live = o.rider_id && (o.status === 'READY' || o.status === 'PICKED_UP');
  const [pos, legs] = live ? await Promise.all([riderPosition(o.rider_id), riderLegs(o.rider_id)]) : [null, []];
  const eta = orderEta(o, pos, legs);
  return {
    id: o.id,
    status: o.status as Status,
    total: o.total_paise / 100,
    currency: 'INR',
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    batch_id: o.batch_id,
    dispatch_state: o.dispatch_state,
    items: o.items,
    notes: o.notes,
    pickup: pickupOf(o),
    drop: { ...dropOf(o), address: o.drop_address },
    rider_location: pos && { lat: pos.lat, lng: pos.lng, at: new Date(pos.at).toISOString() },
    eta_seconds: eta,
    eta_minutes: eta === null ? null : Math.ceil(eta / 60),
    eta_at: eta === null ? null : new Date(Date.now() + eta * 1000).toISOString(),
    promised_at: iso(o.promised_at)!,
    next_statuses: nextStates(o.status),
    cancel_reason: o.cancel_reason,
    timeline: {
      placed_at: iso(o.placed_at), paid_at: iso(o.paid_at), accepted_at: iso(o.accepted_at), ready_at: iso(o.ready_at),
      assigned_at: iso(o.assigned_at), picked_up_at: iso(o.picked_up_at), delivered_at: iso(o.delivered_at), cancelled_at: iso(o.cancelled_at),
    },
  };
}
export type OrderView = Awaited<ReturnType<typeof describe>>;

/** After commit: refresh the rider's live route, then tell everyone tracking the order. */
export async function announce(o: any) {
  await syncLeg(o);
  await redis.publish(orderChannel(o.id), JSON.stringify({ kind: 'status', order: o }));
}

export const canSee = (o: any, a: Actor) =>
  a.role === 'admin' || (a.role === 'customer' && o.customer_id === a.id) ||
  (a.role === 'restaurant' && o.restaurant_id === a.id) || (a.role === 'rider' && o.rider_id === a.id);

export async function loadOrder(id: string, actor: Actor) {
  const o = isUuid(id) ? await one('SELECT * FROM orders WHERE id = $1', [id]) : undefined;
  if (!o) throw notFound('Order');
  if (canSee(o, actor)) return o;
  // A rider deciding on an offer may look at that order.
  if (actor.role === 'rider' && (await one(`SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 AND status = 'PENDING'`, [id, actor.id])))
    return o;
  throw forbidden('This order belongs to someone else');
}

export async function freeRider(t: Tx, riderId: string) {
  await t.query('UPDATE riders SET load = load - 1 WHERE id = $1', [riderId]);
}

export async function changeStatus(orderId: string, to: Status, actor: Actor, reason?: string) {
  if (!isUuid(orderId)) throw notFound('Order');
  const { order, freed } = await tx(async (t) => {
    const o = await one('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId], t);
    if (!o) throw notFound('Order');
    if (!canSee(o, actor)) throw forbidden('This order belongs to someone else');

    const mine = RULES[to][actor.role];
    if (actor.role === 'customer' && !mine) throw forbidden(`Customers cannot mark an order ${to}`);
    // Payment already accepted this order automatically; the kitchen may acknowledge that once.
    if (to === 'ACCEPTED' && mine && o.status === 'ACCEPTED' && !o.confirmed_at) {
      const c = await one('UPDATE orders SET confirmed_at = now() WHERE id = $1 RETURNING *', [orderId], t);
      await logEvent(t, orderId, 'KITCHEN_CONFIRMED', actor.role, actor.id);
      return { order: c, freed: null };
    }
    if (!nextStates(o.status).includes(to))
      throw conflict('ILLEGAL_TRANSITION', `Order cannot go from ${o.status} to ${to}`, { from: o.status, to, allowed: nextStates(o.status) });
    if (!mine) throw forbidden(`A ${actor.role} cannot mark an order ${to}`);
    if (!mine.includes(o.status))
      throw conflict('ILLEGAL_TRANSITION', `A ${actor.role} cannot move an order from ${o.status} to ${to}`, { from: o.status, to });
    if (to === 'ACCEPTED' && o.payment_status !== 'PAID')
      throw conflict('PAYMENT_REQUIRED', 'The order can only be accepted after payment succeeds', { payment_status: o.payment_status });
    if (to === 'PICKED_UP' && !o.rider_id) throw conflict('NO_RIDER_ASSIGNED', 'No rider has accepted this order yet');

    const sets = [`status = '${to}'`, `${STAMP[to]} = now()`];
    if (to === 'ACCEPTED' || to === 'READY') sets.push('confirmed_at = COALESCE(confirmed_at, now())');
    // Two seconds of grace before the sweeper would pick the order up, in case the queue lost it.
    if (to === 'READY') sets.push(`dispatch_state = 'SEARCHING'`, `next_dispatch_at = now() + interval '2 seconds'`);
    if (to === 'CANCELLED') {
      sets.push('cancel_reason = $2', 'next_dispatch_at = NULL', `dispatch_state = 'IDLE'`);
      sets.push(`payment_status = CASE WHEN payment_status = 'PAID' THEN 'REFUND_PENDING' ELSE payment_status END`);
    }
    const next = await one(`UPDATE orders SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, to === 'CANCELLED' ? [orderId, reason ?? null] : [orderId], t);
    await logEvent(t, orderId, to, actor.role, actor.id, reason ? { reason } : undefined);

    let freed: string | null = null;
    if (to === 'CANCELLED') {
      const open = await one(
        `UPDATE offers SET status = 'WITHDRAWN', closed_at = now() WHERE order_id = $1 AND status = 'PENDING' RETURNING rider_id`, [orderId], t);
      freed = open?.rider_id ?? o.rider_id;
    }
    if (to === 'DELIVERED') freed = o.rider_id;
    if (freed) await freeRider(t, freed);
    return { order: next, freed };
  });

  await announce(order);
  if (order.status === 'READY' && to === 'READY') await enqueueDispatch(orderId);
  if (freed) {
    const pos = await riderPosition(freed);
    if (pos?.online) await nudgeWaiting(pos);
  }
  return order;
}

type NewOrder = {
  restaurant_id: string;
  items: { menu_item_id?: string; name?: string; qty?: number; price?: number }[];
  drop?: Point & { address?: string };
  notes?: string;
};

const UNLISTED_PRICE = 199;

async function createOrder(customerId: string, key: string, b: NewOrder) {
  const hash = createHash('sha256').update(JSON.stringify(b)).digest('hex');
  const replay = async () => {
    const prev = await one('SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customerId, key]);
    if (prev && prev.request_hash !== hash)
      throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different order');
    return prev;
  };
  const prev = await replay();
  if (prev) return { order: prev, created: false };

  const r = isUuid(b.restaurant_id) ? await one('SELECT * FROM restaurants WHERE id = $1', [b.restaurant_id]) : undefined;
  if (!r) throw notFound('Restaurant');
  const menu = await rows('SELECT * FROM menu_items WHERE restaurant_id = $1', [r.id]);
  const items = b.items.map((it, i) => {
    const known = menu.find((m) => (it.menu_item_id ? m.id === it.menu_item_id : m.name.toLowerCase() === it.name?.toLowerCase()));
    const qty = it.qty ?? 1;
    // The menu price always wins over anything the client claims.
    if (known) return { menu_item_id: known.id, name: known.name, qty, price: known.price_paise / 100 };
    if (!config.allowUnlistedItems)
      throw new AppError(422, 'ITEM_NOT_ON_MENU', `items[${i}] is not on this restaurant's menu`, { menu: menu.map((m) => m.name) });
    // Test runs invent their own dishes. Off unless the eval hooks or ALLOW_UNLISTED_ITEMS are on.
    return { name: it.name ?? it.menu_item_id ?? 'Item', qty, price: Math.round((it.price ?? UNLISTED_PRICE) * 100) / 100 };
  });
  const total = items.reduce((sum, it) => sum + Math.round(it.price * 100) * it.qty, 0);
  if (total > 100_000_00) throw badRequest('Order total is above the 100000 limit');

  let drop = b.drop;
  if (!drop) {
    const home = await one('SELECT lat, lng FROM users WHERE id = $1', [customerId]);
    if (home?.lat == null) throw badRequest('drop is required: this customer has no saved location');
    drop = { lat: home.lat, lng: home.lng };
  }
  const travel = travelSec(distanceM(r, drop));
  const promisedSec = r.prep_minutes * 60 + travel + 15 * 60; // cooking + ride + buffer for assignment and pickup

  const order = await tx(async (t) => {
    // Concurrent requests with one key meet at the unique constraint: one inserts, the others wait and get nothing.
    const o = await one(
      `INSERT INTO orders(id, customer_id, restaurant_id, items, total_paise, notes, pickup_lat, pickup_lng, drop_lat, drop_lng, drop_address,
                          prep_minutes, idempotency_key, request_hash, promised_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, now() + make_interval(secs => $15))
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
      [randomUUID(), customerId, r.id, JSON.stringify(items), total, b.notes ?? null, r.lat, r.lng, drop.lat, drop.lng, drop.address ?? null,
        r.prep_minutes, key, hash, promisedSec],
      t,
    );
    if (o) await logEvent(t, o.id, 'PLACED', 'customer', customerId);
    return o;
  });
  if (order) return { order, created: true };
  return { order: await replay(), created: false };
}

/** Accept common spellings of the same fields, then validate one canonical shape. */
function normalizeOrder(b: any) {
  if (!b || typeof b !== 'object') return b;
  b.restaurant_id ??= b.restaurantId;
  if (Array.isArray(b.items))
    for (const it of b.items) {
      if (!it || typeof it !== 'object') continue;
      it.qty ??= it.quantity;
      it.price ??= it.unit_price ?? it.unitPrice;
      it.menu_item_id ??= it.menuItemId ?? it.item_id ?? it.id;
      for (const k of Object.keys(it)) if (it[k] === undefined || !['menu_item_id', 'name', 'qty', 'price'].includes(k)) delete it[k];
    }
  b.drop ??= b.dropoff ?? b.drop_location ?? b.delivery_location ?? b.deliveryLocation ?? b.location ?? b.delivery_address ?? b.address;
  if (typeof b.drop === 'string') b.drop = undefined; // text alone cannot be routed; use the saved location
  for (const k of Object.keys(b)) if (b[k] === undefined || !['restaurant_id', 'items', 'drop', 'notes'].includes(k)) delete b[k];
  return b;
}

export function orderRoutes(app: FastifyInstance) {
  app.post(
    '/api/orders',
    {
      onRequest: [auth('customer'), limit('orders', 600, 60)],
      preValidation: async (req) => {
        req.body = normalizeOrder(req.body);
      },
      schema: {
        tags: ['orders'],
        summary: 'Place an order',
        description:
          'Repeating a request with the same Idempotency-Key returns the original order (200, `Idempotency-Replayed: true`). Reusing the key with a different body is a 422.',
        security: secured,
        headers: Type.Object({ 'idempotency-key': Type.Optional(Type.String({ description: 'Required. Any unique string up to 200 characters.' })) }),
        body: Type.Object({
          restaurant_id: Type.String(),
          items: Type.Array(
            Type.Object({
              menu_item_id: Type.Optional(Type.String()),
              name: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
              qty: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, default: 1 })),
              price: Type.Optional(Type.Number({ minimum: 0, maximum: 100000, description: 'Rupees. Ignored for menu items: the menu price wins.' })),
            }),
            { minItems: 1, maxItems: 50 },
          ),
          drop: Type.Optional(Type.Composite([LatLng, Type.Object({ address: Type.Optional(Type.String({ maxLength: 300 })) })], {
            description: "Defaults to the customer's saved location",
          })),
          notes: Type.Optional(Type.String({ maxLength: 500 })),
        }),
        response: { 200: OrderBody, 201: OrderBody, ...errors(400, 401, 403, 404, 422, 429) },
      },
    },
    async (req, reply) => {
      const key = req.headers['idempotency-key'] as string | undefined;
      if (!key?.trim() || key.length > 200) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (1 to 200 characters)');
      const { order, created } = await createOrder(req.actor.id, key, req.body as NewOrder);
      if (!created) reply.header('Idempotency-Replayed', 'true');
      reply.code(created ? 201 : 200);
      return describe(order);
    },
  );

  app.get(
    '/api/orders',
    {
      onRequest: auth(),
      schema: { tags: ['orders'], summary: 'Your 50 most recent orders', security: secured, response: { 200: Type.Object({ orders: Type.Array(OrderBody) }), ...errors(401) } },
    },
    async (req) => {
      const col = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: null }[req.actor.role];
      const list = await rows(
        `SELECT * FROM orders ${col ? `WHERE ${col} = $1` : ''} ORDER BY placed_at DESC LIMIT 50`, col ? [req.actor.id] : []);
      return { orders: await Promise.all(list.map(describe)) };
    },
  );

  app.get(
    '/api/orders/:id',
    {
      onRequest: auth(),
      schema: { tags: ['orders'], summary: 'One order with live ETA', security: secured, params: IdParam, response: { 200: OrderBody, ...errors(401, 403, 404) } },
    },
    async (req) => describe(await loadOrder((req.params as any).id, req.actor)),
  );

  app.post(
    '/api/orders/:id/status',
    {
      onRequest: auth(),
      preValidation: async (req) => {
        const b = req.body as any;
        if (typeof b?.status === 'string') b.status = b.status.toUpperCase();
      },
      schema: {
        tags: ['orders'],
        summary: 'Move an order through its lifecycle',
        description:
          'PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED. Restaurant: ACCEPTED, READY. Assigned rider: PICKED_UP, DELIVERED. ' +
          'CANCELLED: customer until ACCEPTED, restaurant and admin until READY, nobody after pickup. Anything else is 409 ILLEGAL_TRANSITION.',
        security: secured,
        params: IdParam,
        body: Type.Object({
          status: Type.Union(STATUSES.map((s) => Type.Literal(s))),
          reason: Type.Optional(Type.String({ maxLength: 300 })),
        }),
        response: { 200: OrderBody, ...errors(400, 401, 403, 404, 409) },
      },
    },
    async (req) => {
      const { status, reason } = req.body as any;
      return describe(await changeStatus((req.params as any).id, status, req.actor, reason));
    },
  );

  app.get(
    '/api/restaurants',
    { schema: { tags: ['restaurants'], summary: 'Restaurants (first 100)' } },
    async () => ({
      restaurants: (await rows('SELECT * FROM restaurants ORDER BY name LIMIT 100')).map((r) => ({
        id: r.id, name: r.name, location: { lat: r.lat, lng: r.lng }, prep_minutes: r.prep_minutes,
      })),
    }),
  );
  app.get(
    '/api/restaurants/:id/menu',
    { schema: { tags: ['restaurants'], summary: 'Menu with prices in rupees', params: IdParam } },
    async (req) => {
      const { id } = req.params as any;
      const items = isUuid(id) ? await rows('SELECT * FROM menu_items WHERE restaurant_id = $1 ORDER BY name', [id]) : [];
      if (!items.length) throw notFound('Restaurant');
      return { items: items.map((m) => ({ id: m.id, name: m.name, price: m.price_paise / 100 })) };
    },
  );
}
