import { httpFail, readRateLimit, readSSE, safeJson } from './sse.js';
import { ProviderError, type ChatRequest, type NormMessage, type ProviderAdapter, type ProviderConn, type StreamEvent } from './types.js';

const VERSION = '2023-06-01';

function headers(conn: ProviderConn): Record<string, string> {
  if (!conn.apiKey) throw new ProviderError('Anthropic: API key missing');
  return { 'content-type': 'application/json', 'x-api-key': conn.apiKey, 'anthropic-version': VERSION };
}

/** Convert neutral history to Anthropic content blocks. Tool results are grouped into one user turn. */
export function toAnthropicMessages(msgs: NormMessage[]): any[] {
  const out: any[] = [];
  for (const m of msgs) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.parts.map((p) => p.type === 'text'
        ? { type: 'text', text: p.text }
        : { type: 'image', source: { type: 'base64', media_type: p.mime, data: p.data } }) });
    } else if (m.role === 'assistant') {
      const content: any[] = [];
      // Thinking blocks must be passed back unchanged (same provider only) before text/tool_use.
      if (m.providerData?.kind === 'anthropic' && m.toolCalls.length) content.push(...(m.providerData.anthropicThinking ?? []));
      if (m.text) content.push({ type: 'text', text: m.text });
      for (const c of m.toolCalls) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args });
      if (content.length) out.push({ role: 'assistant', content });
    } else {
      const block = { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content, is_error: m.isError || undefined };
      const last = out[out.length - 1];
      if (last?.role === 'user' && Array.isArray(last.content) && last.content.every((b: any) => b.type === 'tool_result')) last.content.push(block);
      else out.push({ role: 'user', content: [block] });
    }
  }
  return out;
}

export const anthropicAdapter: ProviderAdapter = {
  kind: 'anthropic',

  async listModels(conn, signal) {
    const res = await fetch(`${conn.baseUrl}/v1/models?limit=100`, { headers: headers(conn), signal });
    if (!res.ok) throw await httpFail(res, 'Anthropic');
    const j: any = await res.json();
    return (j.data ?? []).map((m: any) => ({ id: m.id, label: m.display_name, vision: true }));
  },

  async *stream(conn, req: ChatRequest): AsyncGenerator<StreamEvent> {
    const body: any = {
      model: req.model,
      max_tokens: req.maxTokens,
      stream: true,
      system: req.system,
      messages: toAnthropicMessages(req.messages),
    };
    if (req.tools.length) body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema }));
    const res = await fetch(`${conn.baseUrl}/v1/messages`, { method: 'POST', headers: headers(conn), body: JSON.stringify(body), signal: req.signal });
    if (!res.ok) throw await httpFail(res, 'Anthropic');
    const rl = readRateLimit(res.headers);
    if (rl) yield { type: 'ratelimit', info: rl };

    const blocks = new Map<number, { id: string; name: string; json: string }>();
    const thinking = new Map<number, any>();
    let input = 0, output = 0, stop = 'end_turn';
    for await (const ev of readSSE(res)) {
      const d = safeJson(ev.data);
      if (!d) continue;
      switch (d.type) {
        case 'message_start': input = d.message?.usage?.input_tokens ?? 0; output = d.message?.usage?.output_tokens ?? 0; break;
        case 'content_block_start':
          if (d.content_block?.type === 'tool_use') blocks.set(d.index, { id: d.content_block.id, name: d.content_block.name, json: '' });
          else if (d.content_block?.type === 'thinking' || d.content_block?.type === 'redacted_thinking') thinking.set(d.index, { ...d.content_block });
          break;
        case 'content_block_delta':
          if (d.delta?.type === 'text_delta') yield { type: 'text', delta: d.delta.text };
          else if (d.delta?.type === 'input_json_delta') { const b = blocks.get(d.index); if (b) b.json += d.delta.partial_json; }
          else if (d.delta?.type === 'thinking_delta') { const t = thinking.get(d.index); if (t) t.thinking = (t.thinking ?? '') + d.delta.thinking; }
          else if (d.delta?.type === 'signature_delta') { const t = thinking.get(d.index); if (t) t.signature = (t.signature ?? '') + d.delta.signature; }
          break;
        case 'content_block_stop': {
          const b = blocks.get(d.index);
          if (b) {
            const args = b.json ? safeJson(b.json) : {};
            yield { type: 'tool_call', call: { id: b.id, name: b.name, args: args && typeof args === 'object' ? args : { __invalid_json: b.json } } };
            blocks.delete(d.index);
          }
          break;
        }
        case 'message_delta':
          if (d.delta?.stop_reason) stop = d.delta.stop_reason;
          if (d.usage?.output_tokens != null) output = d.usage.output_tokens;
          if (d.usage?.input_tokens != null) input = d.usage.input_tokens;
          break;
        case 'error':
          throw new ProviderError(`Anthropic stream error: ${d.error?.message ?? 'unknown'}`, undefined, d.error?.type === 'overloaded_error');
      }
    }
    if (thinking.size) yield { type: 'provider_data', data: { kind: 'anthropic', anthropicThinking: [...thinking.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v) } };
    yield { type: 'usage', input, output };
    yield { type: 'done', stopReason: stop };
  },
};
