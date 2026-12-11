import { Router } from 'express';
import { z } from 'zod';
import { one, q } from '../db/pool.js';
import { HttpError, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';

export const projectsRouter = Router();
const Uuid = z.string().uuid();

async function own(userId: string, id: string) {
  if (!Uuid.safeParse(id).success) throw new HttpError(404, 'Project not found');
  const p = await one('SELECT * FROM projects WHERE id=$1 AND user_id=$2', [id, userId]);
  if (!p) throw new HttpError(404, 'Project not found');
  return p;
}

projectsRouter.get('/', async (req, res) => {
  res.json({ projects: await q(`SELECT p.*, (SELECT count(*)::int FROM chats c WHERE c.project_id=p.id) AS chat_count,
    (SELECT count(*)::int FROM files f WHERE f.project_id=p.id) AS file_count FROM projects p WHERE p.user_id=$1 ORDER BY p.updated_at DESC`, [req.user!.id]) });
});

projectsRouter.post('/', async (req, res) => {
  const b = parse(z.object({ name: z.string().trim().min(1).max(100), instructions: z.string().max(20000).default('') }), req.body);
  res.status(201).json({ project: await one('INSERT INTO projects(user_id, name, instructions) VALUES ($1,$2,$3) RETURNING *', [req.user!.id, b.name, b.instructions]) });
});

projectsRouter.get('/:id', async (req, res) => {
  const p = await own(req.user!.id, req.params.id);
  const chats = await q('SELECT id, title, updated_at FROM chats WHERE project_id=$1 AND user_id=$2 ORDER BY updated_at DESC', [p.id, req.user!.id]);
  const files = await q('SELECT id, name, mime, size, source, parse_status, created_at FROM files WHERE project_id=$1 AND user_id=$2 ORDER BY created_at DESC', [p.id, req.user!.id]);
  const memories = await q('SELECT id, content, updated_at FROM memories WHERE project_id=$1 AND user_id=$2 ORDER BY updated_at DESC', [p.id, req.user!.id]);
  res.json({ project: p, chats, files, memories });
});

projectsRouter.patch('/:id', async (req, res) => {
  const p = await own(req.user!.id, req.params.id);
  const b = parse(z.object({ name: z.string().trim().min(1).max(100).optional(), instructions: z.string().max(20000).optional() }), req.body);
  res.json({ project: await one('UPDATE projects SET name=COALESCE($2,name), instructions=COALESCE($3,instructions), updated_at=now() WHERE id=$1 RETURNING *', [p.id, b.name ?? null, b.instructions ?? null]) });
});

projectsRouter.delete('/:id', async (req, res) => {
  const p = await own(req.user!.id, req.params.id);
  // Chats and files are kept (moved out of the project); project memory is deleted with it.
  await q('DELETE FROM projects WHERE id=$1', [p.id]);
  await audit(req.user!.id, 'project.delete', { project: p.id }, req.ip);
  res.json({ ok: true });
});
