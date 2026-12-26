import { config } from './config.js';
import { startServer } from './server.js';

const server = await startServer();
console.log(`tomato-live up: role=${config.role} port=${config.port} eval_hooks=${config.evalEnabled} support=${(config.anthropicKey ? `anthropic:${config.supportModel}` : config.supportModels[0]?.name) ?? 'template'}`);

let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const)
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 10_000).unref();
    await server.close();
    process.exit(0);
  });
