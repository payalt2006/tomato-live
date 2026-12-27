import pg from 'pg';
import { config } from './config.js';
import { SCHEMA } from './schema.js';

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: config.dbPool, idleTimeoutMillis: 60_000 });
pool.on('error', (err) => console.error('idle postgres client error:', err.message));

export type Tx = pg.PoolClient;
type Runner = { query: (sql: string, params?: any[]) => Promise<pg.QueryResult<any>> };

export const rows = async <T = any>(sql: string, params: unknown[] = [], on: Runner = pool): Promise<T[]> =>
  (await on.query(sql, params as any[])).rows as T[];
export const one = async <T = any>(sql: string, params: unknown[] = [], on: Runner = pool): Promise<T | undefined> =>
  (await rows<T>(sql, params, on))[0];

/**
 * Lock order inside every transaction: order row, then offer row, then at most one rider row.
 * Keeping to that order is what makes parallel dispatch, accept, expiry and delivery deadlock-free.
 */
export async function tx<T>(fn: (t: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  // The pool only listens for errors on idle clients. Without this, a connection lost mid-transaction would end the process.
  let lost: Error | undefined;
  const onError = (err: Error) => (lost = err);
  client.on('error', onError);
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.off('error', onError);
    client.release(lost);
  }
}

export async function migrate() {
  // The advisory lock lets several instances boot at once.
  await tx(async (t) => {
    await t.query('SELECT pg_advisory_xact_lock(727001)');
    await t.query(SCHEMA);
  });
}
