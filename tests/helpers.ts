import { createHmac, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import pg from 'pg';

const PG = process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@127.0.0.1:55432/tomato';
const REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:56379';
export const SECRET = 'whsec_aiopen_r2_test';

/** Boots the real server on a random port with a database and Redis index of its own. */
export async function boot(name: string, redisDb: number, env: Record<string, string> = {}) {
  const admin = new pg.Client({ connectionString: PG });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS test_${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE test_${name}`);
  await admin.end();
  const url = new URL(PG);
  url.pathname = `/test_${name}`;
  const redisUrl = `${REDIS}/${redisDb}`;
  const r = new Redis(redisUrl);
  await r.flushdb();
  r.disconnect();
  Object.assign(process.env, {
    DATABASE_URL: url.href, REDIS_URL: redisUrl, EVAL_HOOKS_ENABLED: 'true', LOG_LEVEL: 'error', PAYMENT_WEBHOOK_SECRET: SECRET,
    ADMIN_EMAIL: 'ops@tomato.test', ADMIN_PASSWORD: 'test-only-admin-pass', ANTHROPIC_API_KEY: '',
    GROQ_API_KEY: '', GROQ_API_KEY_2: '', OPENROUTER_API_KEY: '', NVIDIA_API_KEY: '', SUPPORT_MODELS: '', ...env,
  });
  const { startServer } = await import('../src/server.js');
  const server = await startServer(0);
  const base = `http://127.0.0.1:${(server.app!.server.address() as any).port}`;
  return { ...client(base), close: () => server.close() };
}

export type Actor = { id: string; token: string };
export type Res = { status: number; body: any; headers: Headers };

export function client(base: string) {
  const call = async (method: string, path: string, token?: string | null, body?: unknown, headers: Record<string, string> = {}): Promise<Res> => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: any = text;
    try { parsed = JSON.parse(text); } catch {}
    return { status: res.status, body: parsed, headers: res.headers };
  };
  const api = {
    base,
    call,
    actors: async (o: object): Promise<{ riders: (Actor & { capacity: number })[]; restaurants: Actor[]; customers: Actor[] }> =>
      (await call('POST', '/api/eval/actors', null, o)).body,
    place: (c: Actor, r: Actor, extra: object = {}, key = randomUUID()) =>
      call('POST', '/api/orders', c.token, { restaurant_id: r.id, items: [{ name: 'Masala Dosa', qty: 2 }], ...extra }, { 'Idempotency-Key': key }),
    pay: (order: any, o: { id?: string; amount?: number; secret?: string; t?: number; type?: string } = {}) => {
      const raw = JSON.stringify({ id: o.id ?? `evt_${randomUUID()}`, type: o.type ?? 'payment.succeeded', data: { order_id: order.id, amount: o.amount ?? order.total } });
      const t = o.t ?? Math.floor(Date.now() / 1000);
      const v1 = createHmac('sha256', o.secret ?? SECRET).update(`${t}.${raw}`).digest('hex');
      return call('POST', '/api/payments/webhook', null, raw, { 'X-Signature': `t=${t},v1=${v1}` });
    },
    status: (id: string, who: Actor, status: string) => call('POST', `/api/orders/${id}/status`, who.token, { status }),
    order: async (id: string, who: Actor) => (await call('GET', `/api/orders/${id}`, who.token)).body,
    ping: (r: Actor, lat: number, lng: number) => call('POST', `/api/riders/${r.id}/location`, r.token, { lat, lng }),
    offers: async (r: Actor): Promise<any[]> => (await call('GET', `/api/riders/${r.id}/offers`, r.token)).body.offers,
    accept: (r: Actor, offerId: string) => call('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, r.token, {}),
    reject: (r: Actor, offerId: string) => call('POST', `/api/riders/${r.id}/offers/${offerId}/reject`, r.token, {}),
    /** Placed, paid, accepted and cooked. */
    ready: async (c: Actor, r: Actor, extra: object = {}) => {
      const { body } = await api.place(c, r, extra);
      await api.pay(body);
      const res = await api.status(body.id, r, 'READY');
      if (res.status !== 200) throw new Error(`READY failed: ${JSON.stringify(res.body)}`);
      return res.body;
    },
  };
  return api;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until<T>(what: string, fn: () => Promise<T | undefined | null | false>, ms = 6_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}
/** meters north of a point, for placing riders at known distances */
export const north = (p: { lat: number; lng: number }, m: number) => [p.lat + m / 111_195, p.lng] as const;

/** Reads a server-sent event stream into an array. */
export async function openStream(url: string, headers: Record<string, string> = {}) {
  const abort = new AbortController();
  const res = await fetch(url, { headers, signal: abort.signal });
  const events: { event: string; data: any }[] = [];
  const state = { ended: false };
  void (async () => {
    let buf = '';
    try {
      for await (const chunk of res.body!.pipeThrough(new TextDecoderStream() as any) as any) {
        buf += chunk;
        const parts = buf.split('\n\n');
        buf = parts.pop()!;
        for (const p of parts) {
          const event = p.match(/^event: (.*)$/m)?.[1];
          const data = p.match(/^data: (.*)$/m)?.[1];
          if (event && data) events.push({ event, data: JSON.parse(data) });
        }
      }
    } catch {}
    state.ended = true;
  })();
  return { res, events, state, close: () => abort.abort() };
}
