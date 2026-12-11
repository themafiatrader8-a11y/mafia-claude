import { q } from '../db/pool.js';

export interface MemoryRow { id: string; project_id: string | null; content: string; created_at: string; updated_at: string }

/** Relevant memories: full-text matches first, then most recent; global + current project only. */
export async function relevantMemories(userId: string, projectId: string | null, text: string, limit = 12): Promise<MemoryRow[]> {
  return q<MemoryRow>(
    `SELECT id, project_id, content, created_at, updated_at FROM memories
     WHERE user_id=$1 AND (project_id IS NULL OR project_id=$2)
     ORDER BY ts_rank(to_tsvector('simple', content), plainto_tsquery('simple', $3)) DESC, updated_at DESC
     LIMIT $4`, [userId, projectId, text.slice(0, 500), limit]);
}

export async function addMemory(userId: string, projectId: string | null, content: string): Promise<MemoryRow> {
  const rows = await q<MemoryRow>('INSERT INTO memories(user_id, project_id, content) VALUES ($1,$2,$3) RETURNING *', [userId, projectId, content.slice(0, 2000)]);
  return rows[0];
}
