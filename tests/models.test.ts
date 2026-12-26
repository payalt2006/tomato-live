import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot } from './helpers.js';

/** Three stand-in providers behind one server: what each says is up to the test. */
let api: Awaited<ReturnType<typeof boot>>;
let fake: Server;
const says: Record<string, string | number> = {};
const asked: string[] = [];

beforeAll(async () => {
  fake = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d)).on('end', () => {
      const body = JSON.parse(raw);
      const provider = req.url!.split('/')[1]!;
      const say = says[provider]!;
      res.setHeader('content-type', 'application/json');
      if (body.messages.length === 2) asked.push(provider);
      if (typeof say === 'number') return res.writeHead(say).end('{"error":{}}');
      const id = body.messages[1].content.match(/order ([0-9a-f-]{36})/)[1];
      const message = body.messages.some((m: any) => m.role === 'tool')
        ? { role: 'assistant', content: say }
        : { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_order', arguments: JSON.stringify({ order_id: id }) } }] };
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message }], usage: { completion_tokens: 5 } }));
    });
  });
  await new Promise<void>((ok) => fake.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${(fake.address() as any).port}`;
  api = await boot('models', 6, {
    SUPPORT_MODELS: 'groq:a,nvidia:b,openrouter:c', GROQ_API_KEY: 'k', NVIDIA_API_KEY: 'k', OPENROUTER_API_KEY: 'k',
    GROQ_BASE_URL: `${base}/groq`, NVIDIA_BASE_URL: `${base}/nvidia`, OPENROUTER_BASE_URL: `${base}/openrouter`,
  });
});
afterAll(async () => {
  await api.close();
  fake.close();
});

it('falls through a lying and a rate-limited model to the next one, then to templates', async () => {
  const { restaurants: [r], customers: [c] } = await api.actors({ riders: 0, restaurants: 1, customers: 1 });
  const order = (await api.place(c!, r!)).body;
  const ask = async () => {
    asked.length = 0;
    return (await api.call('POST', '/api/support/ask', c!.token, { question: 'Where is my order?', order_id: order.id })).body;
  };
  const good = 'Your order is placed and waiting for payment.';

  Object.assign(says, { groq: good, nvidia: good, openrouter: good });
  expect(await ask()).toMatchObject({ answer: good, source: 'model', model: 'groq:a', status: 'PLACED' });
  expect(asked).toEqual(['groq']);

  Object.assign(says, { groq: 'It was delivered!', nvidia: 429 });
  expect(await ask()).toMatchObject({ answer: good, model: 'openrouter:c' });
  expect(asked).toEqual(['groq', 'nvidia', 'openrouter']);

  // The rate-limited one is left alone for a while; the liar was only wrong once and is asked again.
  Object.assign(says, { openrouter: 500 });
  expect(await ask()).toMatchObject({ source: 'template', status: 'PLACED' });
  expect(asked).toEqual(['groq', 'openrouter']);
});
