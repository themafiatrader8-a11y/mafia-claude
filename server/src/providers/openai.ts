import { httpFail, readRateLimit, readSSE, safeJson } from './sse.js';
import { ProviderError, type ChatRequest, type NormMessage, type ProviderAdapter, type ProviderConn, type ProviderKind, type StreamEvent } from './types.js';

/** Converts neutral history to OpenAI chat-completions messages. */
export function toOpenAIMessages(system: string, msgs: NormMessage[]): any[] {
  const out: any[] = [];
  if (system) out.push({ role: 'system', content: system });
  for (const m of msgs) {
    if (m.role === 'user') {
      const onlyText = m.parts.every((p) => p.type === 'text');
      out.push({ role: 'user', content: onlyText
        ? m.parts.map((p) => (p as any).text).join('\n')
        : m.parts.map((p) => p.type === 'text' ? { type: 'text', text: p.text } : { type: 'image_url', image_url: { url: `data:${p.mime};base64,${p.data}` } }) });
    } else if (m.role === 'assistant') {
      const msg: any = { role: 'assistant', content: m.text || null };
      if (m.toolCalls.length) msg.tool_calls = m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } }));
      out.push(msg);
    } else {
      out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content });
    }
  }
  return out;
}

function authHeaders(conn: ProviderConn): Record<string, string> {
  const h: Record<string, string> = { 'content-type': 'application/json' };
  if (conn.apiKey) h.authorization = `Bearer ${conn.apiKey}`;
  return h;
}

const NAMES: Record<string, string> = { openai: 'OpenAI', groq: 'Groq', openai_compatible: 'OpenAI-compatible', ollama: 'Ollama' };

/** One adapter covers OpenAI, Groq, any OpenAI-style endpoint and Ollama (its /v1 API). */
export function makeOpenAIAdapter(kind: ProviderKind): ProviderAdapter {
  const name = NAMES[kind] ?? kind;
  return {
    kind,
    async listModels(conn, signal) {
      if (kind !== 'ollama' && kind !== 'openai_compatible' && !conn.apiKey) throw new ProviderError(`${name}: API key missing`);
      if (kind === 'ollama') {
        // Native endpoint gives installed models; base URL is stored with /v1.
        const root = conn.baseUrl.replace(/\/v1\/?$/, '');
        const res = await fetch(`${root}/api/tags`, { signal });
        if (!res.ok) throw await httpFail(res, name);
        const j: any = await res.json();
        return (j.models ?? []).map((m: any) => ({ id: m.name, label: `${m.name} (${m.details?.parameter_size ?? '?'})` }));
      }
      const res = await fetch(`${conn.baseUrl}/models`, { headers: authHeaders(conn), signal });
      if (!res.ok) throw await httpFail(res, name);
      const j: any = await res.json();
      return (j.data ?? []).map((m: any) => {
        // OpenRouter publishes USD prices per token; keep them (per 1M) for budget estimates.
        const pi = Number(m.pricing?.prompt), po = Number(m.pricing?.completion);
        return Number.isFinite(pi) && Number.isFinite(po) && pi >= 0 && po >= 0 ? { id: m.id, price: { in: pi * 1e6, out: po * 1e6 } } : { id: m.id };
      });
    },

    async *stream(conn, req: ChatRequest): AsyncGenerator<StreamEvent> {
      const body: any = {
        model: req.model,
        stream: true,
        messages: toOpenAIMessages(req.system, req.messages),
      };
      if (kind === 'openai') body.max_completion_tokens = req.maxTokens; else body.max_tokens = req.maxTokens;
      if (kind !== 'ollama') body.stream_options = { include_usage: true };
      if (req.tools.length) body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } }));
      const res = await fetch(`${conn.baseUrl}/chat/completions`, { method: 'POST', headers: authHeaders(conn), body: JSON.stringify(body), signal: req.signal });
      if (!res.ok) throw await httpFail(res, name);
      const rl = readRateLimit(res.headers);
      if (rl) yield { type: 'ratelimit', info: rl };

      const calls = new Map<number, { id: string; name: string; args: string }>();
      let stop = 'stop', input = 0, output = 0;
      for await (const ev of readSSE(res)) {
        if (ev.data === '[DONE]') break;
        const d = safeJson(ev.data);
        if (!d) continue;
        if (d.error) throw new ProviderError(`${name} stream error: ${d.error.message ?? JSON.stringify(d.error)}`);
        if (d.usage) { input = d.usage.prompt_tokens ?? input; output = d.usage.completion_tokens ?? output; }
        const ch = d.choices?.[0];
        if (!ch) continue;
        const delta = ch.delta ?? {};
        if (delta.content) yield { type: 'text', delta: delta.content };
        for (const tc of delta.tool_calls ?? []) {
          const idx = tc.index ?? 0;
          const cur = calls.get(idx) ?? { id: '', name: '', args: '' };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name += tc.function.name;
          if (tc.function?.arguments) cur.args += tc.function.arguments;
          calls.set(idx, cur);
        }
        if (ch.finish_reason) stop = ch.finish_reason;
      }
      for (const [i, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
        const args = c.args ? safeJson(c.args) : {};
        yield { type: 'tool_call', call: { id: c.id || `call_${i}_${Date.now()}`, name: c.name, args: args && typeof args === 'object' ? args : { __invalid_json: c.args } } };
      }
      yield { type: 'usage', input, output };
      yield { type: 'done', stopReason: stop === 'tool_calls' ? 'tool_use' : stop };
    },
  };
}
