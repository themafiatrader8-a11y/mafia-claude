import { Router } from 'express';
import os from 'node:os';
import { z } from 'zod';
import { one, q } from '../db/pool.js';
import { encryptSecret, maskSecret, decryptSecret } from '../lib/crypto.js';
import { HttpError, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { adapterFor, PROVIDERS } from '../providers/catalog.js';
import { connOf, getProvider, listProviders, type ProviderRow } from '../providers/store.js';
import { NON_CHAT, clearModelCooldowns, coolAfterQuota, modelsToTry, pickModel } from '../providers/router.js';
import { ProviderError } from '../providers/types.js';
import { friendlyProviderError } from '../providers/errors.js';
import { assertPublicUrl } from '../lib/netguard.js';
import type { ProviderKind } from '../providers/types.js';
import { config } from '../config.js';

export const providersRouter = Router();
const Kind = z.enum(['anthropic', 'openai', 'gemini', 'groq', 'openai_compatible', 'ollama']);
const TASKS = ['general', 'coding', 'research', 'analysis', 'vision', 'quick'] as const;

function view(p: ProviderRow) {
  const { api_key_enc, user_id: _u, ...rest } = p;
  let keyMask: string | null = null;
  try { keyMask = maskSecret(decryptSecret(api_key_enc)); } catch { keyMask = 'unreadable'; }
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
  res.json({ provider: view(u!) });
});

providersRouter.delete('/:id', async (req, res) => {
  const p = await getProvider(req.user!.id, req.params.id);
  if (!p) throw new HttpError(404, 'Provider not found');
  await q('DELETE FROM providers WHERE id=$1', [p.id]);
  await audit(req.user!.id, 'provider.delete', { provider: p.id, kind: p.kind }, req.ip);
  res.json({ ok: true });
});

/**
 * Connection test: lists models, then sends a tiny real chat request ("reply OK").
 * A provider is only marked Working when both succeed.
 */
providersRouter.post('/:id/test', async (req, res) => {
  const p = await getProvider(req.user!.id, req.params.id);
  if (!p) throw new HttpError(404, 'Provider not found');
  const conn = connOf(p);
  const adapter = adapterFor(p.kind);
  const signal = AbortSignal.timeout(30_000);
  const started = Date.now();
  try {
    const models = await adapter.listModels(conn, signal);
    if (!models.length) throw new Error('No models available on this account/server');
    const withModels = { ...p, models } as ProviderRow;
    clearModelCooldowns(p.id);
    // Test the model that chat will really use; if it is out of quota, try the backups chat would fall back to.
    const tryList = modelsToTry(withModels, 'general');
    if (!tryList.length) tryList.push((models.find((m) => !NON_CHAT.test(m.id)) ?? models[0]).id);
    let reply = '';
    let model = '';
    const skipped: string[] = [];
    let lastErr: any;
    for (const m of tryList) {
      try {
        reply = '';
        for await (const ev of adapter.stream(conn, { model: m, system: 'Connection test.', messages: [{ role: 'user', parts: [{ type: 'text', text: 'Reply with the single word OK.' }] }], tools: [], maxTokens: 64, signal })) {
          if (ev.type === 'text') reply += ev.delta;
        }
        model = m;
        break;
      } catch (e: any) {
        lastErr = e;
        if (e instanceof ProviderError && (e.status === 429 || e.status === 404 || (e.status ?? 0) >= 500)) {
          skipped.push(`${m} (${e.status === 429 ? 'no quota' : e.status === 404 ? 'not available' : 'error'})`);
          if (e.status === 429) coolAfterQuota(withModels, m, e);
          continue;
        }
        throw e;
      }
    }
    if (!model) throw lastErr ?? new Error('No model answered');
    const detail = `OK · ${models.length} models · chat uses ${model} (${Date.now() - started} ms)${skipped.length ? ` · skipped ${skipped.join(', ')}` : ''}`;
    const u = await one<ProviderRow>(`UPDATE providers SET status='working', status_detail=$2, models=$3, last_tested_at=now(), cooldown_until=NULL WHERE id=$1 RETURNING *`,
      [p.id, detail, JSON.stringify(models.slice(0, 300))]);
    await audit(req.user!.id, 'provider.test', { provider: p.id, ok: true }, req.ip);
    res.json({ ok: true, reply: reply.slice(0, 200), provider: view(u!) });
  } catch (e: any) {
    const msg = (e?.name === 'TimeoutError' ? 'Timed out after 30 s' : e instanceof ProviderError ? friendlyProviderError(e) : String(e?.cause?.code ? `${e.message} (${e.cause.code})` : e?.message ?? e)).slice(0, 400);
    const u = await one<ProviderRow>(`UPDATE providers SET status='failed', status_detail=$2, last_tested_at=now() WHERE id=$1 RETURNING *`, [p.id, msg]);
    await audit(req.user!.id, 'provider.test', { provider: p.id, ok: false }, req.ip);
    res.json({ ok: false, error: msg, provider: view(u!) });
  }
});

/** Real usage numbers from this server's own records (no estimates). */
providersRouter.get('/usage/summary', async (req, res) => {
  const rows = await q(`SELECT provider_kind, model, count(*)::int AS requests, sum(input_tokens)::int AS input_tokens, sum(output_tokens)::int AS output_tokens,
      sum(CASE WHEN ok THEN 0 ELSE 1 END)::int AS failures, max(created_at) AS last_used
    FROM usage_events WHERE user_id=$1 AND created_at > now() - interval '30 days' GROUP BY provider_kind, model ORDER BY requests DESC`, [req.user!.id]);
  res.json({ since: '30 days', usage: rows });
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
