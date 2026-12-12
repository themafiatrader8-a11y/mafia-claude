import { adapterFor, PROVIDERS, type TaskKind } from './catalog.js';
import { getSettings } from '../lib/settings.js';
import { connOf, listProviders, markFailed, recordUsage, saveRateLimit, setCooldown, type ProviderRow } from './store.js';
import { ProviderError, type ChatRequest, type StreamEvent } from './types.js';
import { needsAutoTest, testProvider } from './tester.js';
import { budgetState, BudgetError, estimateChatUsd, isFree, isPremium, wouldExceed } from './budget.js';
import { contextTokensOf, fitToContext, lacksVision, requestChars } from './context.js';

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

/** Version number inside a model id (e.g. gemini-2.5-flash -> 2.5), used to prefer the newest match. */
function versionOf(id: string): number {
  const m = id.match(/(\d+(?:[.-]\d)?)/);
  return m ? Number(m[1].replace('-', '.')) || 0 : 0;
}

function bestMatch(ids: string[], re: RegExp, skip: Set<string>): string | undefined {
  const hits = ids.filter((id) => re.test(id) && !skip.has(id));
  if (!hits.length) return undefined;
  return hits.reduce((a, b) => (versionOf(b) > versionOf(a) ? b : a));
}

function chatIds(p: ProviderRow): string[] {
  return (p.models ?? []).map((m) => m.id).filter((id) => !NON_CHAT.test(id));
}

export function pickModel(p: ProviderRow, task: TaskKind, skip: Set<string> = new Set()): string | null {
  if (p.task_models?.[task] && !skip.has(p.task_models[task])) return p.task_models[task];
  if (p.default_model && !skip.has(p.default_model)) return p.default_model;
  const ids = chatIds(p);
  const prefs = PROVIDERS[p.kind].prefer[task] ?? PROVIDERS[p.kind].prefer.default ?? [];
  for (const re of prefs) { const hit = bestMatch(ids, re, skip); if (hit) return hit; }
  return ids.find((id) => !skip.has(id)) ?? null;
}

/** Per-model cooldowns (in memory): a model that hit its quota is skipped while other models of the same key keep working. */
const modelCooldown = new Map<string, number>();
const coolKey = (p: ProviderRow, model: string) => `${p.id}:${model}`;
function modelCooling(p: ProviderRow, model: string): boolean {
  const until = modelCooldown.get(coolKey(p, model));
  if (!until) return false;
  if (until > Date.now()) return true;
  modelCooldown.delete(coolKey(p, model));
  return false;
}
export function coolModel(p: ProviderRow, model: string, seconds: number): void {
  modelCooldown.set(coolKey(p, model), Date.now() + Math.max(5, Math.min(seconds, 6 * 3600)) * 1000);
}
/** Model tier inside one provider (pro / flash / flash-lite …); a "limit: 0" quota usually applies to the whole tier. */
function tierOf(id: string): string {
  const t = id.toLowerCase();
  for (const w of ['flash-lite', 'flash', 'pro', 'mini', 'nano', 'haiku', 'sonnet', 'opus']) if (t.includes(w)) return w;
  return t;
}

/** Cools the model after a 429; when the key has no quota at all for it, cools every model of the same tier too. */
export function coolAfterQuota(p: ProviderRow, model: string, e: ProviderError): number {
  const s = quotaSeconds(e);
  coolModel(p, model, s);
  if (/limit:\s*0\b/.test(e.message)) for (const id of chatIds(p)) if (tierOf(id) === tierOf(model)) coolModel(p, id, s);
  return s;
}

export function clearModelCooldowns(providerId: string): void {
  for (const k of modelCooldown.keys()) if (k.startsWith(`${providerId}:`)) modelCooldown.delete(k);
}

/** The model to use plus up to two backups from the same provider (same key), skipping models on cooldown. */
export function modelsToTry(p: ProviderRow, task: TaskKind, preferFree = false): string[] {
  const cooling = new Set(chatIds(p).filter((id) => modelCooling(p, id)));
  for (const id of [p.default_model, p.task_models?.[task]]) if (id && modelCooling(p, id)) cooling.add(id);
  // OpenRouter-style endpoints: with free priority, use a ":free" chat model unless the user pinned one.
  const freeId = preferFree && p.kind === 'openai_compatible' && !p.default_model && !p.task_models?.[task]
    ? chatIds(p).find((id) => /:free$/.test(id) && !cooling.has(id)) : undefined;
  const first = freeId ?? pickModel(p, task, cooling);
  if (!first) return [];
  const out = [first];
  const ids = chatIds(p);
  const skip = new Set([...cooling, first]);
  for (const re of PROVIDERS[p.kind].prefer.backup ?? PROVIDERS[p.kind].prefer.quick ?? []) {
    if (out.length >= 3) break;
    const hit = bestMatch(ids, re, skip);
    if (hit) { out.push(hit); skip.add(hit); }
  }
  return out;
}

export interface RouteChoice { provider: ProviderRow; model: string; models: string[] }

/**
 * Cost rank: 0 = runs locally (Ollama), 1 = free (free-tier key, ChatGPT plan, ":free" model),
 * 2 = paid and cheap, 3 = paid premium (Claude Sonnet/Opus, GPT-5, Gemini Pro…).
 */
export function costRank(p: Pick<ProviderRow, 'kind' | 'models'>, model: string): number {
  if (p.kind === 'ollama') return 0;
  if (isFree(p, model)) return 1;
  return isPremium(p, model) ? 3 : 2;
}

/** Hard tasks may use a premium model (when the budget allows); everyday chat uses free or cheap ones. */
export function isHard(task: TaskKind): boolean { return task === 'coding' || task === 'analysis'; }

/** Strong but cheap models in an OpenRouter-style catalogue, best first. */
const CHEAP_STRONG = [/^google\/gemini-[\d.]+-flash$/, /^google\/gemini-[\d.]+-flash(?!.*(lite|image|tts|preview|exp))/, /^deepseek\/deepseek-(chat|v\d)/, /^deepseek\//, /^openai\/gpt-5[\d.]*-mini/, /^qwen\/qwen3/, /^meta-llama\/llama-[34]/];
const PREMIUM = [/^anthropic\/claude-sonnet/, /^anthropic\/claude-[\d.-]*sonnet/, /^anthropic\/claude-opus/, /^openai\/gpt-5(?!.*(mini|nano))/, /^google\/gemini-[\d.]+-pro/];

/** An OpenRouter-style key (model ids like "vendor/model") without a pinned model: offer free, cheap and premium as separate choices. */
function catalogueChoices(p: ProviderRow, cooling: (id: string) => boolean): RouteChoice[] {
  const ids = chatIds(p).filter((id) => !cooling(id));
  const out: RouteChoice[] = [];
  const free = ids.filter((id) => /:free$/.test(id));
  const freePick = bestMatch(free, /gemini|deepseek|llama-3\.3|qwen|gpt-oss/, new Set()) ?? free[0];
  if (freePick) out.push({ provider: p, model: freePick, models: [freePick] });
  const paid = ids.filter((id) => !/:free$/.test(id));
  for (const list of [CHEAP_STRONG, PREMIUM]) {
    for (const re of list) { const hit = bestMatch(paid, re, new Set()); if (hit) { out.push({ provider: p, model: hit, models: [hit] }); break; } }
  }
  return out;
}

function isCatalogue(p: ProviderRow): boolean {
  return p.kind === 'openai_compatible' && !p.default_model && !Object.keys(p.task_models ?? {}).length && chatIds(p).some((id) => id.includes('/'));
}

/** Candidates: only providers that are enabled, tested as working and not in a rate-limit cooldown. */
export async function candidates(userId: string, task: TaskKind): Promise<RouteChoice[]> {
  let [rows, { data }] = await Promise.all([listProviders(userId), getSettings(userId)]);
  // A key that was saved but never tested (or failed a while ago for a non-key reason) is tested now,
  // so "I added my key" is enough for chat to work.
  // Re-checks of failed providers only hold up the message when nothing else is working.
  const retest = rows.filter(needsAutoTest);
  const anyWorking = rows.some((p) => p.enabled && p.status === 'working');
  const wait = retest.filter((p) => p.status === 'not_tested' || !anyWorking);
  for (const p of retest) if (!wait.includes(p)) void testProvider(p).catch(() => undefined);
  if (wait.length) {
    await Promise.all(wait.map((p) => testProvider(p).catch(() => undefined)));
    rows = await listProviders(userId);
  }
  const preferFree = data.routing?.preferFree !== false;
  const now = Date.now();
  const out: RouteChoice[] = [];
  for (const p of rows) {
    if (!p.enabled || p.status !== 'working') continue;
    if (p.cooldown_until && new Date(p.cooldown_until).getTime() > now) continue;
    if (isCatalogue(p)) { out.push(...catalogueChoices(p, (id) => modelCooling(p, id))); continue; }
    const models = modelsToTry(p, task, preferFree);
    if (models.length) out.push({ provider: p, model: models[0], models });
  }
  // Order by cost rank; the stable sort keeps the user's priority order inside each rank.
  // Free first (default): free → cheap → premium; hard tasks: free → premium → cheap.
  // Free first off: the user's own priority order only.
  if (!preferFree) return out;
  const order = isHard(task) ? [0, 1, 3, 2] : [0, 1, 2, 3];
  const pos = (c: RouteChoice) => order.indexOf(costRank(c.provider, c.model));
  return out.map((c, i) => ({ c, i })).sort((a, b) => pos(a.c) - pos(b.c) || a.i - b.i).map((x) => x.c);
}

/**
 * Last resort when every working provider is resting after a rate limit: try them anyway, soonest-back first.
 * Cooldowns are estimates, and a free quota often comes back earlier than the provider says.
 */
export async function restingCandidates(userId: string, task: TaskKind): Promise<RouteChoice[]> {
  const rows = (await listProviders(userId)).filter((p) => p.enabled && p.status === 'working');
  rows.sort((a, b) => new Date(a.cooldown_until ?? 0).getTime() - new Date(b.cooldown_until ?? 0).getTime());
  const out: RouteChoice[] = [];
  for (const p of rows) {
    const model = pickModel(p, task);
    if (model) out.push({ provider: p, model, models: [model] });
  }
  return out;
}

/** Every connected AI hit its limit: honest message with when the first one is expected back. */
export class AllLimitedError extends Error {
  constructor(public count: number, public backAt: Date | null, public label: string | null) {
    const mins = backAt ? Math.max(1, Math.round((backAt.getTime() - Date.now()) / 60000)) : null;
    super(`All ${count} connected AI${count === 1 ? '' : 's'} reached ${count === 1 ? 'its' : 'their'} free usage limit right now.`
      + (mins && label ? ` ${label} should be back in about ${mins} minute${mins === 1 ? '' : 's'}.` : '')
      + ' Tap Retry later, or add another free key (Gemini, Groq or OpenRouter, ideally from a different account) in Settings → AI Providers so I can switch to it automatically.');
  }
}

export class NoProviderError extends Error {
  constructor() { super('No AI provider is connected. Open Settings → AI Providers, add an API key and press Test.'); }
}

export type RoutedEvent = StreamEvent | { type: 'route'; providerId: string; providerKind: string; providerLabel: string; model: string } | { type: 'fallback'; from: string; reason: string }
  | { type: 'cost'; usd: number; model: string };

/** "limit: 0" means this key has no quota at all for the model (typical for Pro models on free Gemini keys). */
function quotaSeconds(e: ProviderError): number {
  if (/limit:\s*0\b/.test(e.message)) return 6 * 3600;
  const m = e.message.match(/retry(?:Delay)?[^0-9]{0,20}(\d+(?:\.\d+)?)s/i);
  return e.rateLimit?.retryAfterSec ?? (m ? Math.ceil(Number(m[1])) : 60);
}

/**
 * Streams from the first working provider; if a model fails before producing any output, tries the
 * provider's backup models (on quota/availability errors), then the next provider.
 * Records usage and rate-limit headers for every attempt.
 */
export async function* routeStream(userId: string, task: TaskKind, req: Omit<ChatRequest, 'model'>, attempted?: string[]): AsyncGenerator<RoutedEvent> {
  let list = await candidates(userId, task);
  if (!list.length) list = await restingCandidates(userId, task);
  if (!list.length) throw new NoProviderError();
  let lastErr: unknown;
  let everyFailureWasLimit = true;
  const budget = await budgetState(userId);
  let budgetBlocked = false;
  let tried = 0;
  for (const choice of list) {
    const p = choice.provider;
    // Budget mode: no paid calls once the monthly cap is reached; no premium models from 80% on.
    // (Everyday tasks already reach premium models last, see candidates().)
    if (budget.enabled && !isFree(p, choice.model)) {
      if (budget.over) { budgetBlocked = true; yield { type: 'fallback', from: `${p.label}/${choice.model}`, reason: 'monthly budget used up' }; continue; }
      if (isPremium(p, choice.model) && budget.warn) { budgetBlocked = true; yield { type: 'fallback', from: `${p.label}/${choice.model}`, reason: 'budget almost used up: premium model paused' }; continue; }
    }
    tried++;
    let all429 = true;
    let longest = 0;
    for (const model of choice.models) {
      if (modelCooling(p, model) && model !== choice.models[0]) continue; // e.g. same tier just ran out of quota
      if (task === 'vision' && lacksVision(p, model)) { yield { type: 'fallback', from: `${p.label}/${model}`, reason: 'model cannot see images' }; continue; }
      // Long chats: keep the newest messages that fit this model's context window.
      const fitted = fitToContext(req.messages, contextTokensOf(p.kind, model), req.maxTokens ?? 4096, req.system.length + JSON.stringify(req.tools ?? []).length);
      const callReq = { ...req, messages: fitted.messages, system: fitted.dropped ? `${req.system}\n\n[Note: ${fitted.dropped} older messages of this chat were left out to fit this model's memory. Ask the user if you need something from earlier.]` : req.system };
      // Budget mode: estimate the cost BEFORE a paid call and skip it if it would cross the monthly cap.
      if (budget.enabled && !isFree(p, model)) {
        const est = estimateChatUsd(p, model, requestChars(callReq), req.maxTokens ?? 4096);
        if (wouldExceed(budget, est)) { budgetBlocked = true; all429 = false; yield { type: 'fallback', from: `${p.label}/${model}`, reason: 'would go over the monthly budget' }; continue; }
      }
      attempted?.push(`${p.label}/${model}`);
      let produced = false;
      let input = 0, output = 0;
      try {
        yield { type: 'route', providerId: p.id, providerKind: p.kind, providerLabel: p.label, model };
        for await (const ev of adapterFor(p.kind).stream(connOf(p), { ...callReq, model })) {
          if (ev.type === 'ratelimit') { await saveRateLimit(p, ev.info); continue; }
          if (ev.type === 'usage') { input = ev.input; output = ev.output; continue; }
          if (ev.type === 'text' || ev.type === 'tool_call') produced = true;
          yield ev;
        }
        const usd = await recordUsage(userId, p, model, input, output, true);
        yield { type: 'cost', usd, model };
        return;
      } catch (e: any) {
        if (req.signal?.aborted) { await recordUsage(userId, p, model, input, output, true, 'stopped by user'); throw e; }
        lastErr = e;
        const msg = e?.message ?? String(e);
        await recordUsage(userId, p, model, input, output, false, msg);
        if (produced) throw e; // cannot transparently retry once the user has seen output
        yield { type: 'fallback', from: `${p.label}/${model}`, reason: msg.slice(0, 200) };
        if (!(e instanceof ProviderError) || e.status !== 429) everyFailureWasLimit = false;
        if (!(e instanceof ProviderError)) { all429 = false; break; }
        if (e.status === 401 || e.status === 403) { await markFailed(p, msg); all429 = false; break; }
        if (e.status === 429) { longest = Math.max(longest, coolAfterQuota(p, model, e)); continue; }
        all429 = false;
        if (e.status === 404 || (e.status ?? 0) >= 500) { if (e.status === 404) coolModel(p, model, 3600); continue; }
        break; // other errors (bad request etc.) are not fixed by another model
      }
    }
    // Every model of this key is out of quota: rest the whole provider so the next message goes elsewhere quickly.
    if (all429 && longest) await setCooldown(p, Math.min(longest, 3600));
  }
  if (budgetBlocked && (!tried || everyFailureWasLimit)) throw new BudgetError(budget);
  if (everyFailureWasLimit && list.length > 1) {
    const rows = (await listProviders(userId)).filter((p) => p.enabled && p.status === 'working' && p.cooldown_until);
    const next = rows.sort((a, b) => new Date(a.cooldown_until!).getTime() - new Date(b.cooldown_until!).getTime())[0];
    throw new AllLimitedError(list.length, next ? new Date(next.cooldown_until!) : null, next?.label ?? null);
  }
  throw lastErr instanceof Error ? lastErr : new Error('All providers failed');
}

export { PROVIDERS };
