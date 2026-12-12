import { approxTokens } from './budget.js';
import type { ProviderRow } from './store.js';
import type { ChatRequest, NormMessage, ProviderKind } from './types.js';

/**
 * Context-window awareness. Numbers are the USABLE input size per request, in tokens, on the safe side:
 * for free tiers that is often the tokens-per-minute limit, not the model's advertised window
 * (e.g. Groq's free tier rejects requests above ~6–12k tokens per minute).
 */
export function contextTokensOf(kind: ProviderKind, model: string): number {
  const m = model.toLowerCase();
  switch (kind) {
    case 'gemini': return 200_000;
    case 'anthropic': return 200_000;
    case 'groq': return 10_000;
    case 'ollama': return 8_000;
    case 'chatgpt': return 128_000;
    case 'openai':
      if (/gpt-4\.1/.test(m)) return 400_000;
      if (/gpt-5|o3|o4/.test(m)) return 272_000;
      return 128_000;
    case 'openai_compatible':
      if (/:free$/.test(m)) return 32_000;
      if (/gemini|claude|gpt-5|gpt-4\.1/.test(m)) return 200_000;
      if (/deepseek|qwen|llama-3|llama-4|mistral|gpt-oss/.test(m)) return 64_000;
      return 32_000;
    default: return 32_000;
  }
}

function msgChars(m: NormMessage): number {
  if (m.role === 'user') return m.parts.reduce((n, p) => n + (p.type === 'text' ? p.text.length : 3000), 0);
  if (m.role === 'assistant') return m.text.length + JSON.stringify(m.toolCalls).length;
  return m.content.length + 50;
}

export function requestChars(req: Pick<ChatRequest, 'system' | 'messages' | 'tools'>): number {
  return req.system.length + JSON.stringify(req.tools ?? []).length + req.messages.reduce((n, m) => n + msgChars(m), 0);
}

/**
 * Keeps the newest whole turns (a user message and everything after it) that fit the window.
 * The latest turn is always kept, so tool calls and their results never get separated.
 */
export function fitToContext(messages: NormMessage[], ctxTokens: number, maxOut: number, fixedChars: number): { messages: NormMessage[]; dropped: number } {
  const reserve = Math.min(maxOut, Math.floor(ctxTokens / 4));
  const room = ctxTokens - reserve - approxTokens(fixedChars);
  const total = messages.reduce((n, m) => n + approxTokens(msgChars(m)), 0);
  if (total <= room) return { messages, dropped: 0 };
  const starts = messages.map((m, i) => (m.role === 'user' ? i : -1)).filter((i) => i >= 0);
  if (starts.length <= 1) return { messages, dropped: 0 };
  let used = 0;
  let cut = starts[starts.length - 1];
  for (let k = starts.length - 1; k >= 0; k--) {
    const from = starts[k];
    const to = k + 1 < starts.length ? starts[k + 1] : messages.length;
    const size = messages.slice(from, to).reduce((n, m) => n + approxTokens(msgChars(m)), 0);
    if (k < starts.length - 1 && used + size > room) break;
    used += size;
    cut = from;
  }
  return { messages: messages.slice(cut), dropped: cut };
}

/** Only skip a model when the provider says it has no vision; unknown means "try". */
export function lacksVision(p: Pick<ProviderRow, 'kind' | 'models'>, model: string): boolean {
  const info = (p.models ?? []).find((m) => m.id === model);
  if (info?.vision === false) return true;
  if (p.kind === 'groq' && !/vision|llama-4|scout|maverick/i.test(model)) return true;
  return false;
}
