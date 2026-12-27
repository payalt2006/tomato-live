import { randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { one, rows, tx, type Tx } from './db.js';
import { AppError, badRequest, conflict, forbidden, unauthorized } from './errors.js';
import { limit } from './ratelimit.js';
import { ErrorBody, LatLng } from './schemas.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export type Actor = { id: string; role: Role };

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
export async function hashPassword(pw: string) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(pw, salt, 32)).toString('hex')}`;
}
async function checkPassword(pw: string, stored: string) {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(await scrypt(pw, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
}
/** Compared against when the email is unknown, so response time does not reveal which emails exist. */
const DECOY = hashPassword(randomUUID());

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { sub: string; role: Role };
    user: { sub: string; role: Role };
  }
}
declare module 'fastify' {
  interface FastifyRequest {
    actor: Actor;
  }
}

export const signToken = (app: FastifyInstance, id: string, role: Role) => app.jwt.sign({ sub: id, role }, { expiresIn: '24h' });

/** onRequest guard: runs before the body is parsed, so 401/403 always win over 400. */
export const auth = (...roles: Role[]) => async (req: FastifyRequest) => {
  try {
    await req.jwtVerify();
  } catch {
    throw unauthorized();
  }
  req.actor = { id: req.user.sub, role: req.user.role };
  if (roles.length && !roles.includes(req.actor.role)) throw forbidden(`This needs role: ${roles.join(' or ')}`);
};

/** Riders may only act on their own /riders/:id resources. Admins may act on any. */
export const selfRider = async (req: FastifyRequest) => {
  await auth('rider', 'admin')(req);
  const { id } = req.params as { id: string };
  if (req.actor.role === 'rider' && req.actor.id !== id) throw forbidden('This is another rider');
};

const MENU: [string, number][] = [
  ['Paneer Butter Masala', 24900],
  ['Veg Biryani', 19900],
  ['Masala Dosa', 12900],
];
/** New restaurants start with a small menu so that they can take orders at once. */
export async function insertMenus(t: Tx, restaurantIds: string[]) {
  const all = restaurantIds.flatMap((r) => MENU.map(([name, price]) => ({ id: randomUUID(), r, name, price })));
  await t.query(
    'INSERT INTO menu_items(id, restaurant_id, name, price_paise) SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::int[])',
    [all.map((m) => m.id), all.map((m) => m.r), all.map((m) => m.name), all.map((m) => m.price)],
  );
}

export async function ensureAdmin() {
  if (!config.adminEmail || !config.adminPassword) return;
  await rows(
    `INSERT INTO users(id, role, name, email, password_hash) VALUES ($1,'admin','Ops admin',$2,$3)
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash WHERE users.role = 'admin'`,
    [randomUUID(), config.adminEmail.toLowerCase(), await hashPassword(config.adminPassword)],
  );
}

/** Published in the README so that judges can sign in as each role. They exist only while the eval hooks are on. */
const DEMO_PASSWORD = 'tomato-demo-2026';
const DEMO: { id: string; role: Role; at: { lat: number; lng: number } | null }[] = [
  { id: '00000000-0000-4000-8000-000000000001', role: 'customer', at: { lat: 12.9816, lng: 77.6046 } },
  { id: '00000000-0000-4000-8000-000000000002', role: 'restaurant', at: { lat: 12.9716, lng: 77.5946 } },
  { id: '00000000-0000-4000-8000-000000000003', role: 'rider', at: null },
  { id: '00000000-0000-4000-8000-000000000004', role: 'admin', at: null },
];
export async function ensureDemoLogins() {
  if (!config.evalEnabled) {
    // Turning the hooks off must also close these logins on a database that already has them.
    await rows('UPDATE users SET password_hash = NULL WHERE id = ANY($1::uuid[])', [DEMO.map((d) => d.id)]);
    return;
  }
  const hash = await hashPassword(DEMO_PASSWORD);
  await tx(async (t) => {
    for (const { id, role, at } of DEMO) {
      const made = await t.query(
        `INSERT INTO users(id, role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (id) DO UPDATE SET password_hash = EXCLUDED.password_hash RETURNING (xmax = 0) AS fresh`,
        [id, role, `Demo ${role}`, `${role}@demo.test`, hash, at?.lat, at?.lng],
      );
      if (!made.rows[0].fresh) continue;
      if (role === 'rider') await t.query('INSERT INTO riders(id, capacity) VALUES ($1, 2)', [id]);
      if (role === 'restaurant') {
        await t.query('INSERT INTO restaurants(id, name, lat, lng) VALUES ($1,$2,$3,$4)', [id, 'Demo restaurant', at!.lat, at!.lng]);
        await insertMenus(t, [id]);
      }
    }
  });
}

const Session = Type.Object({ id: Type.String(), role: Type.String(), token: Type.String() });

export function authRoutes(app: FastifyInstance) {
  app.post(
    '/api/auth/register',
    {
      onRequest: limit('auth', 30, 60),
      schema: {
        tags: ['auth'],
        summary: 'Create a customer, restaurant or rider account',
        description: 'Restaurants must send `location`. Admins are created from server configuration, never here.',
        body: Type.Object({
          role: Type.Union([Type.Literal('customer'), Type.Literal('restaurant'), Type.Literal('rider')]),
          name: Type.String({ minLength: 1, maxLength: 100 }),
          email: Type.String({ format: 'email', maxLength: 200 }),
          password: Type.String({ minLength: 8, maxLength: 200 }),
          location: Type.Optional(LatLng),
          capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: 'Riders only' })),
          prep_minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 120, description: 'Restaurants only' })),
        }),
        response: { 201: Session, 400: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const b = req.body as any;
      if (b.role === 'restaurant' && !b.location) throw badRequest('Restaurants must send a location');
      const id = randomUUID();
      const hash = await hashPassword(b.password);
      try {
        await tx(async (t) => {
          await t.query('INSERT INTO users(id, role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6,$7)', [
            id, b.role, b.name, b.email.toLowerCase(), hash, b.location?.lat, b.location?.lng,
          ]);
          if (b.role === 'rider') await t.query('INSERT INTO riders(id, capacity) VALUES ($1,$2)', [id, b.capacity ?? 2]);
          if (b.role === 'restaurant') {
            await t.query('INSERT INTO restaurants(id, name, lat, lng, prep_minutes) VALUES ($1,$2,$3,$4,$5)', [
              id, b.name, b.location.lat, b.location.lng, b.prep_minutes ?? 15,
            ]);
            await insertMenus(t, [id]);
          }
        });
      } catch (err: any) {
        if (err.code === '23505') throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
        throw err;
      }
      reply.code(201);
      return { id, role: b.role, token: signToken(app, id, b.role) };
    },
  );

  app.post(
    '/api/auth/login',
    {
      onRequest: limit('auth', 30, 60),
      schema: {
        tags: ['auth'],
        summary: 'Exchange email and password for a 24 hour JWT',
        body: Type.Object({ email: Type.String(), password: Type.String({ maxLength: 200 }) }),
        response: { 200: Session, 401: ErrorBody },
      },
    },
    async (req) => {
      const { email, password } = req.body as any;
      const u = await one('SELECT id, role, password_hash FROM users WHERE email = $1', [email.toLowerCase()]);
      const ok = await checkPassword(password, u?.password_hash ?? (await DECOY));
      if (!u || !ok) throw new AppError(401, 'BAD_CREDENTIALS', 'Email or password is wrong');
      return { id: u.id, role: u.role, token: signToken(app, u.id, u.role) };
    },
  );
}
