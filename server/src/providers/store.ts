import { q, one } from '../db/pool.js';
import { decryptSecret } from '../lib/crypto.js';
import { PROVIDERS } from './catalog.js';
import { costUsd } from './budget.js';
import type { ModelInfo, ProviderConn, ProviderKind, RateLimitInfo } from './types.js';

export interface ProviderRow {
  id: string; user_id: string; kind: ProviderKind; label: string; base_url: string | null; api_key_enc: string | null;
  models: ModelInfo[]; default_model: string | null; task_models: Record<string, string>; priority: number; enabled: boolean;
  status: 'not_tested' | 'working' | 'failed'; status_detail: string | null; last_tested_at: string | null;
  rate_limit: RateLimitInfo & { updatedAt?: string }; cooldown_until: string | null; created_at: string;
}

export function connOf(row: ProviderRow): ProviderConn {
  const base = (row.base_url || PROVIDERS[row.kind].defaultBaseUrl).replace(/\/+$/, '');
  return { kind: row.kind, baseUrl: base, apiKey: decryptSecret(row.api_key_enc), providerId: row.id };
}

export async function listProviders(userId: string): Promise<ProviderRow[]> {
  return q<ProviderRow>('SELECT * FROM providers WHERE user_id=$1 ORDER BY priority ASC, created_at ASC', [userId]);
}

export async function getProvider(userId: string, id: string): Promise<ProviderRow | undefined> {
  return one<ProviderRow>('SELECT * FROM providers WHERE user_id=$1 AND id=$2', [userId, id]);
}

/** Records one attempt with its estimated cost (USD); returns that cost. */
export async function recordUsage(userId: string, p: ProviderRow, model: string, input: number, output: number, ok: boolean, error?: string): Promise<number> {
  const cost = costUsd(p, model, input, output);
  await q('INSERT INTO usage_events(user_id, provider_id, provider_kind, model, input_tokens, output_tokens, ok, error, cost_usd) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [userId, p.id, p.kind, model, input, output, ok, error?.slice(0, 500) ?? null, cost]);
  return cost;
}

export async function saveRateLimit(p: ProviderRow, info: RateLimitInfo): Promise<void> {
  await q('UPDATE providers SET rate_limit=$2 WHERE id=$1', [p.id, JSON.stringify({ ...info, updatedAt: new Date().toISOString() })]);
}

export async function setCooldown(p: ProviderRow, seconds: number): Promise<void> {
  await q(`UPDATE providers SET cooldown_until = now() + ($2 || ' seconds')::interval WHERE id=$1`, [p.id, String(Math.max(5, Math.min(seconds, 3600)))]);
}

export async function markFailed(p: ProviderRow, detail: string): Promise<void> {
  await q(`UPDATE providers SET status='failed', status_detail=$2 WHERE id=$1`, [p.id, detail.slice(0, 500)]);
}
