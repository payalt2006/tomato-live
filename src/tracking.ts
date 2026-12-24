import type { ServerResponse } from 'node:http';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { auth } from './auth.js';
import { one } from './db.js';
import type { Leg } from './geo.js';
import { orderChannel, riderLegs, riderPosition, type RiderPos } from './locations.js';
import { loadOrder, orderEta, STATUSES } from './orders.js';
import { subscriber } from './redis.js';
import { IdParam, errors, secured } from './schemas.js';

/** One topic per watched order in this process, however many people are watching it. */
type Topic = { order: any; pos: RiderPos | null; legs: Leg[]; clients: Set<ServerResponse>; ready: Promise<void> };
const topics = new Map<string, Topic>();
const finished = (status: string) => status === 'DELIVERED' || status === 'CANCELLED';

function payload(type: string, t: Topic) {
  const eta = orderEta(t.order, t.pos, t.legs);
  const location = t.pos && t.order.rider_id ? { lat: t.pos.lat, lng: t.pos.lng } : null;
  return {
    type,
    order_id: t.order.id,
    status: t.order.status,
    rider_id: t.order.rider_id,
    rider: location && { id: t.order.rider_id, ...location, at: new Date(t.pos!.at).toISOString() },
    location,
    eta_seconds: eta,
    eta_minutes: eta === null ? null : Math.ceil(eta / 60),
    eta_at: eta === null ? null : new Date(Date.now() + eta * 1000).toISOString(),
    at: new Date().toISOString(),
  };
}
const frame = (type: string, t: Topic) => `event: ${type}\ndata: ${JSON.stringify(payload(type, t))}\n\n`;

function broadcast(id: string, type: string) {
  const t = topics.get(id);
  if (!t?.clients.size) return;
  const text = frame(type, t);
  for (const c of t.clients) {
    if (!c.headersSent) continue; // still joining: it is about to get a snapshot of this same state
    // A client too slow to read simply misses updates; the next one carries the full state anyway.
    if (c.writableLength < 64 * 1024) c.write(text);
    if (finished(t.order.status)) c.end();
  }
}

async function loadRider(t: Topic) {
  const id = t.order.rider_id;
  if (!id || finished(t.order.status)) return;
  const [pos, legs] = await Promise.all([riderPosition(id), riderLegs(id)]);
  if (pos && pos.at >= (t.pos?.at ?? 0)) t.pos = pos;
  t.legs = legs;
}

async function onMessage(channel: string, raw: string) {
  const id = channel.slice(orderChannel('').length);
  const t = topics.get(id);
  if (!t) return;
  await t.ready.catch(() => {});
  if (!t.order) return;
  const msg = JSON.parse(raw);
  if (msg.kind === 'status') {
    // Messages from different processes can arrive out of order. Never step backwards.
    const step = (o: any) => STATUSES.indexOf(o.status) * 2 + (o.rider_id ? 1 : 0);
    if (step(msg.order) < step(t.order)) return;
    t.order = msg.order;
    await loadRider(t);
    broadcast(id, 'status');
  } else if (msg.riderId === t.order.rider_id && msg.pos.at >= (t.pos?.at ?? 0)) {
    t.pos = msg.pos;
    t.legs = msg.legs;
    broadcast(id, 'location');
  }
}

export function startTracking() {
  const handler = (ch: string, raw: string) => void onMessage(ch, raw).catch((err) => console.error('tracking error:', err.message));
  subscriber.on('message', handler);
  // ETAs move even when the rider does not, and regular traffic keeps proxies from closing the stream.
  const timer = setInterval(() => {
    for (const [id, t] of topics) if (t.order) broadcast(id, 'eta');
  }, 10_000);
  return () => {
    clearInterval(timer);
    subscriber.off('message', handler);
    for (const t of topics.values()) for (const c of t.clients) c.end();
    topics.clear();
  };
}

async function join(id: string, res: ServerResponse) {
  let t = topics.get(id);
  if (!t) {
    const topic: Topic = { order: null, pos: null, legs: [], clients: new Set(), ready: Promise.resolve() };
    // Subscribe first, read second: a change in between is then seen at least once, never missed.
    topic.ready = (async () => {
      await subscriber.subscribe(orderChannel(id));
      topic.order = await one('SELECT * FROM orders WHERE id = $1', [id]);
      await loadRider(topic);
    })();
    topics.set(id, topic);
    t = topic;
  }
  t.clients.add(res);
  try {
    await t.ready;
  } catch (err) {
    await leave(id, res);
    throw err;
  }
  return t;
}
async function leave(id: string, res: ServerResponse) {
  const t = topics.get(id);
  if (!t) return;
  t.clients.delete(res);
  if (t.clients.size) return;
  topics.delete(id);
  await subscriber.unsubscribe(orderChannel(id)).catch(() => {});
  // Someone may have joined while we were unsubscribing.
  if (topics.has(id)) await subscriber.subscribe(orderChannel(id)).catch(() => {});
}

export function trackingRoutes(app: FastifyInstance) {
  app.get(
    '/api/orders/:id/track',
    {
      onRequest: async (req) => {
        // Browsers' EventSource cannot send headers, so this one route also takes ?token=
        const { token } = req.query as { token?: string };
        if (token && !req.headers.authorization) req.headers.authorization = `Bearer ${token}`;
        await auth()(req);
      },
      schema: {
        tags: ['tracking'],
        summary: 'Live status, rider position and ETA (Server-Sent Events)',
        description:
          'Events: `snapshot` on connect, `status` on every change, `location` on every rider ping, `eta` every 10 seconds. Every event carries the full state: ' +
          '`{type, order_id, status, rider_id, rider: {id, lat, lng, at}, location: {lat, lng}, eta_seconds, eta_minutes, eta_at, at}`. ' +
          'The stream ends once the order is DELIVERED or CANCELLED.',
        security: secured,
        params: IdParam,
        querystring: Type.Object({ token: Type.Optional(Type.String({ description: 'JWT, for EventSource clients' })) }),
        response: { 200: Type.String({ description: 'text/event-stream' }), ...errors(401, 403, 404) },
      },
    },
    async (req, reply) => {
      const { id: param } = req.params as any;
      const id = (await loadOrder(param, req.actor)).id;
      const res = reply.raw;
      let closed = false;
      res.on('close', () => {
        closed = true;
        void leave(id, res);
      });
      const t = await join(id, res);
      if (closed) return leave(id, res);
      reply.hijack();
      res.writeHead(200, {
        ...(reply.getHeaders() as Record<string, string>),
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`retry: 3000\n\n${frame('snapshot', t)}`);
      if (finished(t.order.status)) res.end();
    },
  );
}
