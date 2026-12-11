import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../config.js';
import { one, q } from '../db/pool.js';
import { HttpError, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { getFile, readFileData, removeFileData, saveFile, searchFiles } from '../lib/storage.js';

export const filesRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 10 } });

filesRouter.get('/', async (req, res) => {
  const { search, project } = req.query as Record<string, string | undefined>;
  if (search?.trim()) { res.json({ files: await searchFiles(req.user!.id, search.trim().slice(0, 200), null, 50) }); return; }
  const pid = project && z.string().uuid().safeParse(project).success ? project : null;
  res.json({ files: await q(`SELECT id, project_id, name, mime, size, source, parse_status, created_at FROM files WHERE user_id=$1 AND ($2::uuid IS NULL OR project_id=$2) ORDER BY created_at DESC LIMIT 200`, [req.user!.id, pid]) });
});

filesRouter.post('/', upload.array('files', 10), async (req, res) => {
  const pid = typeof req.body?.projectId === 'string' && req.body.projectId ? req.body.projectId : null;
  if (pid && !(await one('SELECT 1 FROM projects WHERE id=$1 AND user_id=$2', [pid, req.user!.id]))) throw new HttpError(404, 'Project not found');
  const files = (req.files as Express.Multer.File[]) ?? [];
  if (!files.length) throw new HttpError(400, 'No files');
  const out = [];
  for (const f of files) {
    const name = Buffer.from(f.originalname, 'latin1').toString('utf8');
    const row = await saveFile(req.user!.id, pid, name, f.mimetype || 'application/octet-stream', f.buffer, 'upload');
    out.push({ id: row.id, name: row.name, mime: row.mime, size: row.size, parse_status: row.parse_status, project_id: row.project_id });
  }
  await audit(req.user!.id, 'file.upload', { count: out.length }, req.ip);
  res.status(201).json({ files: out });
});

filesRouter.get('/:id/download', async (req, res) => {
  const f = await getFile(req.user!.id, req.params.id);
  if (!f) throw new HttpError(404, 'File not found');
  const data = await readFileData(f.storage_key);
  const inline = req.query.inline === '1' && /^(image\/(png|jpeg|gif|webp)|audio\/|video\/|application\/pdf|text\/plain)/.test(f.mime);
  res.set({
    'content-type': inline ? f.mime : (f.mime.startsWith('text/html') || f.mime.includes('svg') ? 'application/octet-stream' : f.mime),
    'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
  });
  res.send(data);
});

filesRouter.get('/:id', async (req, res) => {
  const f = await getFile(req.user!.id, req.params.id);
  if (!f) throw new HttpError(404, 'File not found');
  const { storage_key: _k, text_content, ...rest } = f;
  res.json({ file: { ...rest, text_preview: text_content?.slice(0, 5000) ?? null, text_length: text_content?.length ?? 0 } });
});

filesRouter.patch('/:id', async (req, res) => {
  const f = await getFile(req.user!.id, req.params.id);
  if (!f) throw new HttpError(404, 'File not found');
  const b = parse(z.object({ projectId: z.string().uuid().nullable() }), req.body);
  if (b.projectId && !(await one('SELECT 1 FROM projects WHERE id=$1 AND user_id=$2', [b.projectId, req.user!.id]))) throw new HttpError(404, 'Project not found');
  await q('UPDATE files SET project_id=$2 WHERE id=$1', [f.id, b.projectId]);
  res.json({ ok: true });
});

filesRouter.delete('/:id', async (req, res) => {
  const f = await getFile(req.user!.id, req.params.id);
  if (!f) throw new HttpError(404, 'File not found');
  await q('DELETE FROM files WHERE id=$1', [f.id]);
  await removeFileData(f.storage_key);
  await audit(req.user!.id, 'file.delete', { file: f.id }, req.ip);
  res.json({ ok: true });
});
