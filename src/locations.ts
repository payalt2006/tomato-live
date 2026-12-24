import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { selfRider } from './auth.js';
import { config } from './config.js';
import { one, rows } from './db.js';
import { isUuid, notFound } from './errors.js';
import type { Leg, Point } from './geo.js';
import { planRoute } from './geo.js';
import { enqueueDispatch } from './queue.js';
import { limit } from './ratelimit.js';
import { redis } from './redis.js';
import { IdParam, Lat, Lng, errors, secured } from './schemas.js';

const GEO = 'tl:riders:geo'; // online riders only
const SEEN = 'tl:riders:seen'; // zset: rider -> last ping time
const POS = 'tl:riders:pos'; // hash: rider -> {lat,lng,at}, kept after going offline
const SEEDED = 'tl:riders:seeded'; // eval riders placed on the map that have not pinged yet
const legsKey = (riderId: string) => `tl:rider:${riderId}:legs`;
export const orderChannel = (orderId: string) => `tl:order:${orderId}`;

export type RiderPos = Point & { at: number };

/** Positions that changed since the last flush. Postgres gets one bulk write per interval, not one per ping. */
const dirty = new Map<string, RiderPos>();

/** One Redis round trip per ping and no database write. Fans out only if the rider is carrying orders. */
export async function recordPing(riderId: string, p: Point) {
  const at = Date.now();
  const pos: RiderPos = { lat: p.lat, lng: p.lng, at };
  const res = (await redis
    .pipeline()
    .geoadd(GEO, p.lng, p.lat, riderId)
    .zadd(SEEN, at, riderId)
    .hset(POS, riderId, JSON.stringify(pos))
    .srem(SEEDED, riderId)
    .hgetall(legsKey(riderId))
    .exec())!;
  for (const [err] of res) if (err) throw err;
  dirty.set(riderId, pos);

  const cameOnline = res[1][1] === 1;
  const legs = res[4][1] as Record<string, string>;
  const orderIds = Object.keys(legs);
  if (orderIds.length) {
    const msg = JSON.stringify({ kind: 'location', riderId, pos, legs: Object.values(legs).map((l) => JSON.parse(l)) });
    const pub = redis.pipeline();
    for (const id of orderIds) pub.publish(orderChannel(id), msg);
    await pub.exec();
  }
  if (cameOnline) await nudgeWaiting(p);
  return { at, tracking: orderIds };
}

/** Eval riders start visible near the requested point, but anyone who really pings is preferred over them. */
export async function seedPositions(riders: { id: string; at: Point }[]) {
  if (!riders.length) return;
  const now = Date.now();
  const p = redis.pipeline();
  for (const r of riders) {
    p.geoadd(GEO, r.at.lng, r.at.lat, r.id).zadd(SEEN, now, r.id).sadd(SEEDED, r.id);
    p.hset(POS, r.id, JSON.stringify({ ...r.at, at: now }));
  }
  await p.exec();
}

export type Nearby = { id: string; distance: number; seeded: boolean };
/** Nearest online riders, closest first. Freshness is checked here, so a silent rider is never offered work. */
export async function nearbyRiders(at: Point, radiusM: number, count: number): Promise<Nearby[]> {
  const found = (await redis.geosearch(
    GEO, 'FROMLONLAT', at.lng, at.lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', count, 'WITHDIST',
  )) as unknown as [string, string][];
  if (!found.length) return [];
  const ids = found.map(([id]) => id);
  const [seen, seeded] = await Promise.all([redis.zmscore(SEEN, ...ids), redis.smismember(SEEDED, ...ids)]);
  const cutoff = Date.now() - config.riderOfflineMs;
  return found
    .map(([id, d], i) => ({ id, distance: Number(d), seeded: seeded[i] === 1, seen: Number(seen[i] ?? 0) }))
    .filter((r) => r.seen > cutoff)
    .sort((a, b) => Number(a.seeded) - Number(b.seeded) || a.distance - b.distance);
}

export async function riderPosition(riderId: string): Promise<(RiderPos & { online: boolean }) | null> {
  const [raw, seen] = await Promise.all([redis.hget(POS, riderId), redis.zscore(SEEN, riderId)]);
  if (!raw) return null;
  return { ...(JSON.parse(raw) as RiderPos), online: Number(seen ?? 0) > Date.now() - config.riderOfflineMs };
}

export async function riderLegs(riderId: string): Promise<Leg[]> {
  return Object.values(await redis.hgetall(legsKey(riderId))).map((l) => JSON.parse(l));
}

/** Mirrors a rider's live orders into Redis so that a ping needs no database read. */
export async function syncLeg(o: any) {
  if (!o.rider_id) return;
  if (o.status === 'READY' || o.status === 'PICKED_UP') {
    const leg: Leg = {
      orderId: o.id,
      pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
      drop: { lat: o.drop_lat, lng: o.drop_lng },
      picked: o.status === 'PICKED_UP',
    };
    await redis.hset(legsKey(o.rider_id), o.id, JSON.stringify(leg));
  } else await redis.hdel(legsKey(o.rider_id), o.id);
}
export async function rebuildLegs() {
  for (const o of await rows(`SELECT * FROM orders WHERE rider_id IS NOT NULL AND status IN ('READY','PICKED_UP')`)) await syncLeg(o);
}

/** Capacity appeared near this point: wake the longest-waiting orders around it now instead of at their next retry. */
export async function nudgeWaiting(at: Point, max = 2) {
  const waiting = await rows(
    `SELECT id FROM orders WHERE status = 'READY' AND rider_id IS NULL AND dispatch_state = 'SEARCHING'
       AND pickup_lat BETWEEN $1::float8 - 0.06 AND $1::float8 + 0.06 AND pickup_lng BETWEEN $2::float8 - 0.06 AND $2::float8 + 0.06
     ORDER BY ready_at LIMIT $3`,
    [at.lat, at.lng, max],
  );
  await Promise.all(waiting.map((o) => enqueueDispatch(o.id)));
}

/** Drops riders silent for too long from the live index. */
export async function sweepOffline(): Promise<string[]> {
  const cutoff = Date.now() - config.riderOfflineMs;
  const gone = await redis.zrangebyscore(SEEN, '-inf', cutoff, 'LIMIT', 0, 500);
  if (gone.length) {
    // Remove by score, not by name, so a ping that lands in between keeps the rider online.
    const res = await redis.eval(
      `local out = {}
       for _, id in ipairs(ARGV) do
         if id ~= ARGV[1] then
           local s = redis.call('ZSCORE', KEYS[1], id)
           if s and tonumber(s) <= tonumber(ARGV[1]) then
             redis.call('ZREM', KEYS[1], id); redis.call('ZREM', KEYS[2], id); redis.call('SREM', KEYS[3], id)
             out[#out + 1] = id
           end
         end
       end
       return out`,
      3, SEEN, GEO, SEEDED, cutoff, ...gone,
    );
    return res as string[];
  }
  return [];
}

export async function flushPositions() {
  if (!dirty.size) return;
  const batch = [...dirty];
  dirty.clear();
  await rows(
    `UPDATE riders r SET last_lat = v.lat, last_lng = v.lng, last_seen = to_timestamp(v.at / 1000.0)
     FROM unnest($1::uuid[], $2::float8[], $3::float8[], $4::float8[]) AS v(id, lat, lng, at) WHERE r.id = v.id`,
    [batch.map(([id]) => id), batch.map(([, p]) => p.lat), batch.map(([, p]) => p.lng), batch.map(([, p]) => p.at)],
  );
}

export function locationRoutes(app: FastifyInstance) {
  app.post(
    '/api/riders/:id/location',
    {
      onRequest: [selfRider, limit('ping', 300, 60)],
      schema: {
        tags: ['riders'],
        summary: 'Rider location ping (send every 5 seconds)',
        description: 'Written to Redis only. A rider silent for 60 seconds is offline and gets no offers.',
        security: secured,
        params: IdParam,
        body: Type.Object({ lat: Lat, lng: Lng }),
        response: {
          200: Type.Object({ ok: Type.Boolean(), online: Type.Boolean(), at: Type.String(), active_orders: Type.Array(Type.String()) }),
          ...errors(400, 401, 403, 429),
        },
      },
    },
    async (req) => {
      const r = await recordPing((req.params as any).id, req.body as Point);
      return { ok: true, online: true, at: new Date(r.at).toISOString(), active_orders: r.tracking };
    },
  );

  app.get(
    '/api/riders/:id',
    {
      onRequest: selfRider,
      schema: { tags: ['riders'], summary: 'Rider profile, presence, load and last position', security: secured, params: IdParam },
    },
    async (req) => {
      const { id } = req.params as any;
      const r = isUuid(id) && (await one('SELECT r.*, u.name FROM riders r JOIN users u USING (id) WHERE r.id = $1', [id]));
      if (!r) throw notFound('Rider');
      const pos = await riderPosition(id);
      return {
        id, name: r.name, capacity: r.capacity, load: r.load,
        online: pos?.online ?? false, status: pos?.online ? 'ONLINE' : 'OFFLINE',
        location: pos && { lat: pos.lat, lng: pos.lng },
        last_seen_at: pos ? new Date(pos.at).toISOString() : (r.last_seen?.toISOString() ?? null),
      };
    },
  );

  app.get(
    '/api/riders/:id/route',
    {
      onRequest: selfRider,
      schema: {
        tags: ['riders'],
        summary: 'Best stop order for everything the rider is carrying (batched orders share one route)',
        security: secured,
        params: IdParam,
      },
    },
    async (req) => {
      const { id } = req.params as any;
      const [pos, legs] = await Promise.all([riderPosition(id), riderLegs(id)]);
      const stops = pos ? planRoute(pos, legs) : [];
      return {
        rider_id: id,
        stops: stops.map((s) => ({ order_id: s.orderId, type: s.kind, location: s.at, arrive_in_seconds: s.arriveInSec })),
      };
    },
  );
}
