import { Router } from 'express';
import { z } from 'zod';
import { one, q } from '../db/pool.js';
import { HttpError, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { addMemory } from '../lib/memory.js';

export const memoryRouter = Router();
const Uuid = z.string().uuid();

memoryRouter.get('/', async (req, res) => {
  res.json({ memories: await q(`SELECT m.id, m.project_id, p.name AS project_name, m.content, m.created_at, m.updated_at FROM memories m
    LEFT JOIN projects p ON p.id=m.project_id WHERE m.user_id=$1 ORDER BY m.updated_at DESC`, [req.user!.id]) });
});

memoryRouter.post('/', async (req, res) => {
  const b = parse(z.object({ content: z.string().trim().min(2).max(2000), projectId: Uuid.nullable().optional() }), req.body);
  if (b.projectId && !(await one('SELECT 1 FROM projects WHERE id=$1 AND user_id=$2', [b.projectId, req.user!.id]))) throw new HttpError(404, 'Project not found');
  const m = await addMemory(req.user!.id, b.projectId ?? null, b.content);
  await audit(req.user!.id, 'memory.add', { id: m.id, via: 'user' }, req.ip);
  res.status(201).json({ memory: m });
});

memoryRouter.patch('/:id', async (req, res) => {
  const b = parse(z.object({ content: z.string().trim().min(2).max(2000) }), req.body);
  if (!Uuid.safeParse(req.params.id).success) throw new HttpError(404, 'Not found');
  const m = await one('UPDATE memories SET content=$3, updated_at=now() WHERE id=$1 AND user_id=$2 RETURNING *', [req.params.id, req.user!.id, b.content]);
  if (!m) throw new HttpError(404, 'Not found');
  await audit(req.user!.id, 'memory.edit', { id: m.id }, req.ip);
  res.json({ memory: m });
});

memoryRouter.delete('/:id', async (req, res) => {
  if (!Uuid.safeParse(req.params.id).success) throw new HttpError(404, 'Not found');
  const m = await one('DELETE FROM memories WHERE id=$1 AND user_id=$2 RETURNING id', [req.params.id, req.user!.id]);
  if (!m) throw new HttpError(404, 'Not found');
  await audit(req.user!.id, 'memory.delete', { id: m.id }, req.ip);
  res.json({ ok: true });
});
