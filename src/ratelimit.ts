import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { AppError } from './errors.js';
import { redis } from './redis.js';

const LUA = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return {n, redis.call('TTL', KEYS[1])}`;

/** Fixed window limit shared by all instances through Redis. Keyed by user when signed in, else by IP. */
export const limit = (name: string, max: number, windowSec: number) => async (req: FastifyRequest, reply: FastifyReply) => {
  if (!config.rateLimitEnabled) return;
  const who = req.actor?.id ?? req.ip;
  const [n, ttl] = (await redis.eval(LUA, 1, `tl:rate:${name}:${who}`, windowSec)) as [number, number];
  reply.header('X-RateLimit-Limit', max).header('X-RateLimit-Remaining', Math.max(0, max - n)).header('X-RateLimit-Reset', ttl);
  if (n > max) {
    reply.header('Retry-After', ttl);
    throw new AppError(429, 'RATE_LIMITED', `Too many requests, retry in ${ttl} seconds`);
  }
};
