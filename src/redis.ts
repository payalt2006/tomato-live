import { Redis } from 'ioredis';
import { config } from './config.js';

const make = (blocking = false) => {
  const r = new Redis(config.redisUrl, { maxRetriesPerRequest: blocking ? null : 3 });
  r.on('error', (err: Error) => console.error('redis error:', err.message));
  return r;
};
export const redis = make();
/** Pub/sub needs its own connection. */
export const subscriber = make(true);
/** BullMQ needs maxRetriesPerRequest = null. */
export const queueConnection = make(true);
export const workerConnection = make(true);

export async function closeRedis() {
  for (const r of [redis, subscriber, queueConnection, workerConnection]) r.disconnect();
}
