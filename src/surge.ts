import { config } from './config.js';
import { one } from './db.js';
import type { Point } from './geo.js';
import { nearbyRiders } from './locations.js';

export type Surge = { multiplier: number; waiting: number; freeSlots: number; radiusM: number };
const cache = new Map<string, { at: number; value: Promise<Surge> }>();
const CACHE_MS = 2_000;

/** Pure rule, kept apart for testing: 1x while riders can cover demand, rising to 2x at 5 waiting orders per free slot. */
export function surgeFor(waiting: number, freeSlots: number): Surge {
  const ratio = waiting / Math.max(1, freeSlots);
  const multiplier = Math.round(Math.min(2, Math.max(1, 1 + (ratio - 1) * 0.25)) * 100) / 100;
  // Under surge we look further out for riders, and offers there pay more.
  return { multiplier, waiting, freeSlots, radiusM: Math.round(config.dispatchRadiusM * (1 + (multiplier - 1) * 0.6)) };
}

/** Demand against free rider slots around a point. Cached per ~1 km cell, so a rush costs one query per cell every 2 s. */
export function surgeAt(p: Point): Promise<Surge> {
  const key = `${p.lat.toFixed(2)},${p.lng.toFixed(2)}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  if (cache.size > 5_000) cache.clear();
  const value = measure(p).catch((err) => {
    cache.delete(key);
    throw err;
  });
  cache.set(key, { at: Date.now(), value });
  return value;
}

async function measure(p: Point): Promise<Surge> {
  const near = await nearbyRiders(p, config.dispatchRadiusM, 500);
  const r = await one(
    `SELECT (SELECT count(*)::int FROM orders WHERE status = 'READY' AND rider_id IS NULL AND dispatch_state = 'SEARCHING'
               AND pickup_lat BETWEEN $1::float8 - 0.05 AND $1::float8 + 0.05
               AND pickup_lng BETWEEN $2::float8 - 0.05 AND $2::float8 + 0.05) AS waiting,
            (SELECT COALESCE(sum(capacity - load), 0)::int FROM riders WHERE id = ANY($3::uuid[])) AS free`,
    [p.lat, p.lng, near.map((n) => n.id)],
  );
  return surgeFor(r.waiting, r.free);
}
