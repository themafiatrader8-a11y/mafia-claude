import { Router, type Response } from 'express';
import { z } from 'zod';
import { one, q } from '../db/pool.js';
import { HttpError, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { getFile } from '../lib/storage.js';
import { chatMessages, isRunning, stopChat, type BrainEvent } from '../brain/orchestrator.js';
import { activeRun, failStaleReplies, follow, resumeTask, startRun } from '../brain/runs.js';
import { latestTask, publicTask } from '../brain/tasks.js';

export const chatsRouter = Router();
const Uuid = z.string().uuid();

async function ownChat(userId: string, id: string) {
  if (!Uuid.safeParse(id).success) throw new HttpError(404, 'Chat not found');
  const c = await one('SELECT * FROM chats WHERE id=$1 AND user_id=$2', [id, userId]);
  if (!c) throw new HttpError(404, 'Chat not found');
  return c;
}

chatsRouter.get('/', async (req, res) => {
  const { search, project } = req.query as Record<string, string | undefined>;
  const params: unknown[] = [req.user!.id];
  let where = 'c.user_id=$1';
  if (project && Uuid.safeParse(project).success) { params.push(project); where += ` AND c.project_id=$${params.length}`; }
  if (search && search.trim()) {
    params.push(search.trim().slice(0, 200));
    const i = params.length;
    where += ` AND (c.title ILIKE '%' || $${i} || '%' OR EXISTS (SELECT 1 FROM messages m WHERE m.chat_id=c.id AND m.search_text ILIKE '%' || $${i} || '%'))`;
  }
  const rows = await q(`SELECT c.id, c.title, c.project_id, c.created_at, c.updated_at FROM chats c WHERE ${where} ORDER BY c.updated_at DESC LIMIT 200`, params);
  res.json({ chats: rows });
});

chatsRouter.post('/', async (req, res) => {
  const body = parse(z.object({ projectId: Uuid.nullable().optional(), title: z.string().max(120).optional() }), req.body ?? {});
  if (body.projectId && !(await one('SELECT 1 FROM projects WHERE id=$1 AND user_id=$2', [body.projectId, req.user!.id]))) throw new HttpError(404, 'Project not found');
  const c = await one('INSERT INTO chats(user_id, project_id, title) VALUES ($1,$2,$3) RETURNING *', [req.user!.id, body.projectId ?? null, body.title ?? 'New chat']);
  res.status(201).json({ chat: c });
});

chatsRouter.get('/:id', async (req, res) => {
  const chat = await ownChat(req.user!.id, req.params.id);
  const running = isRunning(chat.id);
  if (!running) await failStaleReplies(chat.id);
  res.json({ chat, messages: await chatMessages(chat.id), running, events: activeRun(chat.id, req.user!.id)?.events.length ?? 0, task: publicTask(await latestTask(req.user!.id, chat.id)) });
});

/** Re-attach to a reply that is still running (or just finished): replays events from ?from=N, then follows live. */
chatsRouter.get('/:id/stream', async (req, res) => {
  const chat = await ownChat(req.user!.id, req.params.id);
  const run = activeRun(chat.id, req.user!.id);
  if (!run) throw new HttpError(404, 'Nothing is running in this chat', 'not_running');
  const from = Math.max(0, Number(req.query.from ?? 0) || 0);
  await pipe(res, run, from);
});

chatsRouter.patch('/:id', async (req, res) => {
  const chat = await ownChat(req.user!.id, req.params.id);
  const body = parse(z.object({ title: z.string().trim().min(1).max(120).optional(), projectId: Uuid.nullable().optional() }), req.body);
  if (body.projectId && !(await one('SELECT 1 FROM projects WHERE id=$1 AND user_id=$2', [body.projectId, req.user!.id]))) throw new HttpError(404, 'Project not found');
  const c = await one(`UPDATE chats SET title=COALESCE($2,title), project_id=CASE WHEN $4 THEN $3::uuid ELSE project_id END WHERE id=$1 RETURNING *`,
    [chat.id, body.title ?? null, body.projectId ?? null, body.projectId !== undefined]);
  res.json({ chat: c });
});

chatsRouter.delete('/:id', async (req, res) => {
  const chat = await ownChat(req.user!.id, req.params.id);
  stopChat(chat.id);
  await q('DELETE FROM chats WHERE id=$1', [chat.id]);
  await audit(req.user!.id, 'chat.delete', { chat: chat.id }, req.ip);
  res.json({ ok: true });
});

/** Server-sent events over a POST response. */
function sse(res: Response) {
  res.status(200).set({ 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  res.flushHeaders();
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  return {
    emit: (e: BrainEvent) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(e)}\n\n`); },
    end: () => { clearInterval(ping); if (!res.writableEnded) res.end(); },
  };
}

/** Starts the reply in the background and streams it. Closing the connection does NOT stop the reply (use /stop). */
async function stream(req: any, res: Response, chatId: string, decision?: { callId: string; approve: boolean }) {
  const run = startRun(req.user.id, chatId, decision);
  await pipe(res, run, 0);
}

async function pipe(res: Response, run: ReturnType<typeof startRun>, from: number) {
  const s = sse(res);
  const closed = new Promise<void>((r) => res.on('close', () => r()));
  try { await follow(run, from, (e) => s.emit(e), closed); } finally { s.end(); }
}

const SendBody = z.object({
  text: z.string().max(100_000).default(''),
  attachments: z.array(Uuid).max(10).default([]),
});

chatsRouter.post('/:id/messages', async (req, res) => {
  const chat = await ownChat(req.user!.id, req.params.id);
  const body = parse(SendBody, req.body);
  if (!body.text.trim() && !body.attachments.length) throw new HttpError(400, 'Message is empty');
  if (isRunning(chat.id)) throw new HttpError(409, 'Still answering the previous message. Stop it first.');
  const atts = [];
  for (const id of body.attachments) {
    const f = await getFile(req.user!.id, id);
    if (!f) throw new HttpError(404, 'Attachment not found');
    atts.push({ id: f.id, name: f.name, mime: f.mime, size: f.size });
  }
  await q(`INSERT INTO messages(chat_id, user_id, role, content, search_text) VALUES ($1,$2,'user',$3,$4)`,
    [chat.id, req.user!.id, JSON.stringify({ text: body.text, attachments: atts }), body.text.slice(0, 20000)]);
  if (chat.title === 'New chat') {
    const t = (body.text.trim() || atts[0]?.name || 'New chat').replace(/\s+/g, ' ').slice(0, 60);
    await q('UPDATE chats SET title=$2 WHERE id=$1', [chat.id, t]);
  }
  await q('UPDATE chats SET updated_at=now() WHERE id=$1', [chat.id]);
  await stream(req, res, chat.id);
});

/** Regenerate: drop everything after the last user message and answer again. */
chatsRouter.post('/:id/regenerate', async (req, res) => {
  const chat = await ownChat(req.user!.id, req.params.id);
  if (isRunning(chat.id)) throw new HttpError(409, 'Still answering');
  const lastUser = await one(`SELECT seq FROM messages WHERE chat_id=$1 AND role='user' ORDER BY seq DESC LIMIT 1`, [chat.id]);
  if (!lastUser) throw new HttpError(400, 'Nothing to regenerate');
  await q('DELETE FROM messages WHERE chat_id=$1 AND seq > $2', [chat.id, lastUser.seq]);
  await stream(req, res, chat.id);
});

/** Edit a user message and resend: later messages are removed. */
chatsRouter.post('/:id/messages/:mid/edit', async (req, res) => {
  const chat = await ownChat(req.user!.id, req.params.id);
  if (isRunning(chat.id)) throw new HttpError(409, 'Still answering');
  const body = parse(z.object({ text: z.string().min(1).max(100_000) }), req.body);
  const m = await one(`SELECT * FROM messages WHERE id=$1 AND chat_id=$2 AND role='user'`, [req.params.mid, chat.id]);
  if (!m) throw new HttpError(404, 'Message not found');
  await q('UPDATE messages SET content = content || $2, search_text=$3 WHERE id=$1', [m.id, JSON.stringify({ text: body.text, edited: true }), body.text.slice(0, 20000)]);
  await q('DELETE FROM messages WHERE chat_id=$1 AND seq > $2', [chat.id, m.seq]);
  await stream(req, res, chat.id);
});

chatsRouter.post('/:id/stop', async (req, res) => {
  const chat = await ownChat(req.user!.id, req.params.id);
  res.json({ stopped: stopChat(chat.id) });
});

/** Approve or decline a tool call that needs confirmation, then continue. */
chatsRouter.post('/:id/decision', async (req, res) => {
  const chat = await ownChat(req.user!.id, req.params.id);
  const body = parse(z.object({ callId: z.string().min(1).max(200), approve: z.boolean() }), req.body);
  const pending = await one(`SELECT id FROM messages WHERE chat_id=$1 AND role='assistant' AND status='awaiting_confirmation' AND meta->>'pendingCallId' = $2`, [chat.id, body.callId]);
  if (isRunning(chat.id)) throw new HttpError(409, 'Still answering');
  if (!pending) throw new HttpError(409, 'Nothing is waiting for this approval');
  await stream(req, res, chat.id, body);
});

/** Long-task status of the chat's latest message. */
chatsRouter.get('/:id/task', async (req, res) => {
  const chat = await ownChat(req.user!.id, req.params.id);
  res.json({ task: publicTask(await latestTask(req.user!.id, chat.id)), running: isRunning(chat.id) });
});

/** Resume a queued, interrupted, failed or stopped task now, from its last saved step. */
chatsRouter.post('/:id/task/resume', async (req, res) => {
  const chat = await ownChat(req.user!.id, req.params.id);
  const t = await latestTask(req.user!.id, chat.id);
  if (!t || !['queued', 'interrupted', 'failed', 'stopped'].includes(t.status)) throw new HttpError(409, 'Nothing to resume');
  const run = await resumeTask(req.user!.id, chat.id, false);
  if (!run) throw new HttpError(409, 'Still answering');
  await audit(req.user!.id, 'task.resume', { task: t.id, manual: true }, req.ip);
  await pipe(res, run, 0);
});

/** Cancel automatic retries of a queued/interrupted task. */
chatsRouter.post('/:id/task/cancel', async (req, res) => {
  const chat = await ownChat(req.user!.id, req.params.id);
  const t = await one(`UPDATE tasks SET status='cancelled', next_retry_at=NULL, updated_at=now() WHERE id=(SELECT id FROM tasks WHERE chat_id=$1 AND user_id=$2 ORDER BY created_at DESC LIMIT 1) AND status IN ('queued','interrupted') RETURNING *`, [chat.id, req.user!.id]);
  res.json({ task: publicTask(t as any) });
});
