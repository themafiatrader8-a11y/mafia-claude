import { Router } from 'express';
import { z } from 'zod';
import { one, q } from '../db/pool.js';
import { encryptSecret } from '../lib/crypto.js';
import { HttpError, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { assertPublicUrl } from '../lib/netguard.js';
import { disconnect, listServers, MCP_CATEGORIES, testServer, type McpServerRow } from '../mcp/manager.js';

export const mcpRouter = Router();
const Uuid = z.string().uuid();

function view(s: McpServerRow) {
  const { headers_enc, user_id: _u, ...rest } = s;
  return { ...rest, hasAuth: !!headers_enc, toolCount: s.tools.length };
}
async function own(userId: string, id: string) {
  if (!Uuid.safeParse(id).success) throw new HttpError(404, 'Connector not found');
  const s = await one<McpServerRow>('SELECT * FROM mcp_servers WHERE id=$1 AND user_id=$2', [id, userId]);
  if (!s) throw new HttpError(404, 'Connector not found');
  return s;
}

mcpRouter.get('/', async (req, res) => { res.json({ categories: MCP_CATEGORIES, servers: (await listServers(req.user!.id)).map(view) }); });

const Headers = z.record(z.string().regex(/^[A-Za-z0-9-]{1,60}$/), z.string().max(2000)).optional();
const Create = z.object({
  name: z.string().trim().min(1).max(60),
  url: z.string().trim().url().max(500),
  category: z.enum(MCP_CATEGORIES).default('automation'),
  headers: Headers,
  bearerToken: z.string().trim().max(2000).optional(),
  permission: z.enum(['auto', 'confirm', 'smart']).default('smart'),
});

function authHeaders(b: { headers?: Record<string, string>; bearerToken?: string }) {
  const h = { ...(b.headers ?? {}) };
  if (b.bearerToken) h.Authorization = `Bearer ${b.bearerToken}`;
  return Object.keys(h).length ? encryptSecret(JSON.stringify(h)) : null;
}

mcpRouter.post('/', async (req, res) => {
  const b = parse(Create, req.body);
  try { await assertPublicUrl(b.url); } catch (e: any) { throw new HttpError(400, e.message); }
  const s = await one<McpServerRow>(`INSERT INTO mcp_servers(user_id, name, url, category, headers_enc, permission) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [req.user!.id, b.name, b.url, b.category, authHeaders(b), b.permission]);
  await audit(req.user!.id, 'mcp.add', { server: s!.id, url: b.url }, req.ip);
  const tested = await testServer(s!);
  res.status(201).json({ server: view(tested) });
});

mcpRouter.patch('/:id', async (req, res) => {
  const s = await own(req.user!.id, req.params.id);
  const b = parse(Create.partial().extend({ enabled: z.boolean().optional(), clearAuth: z.boolean().optional() }), req.body);
  if (b.url) { try { await assertPublicUrl(b.url); } catch (e: any) { throw new HttpError(400, e.message); } }
  const newAuth = b.clearAuth ? null : (b.headers || b.bearerToken) ? authHeaders(b) : s.headers_enc;
  const u = await one<McpServerRow>(`UPDATE mcp_servers SET name=COALESCE($2,name), url=COALESCE($3,url), category=COALESCE($4,category),
     permission=COALESCE($5,permission), enabled=COALESCE($6,enabled), headers_enc=$7 WHERE id=$1 RETURNING *`,
    [s.id, b.name ?? null, b.url ?? null, b.category ?? null, b.permission ?? null, b.enabled ?? null, newAuth]);
  if (b.enabled === false) await disconnect(s.id);
  await audit(req.user!.id, 'mcp.update', { server: s.id }, req.ip);
  res.json({ server: view(b.url || b.headers || b.bearerToken || b.clearAuth ? await testServer(u!) : u!) });
});

mcpRouter.post('/:id/test', async (req, res) => {
  const s = await own(req.user!.id, req.params.id);
  res.json({ server: view(await testServer(s)) });
});

mcpRouter.post('/:id/disconnect', async (req, res) => {
  const s = await own(req.user!.id, req.params.id);
  await disconnect(s.id);
  const u = await one<McpServerRow>(`UPDATE mcp_servers SET enabled=false WHERE id=$1 RETURNING *`, [s.id]);
  await audit(req.user!.id, 'mcp.disconnect', { server: s.id }, req.ip);
  res.json({ server: view(u!) });
});

mcpRouter.delete('/:id', async (req, res) => {
  const s = await own(req.user!.id, req.params.id);
  await disconnect(s.id);
  await q('DELETE FROM mcp_servers WHERE id=$1', [s.id]);
  await audit(req.user!.id, 'mcp.delete', { server: s.id }, req.ip);
  res.json({ ok: true });
});
