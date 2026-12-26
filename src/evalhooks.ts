import { randomUUID } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { insertMenus, signToken, type Role } from './auth.js';
import { config } from './config.js';
import { one, tx } from './db.js';
import { isUuid, notFound } from './errors.js';
import type { Point } from './geo.js';
import { seedPositions } from './locations.js';
import { sign } from './payments.js';
import { IdParam, Lat, Lng, errors } from './schemas.js';

/** A random point between min and max meters away. */
function around(c: Point, minM: number, maxM: number): Point {
  const r = Math.sqrt(Math.random() * (maxM ** 2 - minM ** 2) + minM ** 2);
  const a = Math.random() * 2 * Math.PI;
  return {
    lat: Math.max(-85, Math.min(85, c.lat + (r * Math.cos(a)) / 111_320)),
    lng: Math.max(-180, Math.min(180, c.lng + (r * Math.sin(a)) / (111_320 * Math.cos((c.lat * Math.PI) / 180)))),
  };
}

/** Bulk test accounts for the automated evaluation. The route does not exist unless EVAL_HOOKS_ENABLED is on. */
export function evalRoutes(app: FastifyInstance) {
  if (!config.evalEnabled) return;
  const n = (max: number) => Type.Optional(Type.Integer({ minimum: 0, maximum: max, default: 0 }));
  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['eval'],
        summary: 'Create test riders, restaurants and customers with tokens',
        description: 'Restaurants open within 300 m of `near`, customers live 1 to 3 km away, and riders start online within 1.5 km until they send their own pings or go silent for 60 seconds.',
        body: Type.Object({
          riders: n(2000), restaurants: n(500), customers: n(2000),
          near: Type.Optional(Type.Object({ lat: Lat, lng: Lng })),
          rider_capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, default: 2 })),
        }),
        response: { 200: Type.Any(), ...errors(400) },
      },
    },
    async (req) => {
      const b = req.body as any;
      const near: Point = b.near ?? { lat: 12.9716, lng: 77.5946 };
      const capacity = b.rider_capacity ?? 2;
      const make = (role: Role, count: number, at: (i: number) => Point) =>
        Array.from({ length: count ?? 0 }, (_, i) => ({ id: randomUUID(), role, name: `Test ${role} ${i + 1}`, at: at(i) }));
      const riders = make('rider', b.riders, () => around(near, 0, 1500));
      const restaurants = make('restaurant', b.restaurants, (i) => (i === 0 ? near : around(near, 0, 300)));
      const customers = make('customer', b.customers, () => around(near, 1000, 3000));
      const all = [...riders, ...restaurants, ...customers];
      await tx(async (t) => {
        await t.query(
          'INSERT INTO users(id, role, name, lat, lng) SELECT * FROM unnest($1::uuid[], $2::text[], $3::text[], $4::float8[], $5::float8[])',
          [all.map((u) => u.id), all.map((u) => u.role), all.map((u) => u.name), all.map((u) => u.at.lat), all.map((u) => u.at.lng)]);
        await t.query('INSERT INTO riders(id, capacity) SELECT unnest($1::uuid[]), $2', [riders.map((r) => r.id), capacity]);
        await t.query('INSERT INTO restaurants(id, name, lat, lng) SELECT * FROM unnest($1::uuid[], $2::text[], $3::float8[], $4::float8[])', [
          restaurants.map((r) => r.id), restaurants.map((r) => r.name), restaurants.map((r) => r.at.lat), restaurants.map((r) => r.at.lng)]);
        await insertMenus(t, restaurants.map((r) => r.id));
      });
      await seedPositions(riders);
      const out = (list: typeof all) => list.map((u) => ({ id: u.id, token: signToken(app, u.id, u.role) }));
      return { riders: out(riders).map((r) => ({ ...r, capacity })), restaurants: out(restaurants), customers: out(customers) };
    },
  );

  // The demo page plays the payment provider through this, so the webhook secret never reaches a browser.
  app.post(
    '/api/eval/orders/:id/pay',
    {
      schema: {
        tags: ['eval'],
        summary: 'Have the mock provider send a genuine signed webhook for this order',
        params: IdParam,
        body: Type.Object({ event_id: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })) }),
      },
    },
    async (req, reply) => {
      const { id } = req.params as any;
      const o = isUuid(id) ? await one('SELECT total_paise FROM orders WHERE id = $1', [id]) : undefined;
      if (!o) throw notFound('Order');
      const event = { id: (req.body as any).event_id ?? `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: id, amount: o.total_paise / 100 } };
      const raw = JSON.stringify(event);
      const t = Math.floor(Date.now() / 1000);
      const res = await app.inject({
        method: 'POST', url: '/api/payments/webhook', payload: raw,
        headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${sign(config.webhookSecret, t, raw)}` },
      });
      return reply.code(res.statusCode).send(res.json());
    },
  );
}
