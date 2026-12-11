import { httpFail, readRateLimit, readSSE, safeJson } from './sse.js';
import { ProviderError, type ChatRequest, type NormMessage, type ProviderAdapter, type ProviderConn, type StreamEvent } from './types.js';

/** Gemini accepts an OpenAPI subset; drop keys it rejects. */
export function geminiSchema(s: any): any {
  if (Array.isArray(s)) return s.map(geminiSchema);
  if (!s || typeof s !== 'object') return s;
  const out: any = {};
  for (const [k, v] of Object.entries(s)) {
    if (['additionalProperties', '$schema', 'default', 'examples', '$id', 'title'].includes(k)) continue;
    out[k] = typeof v === 'object' ? geminiSchema(v) : v;
  }
  return out;
}

export function toGeminiContents(msgs: NormMessage[]): any[] {
  const out: any[] = [];
  const push = (role: string, part: any) => {
    const last = out[out.length - 1];
    if (last?.role === role) last.parts.push(part); else out.push({ role, parts: [part] });
  };
  for (const m of msgs) {
    if (m.role === 'user') {
      for (const p of m.parts) push('user', p.type === 'text' ? { text: p.text } : { inlineData: { mimeType: p.mime, data: p.data } });
    } else if (m.role === 'assistant') {
      if (m.text) push('model', { text: m.text });
      for (const c of m.toolCalls) {
        const part: any = { functionCall: { name: c.name, args: c.args } };
        if (c.providerData?.thoughtSignature) part.thoughtSignature = c.providerData.thoughtSignature;
        push('model', part);
      }
    } else {
      push('user', { functionResponse: { name: m.name, response: { content: m.content, isError: m.isError } } });
    }
  }
  return out;
}

function key(conn: ProviderConn): string {
  if (!conn.apiKey) throw new ProviderError('Gemini: API key missing');
  return conn.apiKey;
}

export const geminiAdapter: ProviderAdapter = {
  kind: 'gemini',
  async listModels(conn, signal) {
    const res = await fetch(`${conn.baseUrl}/v1beta/models?pageSize=200`, { headers: { 'x-goog-api-key': key(conn) }, signal });
    if (!res.ok) throw await httpFail(res, 'Gemini');
    const j: any = await res.json();
    return (j.models ?? [])
      .filter((m: any) => (m.supportedGenerationMethods ?? []).includes('generateContent'))
      .map((m: any) => ({ id: String(m.name).replace(/^models\//, ''), label: m.displayName, vision: true }));
  },
  async *stream(conn, req: ChatRequest): AsyncGenerator<StreamEvent> {
    const body: any = {
      contents: toGeminiContents(req.messages),
      generationConfig: { maxOutputTokens: req.maxTokens },
    };
    if (req.system) body.systemInstruction = { parts: [{ text: req.system }] };
    if (req.tools.length) body.tools = [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parameters: geminiSchema(t.schema) })) }];
    const url = `${conn.baseUrl}/v1beta/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse`;
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key(conn) }, body: JSON.stringify(body), signal: req.signal });
    if (!res.ok) throw await httpFail(res, 'Gemini');
    const rl = readRateLimit(res.headers);
    if (rl) yield { type: 'ratelimit', info: rl };
    let input = 0, output = 0, stop = 'stop', n = 0, sawCall = false;
    for await (const ev of readSSE(res)) {
      const d = safeJson(ev.data);
      if (!d) continue;
      if (d.error) throw new ProviderError(`Gemini stream error: ${d.error.message}`);
      if (d.usageMetadata) { input = d.usageMetadata.promptTokenCount ?? input; output = d.usageMetadata.candidatesTokenCount ?? output; }
      const cand = d.candidates?.[0];
      if (!cand) continue;
      for (const p of cand.content?.parts ?? []) {
        if (p.text && !p.thought) yield { type: 'text', delta: p.text };
        if (p.functionCall) {
          sawCall = true;
          yield { type: 'tool_call', call: { id: `gem_${Date.now()}_${n++}`, name: p.functionCall.name, args: p.functionCall.args ?? {},
            ...(p.thoughtSignature ? { providerData: { thoughtSignature: p.thoughtSignature } } : {}) } };
        }
      }
      if (cand.finishReason) stop = cand.finishReason;
    }
    yield { type: 'usage', input, output };
    yield { type: 'done', stopReason: sawCall ? 'tool_use' : String(stop).toLowerCase() };
  },
};
