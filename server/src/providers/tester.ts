import { one } from '../db/pool.js';
import { adapterFor } from './catalog.js';
import { friendlyProviderError } from './errors.js';
import { NON_CHAT, clearModelCooldowns, coolAfterQuota, modelsToTry } from './router.js';
import { connOf, type ProviderRow } from './store.js';
import { ProviderError } from './types.js';

export interface TestResult { ok: boolean; reply?: string; error?: string; provider: ProviderRow }

/** Untested providers, and ones that failed over 5 minutes ago for a reason other than a rejected key, get tested before chat. */
export function needsAutoTest(p: ProviderRow): boolean {
  if (!p.enabled) return false;
  if (p.status === 'not_tested') return true;
  if (p.status !== 'failed') return false;
  if (/rejected|not signed in|sign-in expired|not eligible|cannot share/i.test(p.status_detail ?? '')) return false;
  return !p.last_tested_at || Date.now() - new Date(p.last_tested_at).getTime() > 5 * 60_000;
}

/**
 * Connection test: lists models, then sends a tiny real chat request ("reply OK") to the model chat will use,
 * falling back to the same backups chat would use. A provider is only marked Working when a model answers.
 */
export async function testProvider(p: ProviderRow): Promise<TestResult> {
  const conn = connOf(p);
  const adapter = adapterFor(p.kind);
  const signal = AbortSignal.timeout(30_000);
  const started = Date.now();
  try {
    const models = await adapter.listModels(conn, signal);
    if (!models.length) throw new Error('No models available on this account/server');
    const withModels = { ...p, models } as ProviderRow;
    clearModelCooldowns(p.id);
    // If the user pinned a model that no longer exists, fall back to automatic choice for the test.
    const ids = new Set(models.map((m) => m.id));
    if (withModels.default_model && !ids.has(withModels.default_model)) withModels.default_model = null;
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
    const u = await one<ProviderRow>(`UPDATE providers SET status='working', status_detail=$2, models=$3, last_tested_at=now(), cooldown_until=NULL,
        default_model=CASE WHEN default_model IS NOT NULL AND NOT ($3::jsonb @> jsonb_build_array(jsonb_build_object('id', default_model))) THEN NULL ELSE default_model END
      WHERE id=$1 RETURNING *`,
      [p.id, detail, JSON.stringify(models.slice(0, 300))]);
    return { ok: true, reply: reply.slice(0, 200), provider: u! };
  } catch (e: any) {
    const msg = (e?.name === 'TimeoutError' ? 'Timed out after 30 s' : e instanceof ProviderError ? friendlyProviderError(e) : String(e?.cause?.code ? `${e.message} (${e.cause.code})` : e?.message ?? e)).slice(0, 400);
    const u = await one<ProviderRow>(`UPDATE providers SET status='failed', status_detail=$2, last_tested_at=now() WHERE id=$1 RETURNING *`, [p.id, msg]);
    return { ok: false, error: msg, provider: u! };
  }
}
