import { q } from '../db/pool.js';

export async function audit(userId: string | null, action: string, detail: Record<string, unknown> = {}, ip?: string): Promise<void> {
  try {
    await q('INSERT INTO audit_log(user_id, action, detail, ip) VALUES ($1,$2,$3,$4)', [userId, action, JSON.stringify(detail), ip ?? null]);
  } catch (e) {
    console.error('audit failed', e);
  }
}
