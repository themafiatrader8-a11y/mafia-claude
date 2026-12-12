import { Router } from 'express';
import os from 'node:os';
import { z } from 'zod';
import { one, q } from '../db/pool.js';
import { encryptSecret, maskSecret, decryptSecret } from '../lib/crypto.js';
import { HttpError, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { budgetState } from '../providers/budget.js';
import { currentSubscription, entitled } from '../billing/store.js';
import { PROVIDERS } from '../providers/catalog.js';
import { getProvider, listProviders, type ProviderRow } from '../providers/store.js';
import { pickModel } from '../providers/router.js';
import { testProvider } from '../providers/tester.js';
import { CHATGPT_REDIRECT, finishSignIn, parseCreds, startSignIn } from '../providers/chatgpt.js';
import { assertPublicUrl } from '../lib/netguard.js';
import type { ProviderKind } from '../providers/types.js';
import { config } from '../config.js';

export const providersRouter = Router();
const Kind = z.enum(['anthropic', 'openai', 'gemini', 'groq', 'openai_compatible', 'ollama']);
const TASKS = ['general', 'coding', 'research', 'analysis', 'vision', 'quick'] as const;

function view(p: ProviderRow) {
  const { api_key_enc, user_id: _u, ...rest } = p;
  let keyMask: string | null = null;
  try { keyMask = p.kind === 'chatgpt' ? (api_key_enc ? 'signed in' : null) : maskSecret(decryptSecret(api_key_enc)); } catch { keyMask = 'unreadable'; }
  return { ...rest, keyMask, hasKey: !!api_key_enc, effectiveModels: Object.fromEntries(TASKS.map((t) => [t, pickModel(p, t)])) };
}

providersRouter.get('/catalog', (_req, res) => {
  res.json({ providers: Object.values(PROVIDERS).map(({ prefer: _p, ...m }) => m), tasks: TASKS });
});

providersRouter.get('/', async (req, res) => {
  res.json({ providers: (await listProviders(req.user!.id)).map(view) });
});

const Create = z.object({
  kind: Kind,
  label: z.string().trim().max(60).optional(),
  apiKey: z.string().trim().max(500).optional(),
  baseUrl: z.string().trim().url().max(300).optional().or(z.literal('')),
  priority: z.number().int().min(1).max(1000).optional(),
});

async function checkBaseUrl(kind: ProviderKind, url?: string) {
  if (!url) return;
  // Ollama / custom endpoints are commonly on localhost or a LAN; that is the user's own server config.
  if (kind === 'ollama' || kind === 'openai_compatible') return;
  if (!config.allowPrivateFetch) await assertPublicUrl(url);
}

providersRouter.post('/', async (req, res) => {
  const b = parse(Create, req.body);
  const meta = PROVIDERS[b.kind];
  if (meta.needsKey && !b.apiKey) throw new HttpError(400, `${meta.name} needs an API key`);
  if (b.kind === 'openai_compatible' && !b.baseUrl) throw new HttpError(400, 'Base URL is required for an OpenAI-compatible endpoint');
  await checkBaseUrl(b.kind, b.baseUrl || undefined);
  const count = (await one<{ n: number }>('SELECT count(*)::int AS n FROM providers WHERE user_id=$1', [req.user!.id]))!.n;
  if (count >= 20) throw new HttpError(400, 'Too many providers');
  const p = await one<ProviderRow>(`INSERT INTO providers(user_id, kind, label, base_url, api_key_enc, priority) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [req.user!.id, b.kind, b.label || meta.name, b.baseUrl || null, b.apiKey ? encryptSecret(b.apiKey) : null, b.priority ?? (count + 1) * 10]);
  await audit(req.user!.id, 'provider.add', { provider: p!.id, kind: b.kind }, req.ip);
  res.status(201).json({ provider: view(p!) });
});

const Update = z.object({
  label: z.string().trim().min(1).max(60).optional(),
  apiKey: z.string().trim().min(1).max(500).optional(),
  baseUrl: z.string().trim().url().max(300).optional().or(z.literal('')),
  priority: z.number().int().min(1).max(1000).optional(),
  enabled: z.boolean().optional(),
  defaultModel: z.string().max(200).nullable().optional(),
  taskModels: z.record(z.enum(TASKS), z.string().max(200)).optional(),
});

providersRouter.patch('/:id', async (req, res) => {
  const p = await getProvider(req.user!.id, req.params.id);
  if (!p) throw new HttpError(404, 'Provider not found');
  const b = parse(Update, req.body);
  await checkBaseUrl(p.kind, b.baseUrl || undefined);
  const resetStatus = b.apiKey !== undefined || b.baseUrl !== undefined;
  const u = await one<ProviderRow>(`UPDATE providers SET
      label=COALESCE($2,label), api_key_enc=COALESCE($3,api_key_enc), base_url=CASE WHEN $4::text IS NULL THEN base_url WHEN $4='' THEN NULL ELSE $4 END,
      priority=COALESCE($5,priority), enabled=COALESCE($6,enabled),
      default_model=CASE WHEN $7 THEN $8 ELSE default_model END, task_models=COALESCE($9,task_models),
      status=CASE WHEN $10 THEN 'not_tested' ELSE status END, cooldown_until=CASE WHEN $10 THEN NULL ELSE cooldown_until END
    WHERE id=$1 RETURNING *`,
    [p.id, b.label ?? null, b.apiKey ? encryptSecret(b.apiKey) : null, b.baseUrl ?? null, b.priority ?? null, b.enabled ?? null,
      b.defaultModel !== undefined, b.defaultModel ?? null, b.taskModels ? JSON.stringify(b.taskModels) : null, resetStatus]);
  await audit(req.user!.id, 'provider.update', { provider: p.id, fields: Object.keys(b).filter((k) => k !== 'apiKey').concat(b.apiKey ? ['apiKey'] : []) }, req.ip);
  // A new key or address is tested straight away, so chat can use it without another tap.
  if (resetStatus && u!.enabled) { const r = await testProvider(u!); return void res.json({ provider: view(r.provider), ok: r.ok, error: r.error }); }
  res.json({ provider: view(u!) });
});

providersRouter.delete('/:id', async (req, res) => {
  const p = await getProvider(req.user!.id, req.params.id);
  if (!p) throw new HttpError(404, 'Provider not found');
  await q('DELETE FROM providers WHERE id=$1', [p.id]);
  await audit(req.user!.id, 'provider.delete', { provider: p.id, kind: p.kind }, req.ip);
  res.json({ ok: true });
});

/** Connection test (see providers/tester.ts). */
providersRouter.post('/:id/test', async (req, res) => {
  const p = await getProvider(req.user!.id, req.params.id);
  if (!p) throw new HttpError(404, 'Provider not found');
  const r = await testProvider(p);
  await audit(req.user!.id, 'provider.test', { provider: p.id, ok: r.ok }, req.ip);
  res.json(r.ok ? { ok: true, reply: r.reply, provider: view(r.provider) } : { ok: false, error: r.error, provider: view(r.provider) });
});

/** Guesses the provider from the shape of a pasted key. */
export function detectKey(key: string): { kind: ProviderKind; baseUrl?: string; label?: string } | null {
  const k = key.trim();
  if (/^AIza[\w-]{20,}$/.test(k)) return { kind: 'gemini' };
  if (/^sk-ant-/.test(k)) return { kind: 'anthropic' };
  if (/^gsk_/.test(k)) return { kind: 'groq' };
  if (/^sk-or-/.test(k)) return { kind: 'openai_compatible', baseUrl: 'https://openrouter.ai/api/v1', label: 'OpenRouter' };
  if (/^sk-/.test(k)) return { kind: 'openai' };
  return null;
}

/** One-step setup: paste any key, the provider is detected, saved and tested. A key that is already saved is re-tested instead. */
providersRouter.post('/quick', async (req, res) => {
  const { apiKey } = parse(z.object({ apiKey: z.string().trim().min(8).max(500) }), req.body);
  const d = detectKey(apiKey);
  if (!d) throw new HttpError(400, 'Could not tell which service this key is for. Pick the provider below and paste it there.');
  const rows = await listProviders(req.user!.id);
  let p = rows.find((r) => r.kind === d.kind && (r.base_url ?? '') === (d.baseUrl ?? '') && decryptSafe(r.api_key_enc) === apiKey);
  if (!p) {
    if (rows.length >= 20) throw new HttpError(400, 'Too many providers');
    // Newest quick-setup key goes first, so the key the person just added is the one chat uses.
    const top = Math.min(...rows.map((r) => r.priority), 1000);
    p = (await one<ProviderRow>(`INSERT INTO providers(user_id, kind, label, base_url, api_key_enc, priority) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [req.user!.id, d.kind, numbered(d.label ?? PROVIDERS[d.kind].name, rows.map((r) => r.label)), d.baseUrl ?? null, encryptSecret(apiKey), Math.max(1, top - 1)]))!;
    await audit(req.user!.id, 'provider.add', { provider: p.id, kind: d.kind, quick: true }, req.ip);
  }
  const r = await testProvider(p);
  await audit(req.user!.id, 'provider.test', { provider: p.id, ok: r.ok }, req.ip);
  res.json({ ok: r.ok, error: r.error, detected: PROVIDERS[d.kind].name, provider: view(r.provider) });
});

/** "Google Gemini", "Google Gemini 2", … so several keys of one service are easy to tell apart. */
export function numbered(base: string, taken: string[]): string {
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) if (!taken.includes(`${base} ${n}`)) return `${base} ${n}`;
}

function decryptSafe(enc: string | null): string | null { try { return decryptSecret(enc); } catch { return null; } }

/** Step 1 of Sign in with ChatGPT: returns OpenAI's sign-in link. */
providersRouter.post('/chatgpt/start', async (req, res) => {
  const existing = (await listProviders(req.user!.id)).find((r) => r.kind === 'chatgpt');
  let clientId: string | undefined;
  if (existing) { try { clientId = parseCreds(decryptSecret(existing.api_key_enc)).clientId; } catch { /* sign in fresh */ } }
  const { url } = startSignIn(req.user!.id, clientId);
  res.json({ url, redirect: CHATGPT_REDIRECT });
});

/** Step 2: the pasted callback address is exchanged for tokens, saved encrypted, and tested. */
providersRouter.post('/chatgpt/finish', async (req, res) => {
  const { callbackUrl } = parse(z.object({ callbackUrl: z.string().trim().min(10).max(4000) }), req.body);
  let creds;
  try { creds = await finishSignIn(req.user!.id, callbackUrl); } catch (e: any) { throw new HttpError(400, e?.message ?? String(e)); }
  const rows = await listProviders(req.user!.id);
  const existing = rows.find((r) => r.kind === 'chatgpt');
  const label = creds.email ? `ChatGPT (${creds.email})` : 'ChatGPT account';
  const enc = encryptSecret(JSON.stringify(creds));
  const p = existing
    ? (await one<ProviderRow>(`UPDATE providers SET api_key_enc=$2, label=$3, status='not_tested', enabled=true, cooldown_until=NULL WHERE id=$1 RETURNING *`, [existing.id, enc, label]))!
    : (await one<ProviderRow>(`INSERT INTO providers(user_id, kind, label, api_key_enc, priority) VALUES ($1,'chatgpt',$2,$3,$4) RETURNING *`,
        [req.user!.id, label, enc, Math.max(1, Math.min(...rows.map((r) => r.priority), 1000) - 1)]))!;
  await audit(req.user!.id, 'provider.signin', { provider: p.id, kind: 'chatgpt' }, req.ip);
  const r = await testProvider(p);
  res.json({ ok: r.ok, error: r.error, provider: view(r.provider) });
});

/** Real usage numbers from this server's own records (no estimates). */
providersRouter.get('/usage/summary', async (req, res) => {
  const rows = await q(`SELECT provider_kind, model, count(*)::int AS requests, sum(input_tokens)::int AS input_tokens, sum(output_tokens)::int AS output_tokens,
      sum(CASE WHEN ok THEN 0 ELSE 1 END)::int AS failures, max(created_at) AS last_used, sum(cost_usd)::float8 AS cost_usd
    FROM usage_events WHERE user_id=$1 AND created_at > now() - interval '30 days' GROUP BY provider_kind, model ORDER BY requests DESC`, [req.user!.id]);
  res.json({ since: '30 days', usage: rows });
});

/** Budget mode status: estimated spend this month vs the cap. */
providersRouter.get('/budget', async (req, res) => {
  const b = await budgetState(req.user!.id);
  const paid = (await listProviders(req.user!.id)).some((p) => p.enabled && p.status === 'working' && !['gemini', 'groq', 'ollama', 'chatgpt'].includes(p.kind));
  const sub = await currentSubscription(req.user!.id);
  // The ₹159 subscription is the app's own billing: shown as the source of the monthly budget, it does not pay any AI provider.
  const subscription = sub && entitled(sub) ? { provider: sub.provider, amountInr: sub.amount_inr, renewsOn: sub.current_period_end, cancelAtPeriodEnd: sub.cancel_at_period_end } : null;
  res.json({ ...b, hasPaidProvider: paid, subscription });
});

/** Local machine info for deciding which local models can run. */
providersRouter.get('/local/hardware', (_req, res) => {
  const totalGb = os.totalmem() / 1024 ** 3;
  res.json({
    cpu: os.cpus()[0]?.model ?? 'unknown', cores: os.cpus().length, totalMemoryGb: +totalGb.toFixed(1), freeMemoryGb: +(os.freemem() / 1024 ** 3).toFixed(1),
    platform: `${os.platform()} ${os.arch()}`,
    guidance: totalGb >= 32 ? 'Enough RAM for ~14B-parameter models (4-bit) on CPU; larger models need a GPU.'
      : totalGb >= 16 ? 'Suitable for ~7–8B-parameter models (4-bit). Larger models will be slow or fail.'
      : totalGb >= 8 ? 'Suitable for small models (1–4B parameters, 4-bit).' : 'Low memory: only very small models (≤1.5B) are realistic.',
    note: 'This is the machine running the MAFIA CLAUDE server, which is where Ollama must run.',
  });
});
