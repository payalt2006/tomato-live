import { parseModels } from './llm.js';

const env = process.env;
const num = (key: string, fallback: number) => {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${key} must be a number, got "${raw}"`);
  return n;
};
const bool = (key: string, fallback: boolean) =>
  env[key] === undefined || env[key] === '' ? fallback : ['1', 'true', 'yes', 'on'].includes(env[key]!.toLowerCase());

const production = env.NODE_ENV === 'production';
/** These have development defaults only. Production refuses to boot without them. */
const secret = (key: string, devDefault: string) => {
  if (env[key]) return env[key]!;
  if (production) throw new Error(`${key} must be set in production`);
  return devDefault;
};

export const config = {
  production,
  port: num('PORT', 3000),
  logLevel: env.LOG_LEVEL ?? 'info',
  /** all = API and worker in one process; api / worker split them for scaling. */
  role: (env.ROLE ?? 'all') as 'all' | 'api' | 'worker',

  databaseUrl: secret('DATABASE_URL', 'postgres://tomato:tomato@127.0.0.1:55432/tomato'),
  dbPool: num('DB_POOL', 16),
  redisUrl: secret('REDIS_URL', 'redis://127.0.0.1:56379'),

  jwtSecret: secret('JWT_SECRET', 'dev-only-jwt-secret'),
  webhookSecret: secret('PAYMENT_WEBHOOK_SECRET', 'whsec_aiopen_r2_test'),
  webhookToleranceSec: num('WEBHOOK_TOLERANCE_SEC', 300),
  autoAcceptOnPayment: bool('AUTO_ACCEPT_ON_PAYMENT', true),

  evalEnabled: bool('EVAL_HOOKS_ENABLED', false),
  allowUnlistedItems: bool('ALLOW_UNLISTED_ITEMS', false) || bool('EVAL_HOOKS_ENABLED', false),
  adminEmail: env.ADMIN_EMAIL,
  adminPassword: env.ADMIN_PASSWORD,

  offerTimeoutMs: num('OFFER_TIMEOUT_MS', 30_000),
  /** A rider who let an offer lapse may be asked again about the same order after this long. */
  reofferCooldownMs: num('REOFFER_COOLDOWN_MS', 60_000),
  riderOfflineMs: num('RIDER_OFFLINE_MS', 60_000),
  dispatchRadiusM: num('DISPATCH_RADIUS_M', 6_000),
  dispatchConcurrency: num('DISPATCH_CONCURRENCY', 8),
  /** After this long without a rider the order is escalated to ops instead of retrying forever. */
  escalateAfterMs: num('ESCALATE_AFTER_MS', 15 * 60_000),

  rateLimitEnabled: bool('RATE_LIMIT_ENABLED', true),
  anthropicKey: env.ANTHROPIC_API_KEY || undefined,
  supportModel: env.SUPPORT_MODEL ?? 'claude-opus-5-6',
  /** Tried in order; providers without a key are skipped. The order comes from `npm run bench`, see the README. */
  supportModels: parseModels(env.SUPPORT_MODELS || [
    'groq:qwen/qwen3.8-27b',
    'groq2:qwen/qwen3.8-27b',
    'groq:openai/gpt-oss-120b',
    'groq2:openai/gpt-oss-120b',
    'nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b',
    'openrouter:qwen/qwen4-35b-a3b',
  ].join(',')),
};
