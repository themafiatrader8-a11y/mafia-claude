import { httpFail, readRateLimit, readSSE, safeJson } from './sse.js';
import { failedDeclarationIndex, geminiSkips, recordGeminiRefusal, toGeminiDeclaration, toGeminiDeclarations, type GeminiDecl } from './gemini-schema.js';
import { ProviderError, type ChatRequest, type NormMessage, type ProviderAdapter, type ProviderConn, type StreamEvent } from './types.js';

/** Kept for callers that convert one schema: the full converter lives in gemini-schema.ts. */
export function geminiSchema(s: any): any {
  return toGeminiDeclaration({ name: 'x', description: 'x', schema: s }).decl?.parameters ?? { type: 'object' };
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
    let decls: GeminiDecl[] = req.tools.length ? toGeminiDeclarations(req.tools).decls.filter((d) => !geminiSkips(d.name)) : [];
    const url = `${conn.baseUrl}/v1beta/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse`;
    const send = () => {
      if (decls.length) body.tools = [{ functionDeclarations: decls }]; else delete body.tools;
      return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key(conn) }, body: JSON.stringify(body), signal: req.signal });
    };
    let res = await send();
    // Safety net: if Gemini still refuses a tool schema, retry once without that tool (or without tools), so the chat answers.
    if (res.status === 400 && decls.length) {
      const err = await httpFail(res, 'Gemini');
      if (!/function_?declarations|tools\[|parameters|schema/i.test(err.message)) throw err;
      const i = failedDeclarationIndex(err.message);
      const bad = i !== undefined && decls[i] ? [decls[i]] : decls;
      for (const d of bad) recordGeminiRefusal(d.name, err.message.replace(/^Gemini:\s*(HTTP \d+\s*)?/, ''), bad.length === 1);
      decls = decls.filter((d) => !bad.includes(d));
      res = await send();
    }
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
