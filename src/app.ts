import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { LogController, type FastifyError } from 'fastify';
import { authRoutes } from './auth.js';
import { config } from './config.js';
import { pool } from './db.js';
import { opsRoutes } from './delays.js';
import { offerRoutes } from './dispatch.js';
import { AppError } from './errors.js';
import { evalRoutes } from './evalhooks.js';
import { locationRoutes } from './locations.js';
import { orderRoutes } from './orders.js';
import { paymentRoutes } from './payments.js';
import { redis } from './redis.js';
import { supportRoutes } from './support.js';
import { trackingRoutes } from './tracking.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export async function buildApp() {
  const app = Fastify({
    logger: { level: config.logLevel },
    // Request lines would put ?token= in the logs, and cost CPU on every ping.
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: config.production,
    genReqId: () => randomUUID(),
    bodyLimit: 256 * 1024,
    forceCloseConnections: true,
    ajv: { customOptions: { coerceTypes: false, allErrors: true, keywords: ['example'] } },
  });

  // One JSON parser for all routes: keeps the raw bytes for webhook signatures and tolerates empty bodies.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    req.rawBody = body as Buffer;
    if (!body.length) return done(null, undefined);
    try {
      done(null, JSON.parse(body.toString('utf8')));
    } catch {
      done(new AppError(400, 'INVALID_JSON', 'Request body is not valid JSON'));
    }
  });

  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    let [status, code, message, details] = [500, 'INTERNAL', 'Something went wrong on our side', undefined as unknown];
    if (err instanceof AppError) [status, code, message, details] = [err.status, err.code, err.message, err.details];
    else if (err.validation)
      [status, code, message, details] = [400, 'VALIDATION_ERROR', err.message, err.validation.map((v) => ({ field: v.instancePath || '/', problem: v.message }))];
    else if (err.statusCode && err.statusCode < 500) [status, code, message] = [err.statusCode, err.code ?? 'BAD_REQUEST', err.message];
    else req.log.error(err);
    reply.code(status).send({ error: { code, message, ...(details === undefined ? {} : { details }), request_id: req.id } });
  });
  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: { code: 'ROUTE_NOT_FOUND', message: `No route for ${req.method} ${req.url.split('?')[0]}`, request_id: req.id } }));

  await app.register(cors, { origin: true, exposedHeaders: ['Idempotency-Replayed', 'Retry-After', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset'] });
  await app.register(jwt, { secret: config.jwtSecret, sign: { algorithm: 'HS256' }, verify: { algorithms: ['HS256'], cache: 5000 } });
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Tomato Live',
        version: '1.0.0',
        description:
          'Order dispatch and live tracking. Sign in at /api/auth/login, press Authorize and paste the token. ' +
          'Every error has the shape `{"error": {"code", "message", "details?", "request_id"}}`.',
      },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      tags: ['auth', 'orders', 'riders', 'tracking', 'payments', 'support', 'restaurants', 'ops', 'eval', 'system'].map((name) => ({ name })),
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs', uiConfig: { persistAuthorization: true, docExpansion: 'list' } });

  // The demo page. public/ sits beside both src/ and dist/.
  await app.register(fastifyStatic, { root: fileURLToPath(new URL('../public', import.meta.url)), decorateReply: false });

  // Routes go in a child context so that swagger sees them all.
  await app.register(async (r) => {
    authRoutes(r as any);
    orderRoutes(r as any);
    locationRoutes(r as any);
    offerRoutes(r as any);
    trackingRoutes(r as any);
    paymentRoutes(r as any);
    supportRoutes(r as any);
    opsRoutes(r as any);
    evalRoutes(r as any);
    r.get('/health', { schema: { tags: ['system'], summary: 'Checks Postgres and Redis' } }, async (_req, reply) => {
      const [db, cache] = await Promise.allSettled([pool.query('SELECT 1'), redis.ping()]);
      const ok = db.status === 'fulfilled' && cache.status === 'fulfilled';
      reply.code(ok ? 200 : 503);
      return { ok, postgres: db.status === 'fulfilled', redis: cache.status === 'fulfilled' };
    });
  });
  return app;
}
