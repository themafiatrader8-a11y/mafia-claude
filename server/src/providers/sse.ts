import { ProviderError, type RateLimitInfo } from './types.js';

/** Parse a fetch Response body as Server-Sent Events. Yields {event, data}. */
export async function* readSSE(res: Response): AsyncGenerator<{ event: string; data: string }> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let event = 'message';
  let data: string[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      let line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') {
        if (data.length) yield { event, data: data.join('\n') };
        event = 'message'; data = [];
      } else if (line.startsWith(':')) {
        continue;
      } else if (line.startsWith('event:')) {
        event = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      }
    }
  }
  if (data.length) yield { event, data: data.join('\n') };
}

/** Read the common rate-limit headers (OpenAI, Groq, Anthropic styles). */
export function readRateLimit(h: Headers): RateLimitInfo | undefined {
  const num = (k: string) => { const v = h.get(k); return v != null && v !== '' && !isNaN(+v) ? +v : undefined; };
  const info: RateLimitInfo = {
    requestsRemaining: num('x-ratelimit-remaining-requests') ?? num('anthropic-ratelimit-requests-remaining'),
    tokensRemaining: num('x-ratelimit-remaining-tokens') ?? num('anthropic-ratelimit-tokens-remaining') ?? num('anthropic-ratelimit-input-tokens-remaining'),
    resetAt: h.get('anthropic-ratelimit-requests-reset') ?? undefined,
    retryAfterSec: num('retry-after'),
  };
  return Object.values(info).some((v) => v !== undefined) ? info : undefined;
}

export async function httpFail(res: Response, provider: string): Promise<ProviderError> {
  let detail = '';
  try {
    const t = await res.text();
    try { const j = JSON.parse(t); detail = j?.error?.message ?? j?.message ?? j?.error ?? t; } catch { detail = t; }
  } catch { /* ignore */ }
  if (typeof detail !== 'string') detail = JSON.stringify(detail);
  const retryable = res.status === 429 || res.status >= 500;
  const msg = res.status === 401 || res.status === 403
    ? `${provider}: API key rejected (${res.status})`
    : `${provider}: HTTP ${res.status} ${detail.slice(0, 300)}`;
  return new ProviderError(msg, res.status, retryable, readRateLimit(res.headers));
}

export function safeJson(s: string): any {
  try { return JSON.parse(s); } catch { return undefined; }
}
