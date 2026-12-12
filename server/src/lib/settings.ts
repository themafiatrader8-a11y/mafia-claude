import { one, q } from '../db/pool.js';
import { decryptSecret, encryptSecret } from './crypto.js';

export interface UserSettings {
  /** provider unset = free search (DuckDuckGo + Wikipedia); 'off' = no web search. */
  search?: { provider?: 'free' | 'duckduckgo' | 'wikipedia' | 'tavily' | 'brave' | 'searxng' | 'off' | null; baseUrl?: string };
  /** Per-tool override: auto = run without asking, confirm = ask first, off = never use. */
  permissions?: Record<string, 'auto' | 'confirm' | 'off'>;
  /** preferFree (default on): try free/local providers and :free models before paid ones. */
  routing?: { fallback?: boolean; preferLocal?: boolean; preferFree?: boolean };
  memoryEnabled?: boolean;
  /** Budget mode for pay-per-use keys: monthly cap in INR (default 159), USD→INR rate for estimates. */
  budget?: { enabled?: boolean; monthlyInr?: number; usdInr?: number };
}

export async function getSettings(userId: string): Promise<{ data: UserSettings; secrets: Record<string, string> }> {
  const row = await one<{ data: UserSettings; secrets: string | null }>('SELECT data, secrets FROM user_settings WHERE user_id=$1', [userId]);
  let secrets: Record<string, string> = {};
  if (row?.secrets) { try { secrets = JSON.parse(decryptSecret(row.secrets) ?? '{}'); } catch { secrets = {}; } }
  return { data: row?.data ?? {}, secrets };
}

export async function saveSettings(userId: string, data: UserSettings, secrets?: Record<string, string>): Promise<void> {
  const enc = secrets ? encryptSecret(JSON.stringify(secrets)) : undefined;
  await q(`INSERT INTO user_settings(user_id, data, secrets) VALUES ($1,$2,$3)
           ON CONFLICT (user_id) DO UPDATE SET data=$2, secrets=COALESCE($3, user_settings.secrets), updated_at=now()`,
    [userId, JSON.stringify(data), enc ?? null]);
}
