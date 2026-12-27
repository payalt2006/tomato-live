import { buildApp } from './app.js';
import { ensureAdmin, ensureDemoLogins } from './auth.js';
import { config } from './config.js';
import { migrate, pool } from './db.js';
import { startPositionFlush, startWorker } from './dispatch.js';
import { flushPositions, rebuildLegs } from './locations.js';
import { queue } from './queue.js';
import { closeRedis } from './redis.js';
import { startTracking } from './tracking.js';

export async function startServer(port = config.port) {
  // The database may still be starting when we are.
  for (let attempt = 1; ; attempt++) {
    try {
      await migrate();
      break;
    } catch (err: any) {
      if (attempt >= 20) throw err;
      console.error(`database not ready (${err.code ?? err.message}), retrying`);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  await ensureAdmin();
  await ensureDemoLogins();
  await rebuildLegs();

  const worker = config.role === 'api' ? null : startWorker();
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  let stops: (() => void)[] = [];
  if (config.role !== 'worker') {
    app = await buildApp();
    stops = [startTracking(), startPositionFlush()];
    await app.listen({ port, host: '0.0.0.0' });
  }
  return {
    app,
    async close() {
      stops.forEach((s) => s());
      await app?.close();
      await worker?.close();
      await flushPositions().catch(() => {});
      await queue.close();
      await closeRedis();
      await pool.end();
    },
  };
}
