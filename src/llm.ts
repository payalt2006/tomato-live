/** Any OpenAI-compatible chat API, with a tool loop. One small client instead of one SDK per provider. */
const PROVIDERS: Record<string, { base: string; key: string }> = {
  groq: { base: 'https://api.groq.com/openai/v1', key: 'GROQ_API_KEY' },
  groq2: { base: 'https://api.groq.com/openai/v1', key: 'GROQ_API_KEY_2' }, // a second key, used when the first is out of quota
  openrouter: { base: 'https://openrouter.ai/api/v1', key: 'OPENROUTER_API_KEY' },
  nvidia: { base: 'https://integrate.api.nvidia.com/v1', key: 'NVIDIA_API_KEY' },
};

export type Model = { name: string; provider: string; id: string; url: string; key: string };
export type Tool = { name: string; description: string; parameters: object; run: (input: any) => Promise<string> };
export class LlmError extends Error {
  constructor(message: string, readonly status?: number, readonly retryAfterSec?: number) { super(message); }
}

/** "groq:some/model, nvidia:other" in order of preference. Models whose provider has no key are left out. */
export function parseModels(list: string, env: NodeJS.ProcessEnv = process.env): Model[] {
  return list.split(',').map((s) => s.trim()).filter(Boolean).flatMap((name) => {
    const at = name.indexOf(':');
    const provider = name.slice(0, at);
    const p = PROVIDERS[provider];
    if (!p) throw new Error(`Unknown model provider in "${name}". Use ${Object.keys(PROVIDERS).join(', ')}.`);
    const key = env[p.key];
    return key ? [{ name, provider, id: name.slice(at + 1), url: env[`${provider.toUpperCase()}_BASE_URL`] || p.base, key }] : [];
  });
}

/** Support answers are short lookups, so models that let us ask for less thinking are asked to. */
function tuning(m: Model): object {
  if (m.id.includes('gpt-oss')) return { reasoning_effort: 'low' };
  if (m.provider.startsWith('groq') && m.id.includes('qwen')) return { reasoning_effort: 'none' };
  if (m.provider === 'openrouter') return { reasoning: { enabled: false } };
  if (m.provider === 'nvidia') return { chat_template_kwargs: { enable_thinking: false } };
  return {};
}

export async function chat(m: Model, system: string, question: string, tools: Tool[], signal: AbortSignal) {
  const messages: any[] = [{ role: 'system', content: system }, { role: 'user', content: question }];
  let tokens = 0;
  for (let turn = 0; turn < 4; turn++) {
    let res: Response, body: any;
    try {
      res = await fetch(`${m.url}/chat/completions`, {
        method: 'POST', signal,
        headers: { authorization: `Bearer ${m.key}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: m.id, messages, max_tokens: 2000, temperature: 0.2, ...tuning(m),
          tools: tools.map(({ run: _, ...f }) => ({ type: 'function', function: f })),
        }),
      });
      body = await res.json();
    } catch (err) {
      throw new LlmError(`${m.name}: ${(err as Error).name}`);
    }
    if (!res.ok) throw new LlmError(`${m.name}: HTTP ${res.status}`, res.status, Number(res.headers.get('retry-after')) || undefined);
    const choice = body.choices?.[0];
    if (!choice?.message) throw new LlmError(`${m.name}: empty reply`);
    tokens += body.usage?.completion_tokens ?? 0;
    const calls: any[] = choice.message.tool_calls ?? [];
    if (!calls.length) {
      if (choice.finish_reason === 'length') throw new LlmError(`${m.name}: reply cut off`);
      const text = String(choice.message.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
      return { text, tokens };
    }
    // Sent back as received except for the reasoning text, which some providers reject.
    const { reasoning: _r, reasoning_content: _c, reasoning_details: _d, ...assistant } = choice.message;
    messages.push(assistant);
    for (const c of calls) {
      const tool = tools.find((t) => t.name === c.function?.name);
      let content: string;
      try {
        content = tool ? await tool.run(JSON.parse(c.function.arguments || '{}')) : 'No such tool.';
      } catch {
        content = 'Error: the lookup failed.';
      }
      messages.push({ role: 'tool', tool_call_id: c.id, content });
    }
  }
  throw new LlmError(`${m.name}: too many tool calls`);
}
