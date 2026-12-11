import { adapterFor, PROVIDERS, type TaskKind } from './catalog.js';
import { connOf, listProviders, markFailed, recordUsage, saveRateLimit, setCooldown, type ProviderRow } from './store.js';
import { ProviderError, type ChatRequest, type StreamEvent } from './types.js';

/** Lightweight task classifier used for model selection. Runs locally, no AI call. */
export function classifyTask(text: string, hasImages: boolean): TaskKind {
  if (hasImages) return 'vision';
  const t = text.toLowerCase();
  if (/```|\b(code|coding|function|bug|debug|error|stack ?trace|typescript|javascript|python|react|api|sql|regex|compile|deploy|website|web ?app|html|css|script)\b/.test(t)) return 'coding';
  if (/\b(search|latest|news|today|current|research|sources?|compare|price|202\d)\b/.test(t)) return 'research';
  if (/\b(analy[sz]e|analysis|csv|data|chart|statistics|spreadsheet|calculate|summari[sz]e)\b/.test(t)) return 'analysis';
  return 'general';
}

/** Models that cannot do chat (embeddings, speech, image, moderation…) are never picked automatically. */
export const NON_CHAT = /(embed|whisper|tts|transcribe|dall-e|image|imagen|veo|audio|realtime|moderation|guard|davinci|babbage|aqa|playai|computer-use|search-preview|live)/i;

export function pickModel(p: ProviderRow, task: TaskKind): string | null {
  if (p.task_models?.[task]) return p.task_models[task];
  if (p.default_model) return p.default_model;
  const ids = (p.models ?? []).map((m) => m.id).filter((id) => !NON_CHAT.test(id));
  const prefs = PROVIDERS[p.kind].prefer[task] ?? PROVIDERS[p.kind].prefer.default ?? [];
  for (const re of prefs) { const hit = ids.find((id) => re.test(id)); if (hit) return hit; }
  return ids[0] ?? null;
}

export interface RouteChoice { provider: ProviderRow; model: string }

/** Candidates: only providers that are enabled, tested as working and not in a rate-limit cooldown. */
export async function candidates(userId: string, task: TaskKind): Promise<RouteChoice[]> {
  const rows = await listProviders(userId);
  const now = Date.now();
  const out: RouteChoice[] = [];
  for (const p of rows) {
    if (!p.enabled || p.status !== 'working') continue;
    if (p.cooldown_until && new Date(p.cooldown_until).getTime() > now) continue;
    const model = pickModel(p, task);
    if (model) out.push({ provider: p, model });
  }
  return out;
}

export class NoProviderError extends Error {
  constructor() { super('No AI provider is connected. Open Settings → AI Providers, add an API key and press Test.'); }
}

export type RoutedEvent = StreamEvent | { type: 'route'; providerId: string; providerKind: string; providerLabel: string; model: string } | { type: 'fallback'; from: string; reason: string };

/**
 * Streams from the first working provider; if it fails before producing any output,
 * falls back to the next one. Records usage and rate-limit headers for every attempt.
 */
export async function* routeStream(userId: string, task: TaskKind, req: Omit<ChatRequest, 'model'>, attempted?: string[]): AsyncGenerator<RoutedEvent> {
  const list = await candidates(userId, task);
  if (!list.length) throw new NoProviderError();
  let lastErr: unknown;
  for (const choice of list) {
    const { provider: p, model } = choice;
    attempted?.push(`${p.label}/${model}`);
    let produced = false;
    let input = 0, output = 0;
    try {
      yield { type: 'route', providerId: p.id, providerKind: p.kind, providerLabel: p.label, model };
      for await (const ev of adapterFor(p.kind).stream(connOf(p), { ...req, model })) {
        if (ev.type === 'ratelimit') { await saveRateLimit(p, ev.info); continue; }
        if (ev.type === 'usage') { input = ev.input; output = ev.output; continue; }
        if (ev.type === 'text' || ev.type === 'tool_call') produced = true;
        yield ev;
      }
      await recordUsage(userId, p, model, input, output, true);
      return;
    } catch (e: any) {
      if (req.signal?.aborted) { await recordUsage(userId, p, model, input, output, true, 'stopped by user'); throw e; }
      lastErr = e;
      const msg = e?.message ?? String(e);
      await recordUsage(userId, p, model, input, output, false, msg);
      if (e instanceof ProviderError) {
        if (e.status === 429) await setCooldown(p, e.rateLimit?.retryAfterSec ?? 60);
        if (e.status === 401 || e.status === 403) await markFailed(p, msg);
      }
      if (produced) throw e; // cannot transparently retry once the user has seen output
      yield { type: 'fallback', from: `${p.label}/${model}`, reason: msg.slice(0, 200) };
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('All providers failed');
}

export { PROVIDERS };
