import { one, q } from '../db/pool.js';

/**
 * Long-running tasks. Every answer to a user message is a task. The chat messages themselves are the
 * checkpoint (each model step and tool result is saved as soon as it finishes), so resuming means
 * running the brain again on the saved history: finished steps are never redone.
 *
 * status: running · waiting (needs the user's approval) · queued (auto retry at next_retry_at) ·
 *         interrupted (server restarted mid-task; resumed automatically) · done · failed · stopped ·
 *         cancelled · superseded (the user sent a newer message)
 */
export interface TaskRow {
  id: string; user_id: string; chat_id: string; user_message_id: string; status: string; steps: number; segments: number;
  attempts: number; plan: PlanStep[]; checkpoint_seq: string | null; next_retry_at: string | null; last_error: string | null;
  created_at: string; updated_at: string;
}
export interface PlanStep { title: string; status: 'pending' | 'in_progress' | 'done' | 'failed' }

/** Automatic retries before a task is marked failed (manual Retry is always possible). */
export const MAX_AUTO_ATTEMPTS = Number(process.env.TASK_MAX_RETRIES ?? 6);
/** Total model steps a task may take across automatic continuations. */
export const MAX_TASK_STEPS = Number(process.env.MAX_TASK_STEPS ?? 100);
const BACKOFF_MIN = [1, 2, 5, 10, 20, 30];

export function backoffMs(attempt: number): number {
  return BACKOFF_MIN[Math.min(attempt, BACKOFF_MIN.length - 1)] * 60_000;
}

export async function latestTask(userId: string, chatId: string): Promise<TaskRow | undefined> {
  return one<TaskRow>('SELECT * FROM tasks WHERE user_id=$1 AND chat_id=$2 ORDER BY created_at DESC LIMIT 1', [userId, chatId]);
}

/**
 * The task for answering `userMessageId`: reuses it when resuming (same message), otherwise starts a new one and
 * retires older unfinished tasks of the chat. A manual action (send, Retry, approve) resets the retry counter.
 */
export async function ensureTask(userId: string, chatId: string, userMessageId: string, auto: boolean): Promise<TaskRow> {
  const t = await latestTask(userId, chatId);
  if (t && t.user_message_id === userMessageId && !['done', 'cancelled', 'superseded'].includes(t.status)) {
    return (await one<TaskRow>(`UPDATE tasks SET status='running', next_retry_at=NULL, attempts = CASE WHEN $2 THEN attempts ELSE 0 END, updated_at=now() WHERE id=$1 RETURNING *`, [t.id, auto]))!;
  }
  await q(`UPDATE tasks SET status='superseded', updated_at=now() WHERE chat_id=$1 AND status IN ('running','waiting','queued','interrupted')`, [chatId]);
  return (await one<TaskRow>('INSERT INTO tasks(user_id, chat_id, user_message_id) VALUES ($1,$2,$3) RETURNING *', [userId, chatId, userMessageId]))!;
}

/** Saves progress after a step: step count and the newest saved message (the checkpoint). */
export async function checkpoint(taskId: string, chatId: string): Promise<void> {
  await q(`UPDATE tasks SET steps = steps + 1, checkpoint_seq = (SELECT max(seq) FROM messages WHERE chat_id=$2), updated_at=now() WHERE id=$1`, [taskId, chatId]);
}

export async function savePlan(taskId: string, plan: PlanStep[]): Promise<void> {
  await q('UPDATE tasks SET plan=$2, updated_at=now() WHERE id=$1', [taskId, JSON.stringify(plan)]);
}

export async function finishTask(taskId: string, status: string, extra: { error?: string; retryAt?: Date | null; newSegment?: boolean } = {}): Promise<TaskRow | undefined> {
  return one<TaskRow>(`UPDATE tasks SET status=$2, last_error=COALESCE($3, last_error), next_retry_at=$4, segments = segments + CASE WHEN $5 THEN 1 ELSE 0 END, updated_at=now() WHERE id=$1 RETURNING *`,
    [taskId, status, extra.error?.slice(0, 500) ?? null, extra.retryAt ?? null, !!extra.newSegment]);
}

/** After a restart: tasks that were running can't continue in this process; mark them for automatic resume. */
export async function markInterrupted(): Promise<number> {
  const r = await q(`UPDATE tasks SET status='interrupted', next_retry_at=now(), updated_at=now() WHERE status='running' RETURNING id`);
  return r.length;
}

/** Atomically claims due tasks (queued past their retry time, or interrupted) so each is resumed once. */
export async function claimDue(limit = 5): Promise<TaskRow[]> {
  return q<TaskRow>(`UPDATE tasks SET status='running', attempts = attempts + 1, updated_at=now()
    WHERE id IN (SELECT id FROM tasks WHERE status IN ('queued','interrupted') AND (next_retry_at IS NULL OR next_retry_at <= now()) AND attempts < $1
                 ORDER BY next_retry_at NULLS FIRST LIMIT $2 FOR UPDATE SKIP LOCKED)
    RETURNING *`, [MAX_AUTO_ATTEMPTS, limit]);
}

/** Before resuming: drop the failed/cut-off reply at the end of the chat so the brain continues from the last good step. */
export async function trimFailedTail(chatId: string): Promise<void> {
  await q(`DELETE FROM messages WHERE chat_id=$1 AND role='assistant' AND status IN ('error','streaming')
    AND seq > COALESCE((SELECT max(seq) FROM messages WHERE chat_id=$1 AND NOT (role='assistant' AND status IN ('error','streaming'))), 0)`, [chatId]);
}

export function publicTask(t: TaskRow | undefined | null) {
  if (!t) return null;
  return { id: t.id, status: t.status, steps: t.steps, segments: t.segments, attempts: t.attempts, maxAttempts: MAX_AUTO_ATTEMPTS, plan: t.plan,
    nextRetryAt: t.next_retry_at, lastError: t.last_error, updatedAt: t.updated_at, userMessageId: t.user_message_id };
}
