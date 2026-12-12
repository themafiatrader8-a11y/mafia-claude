import { Router } from 'express';
import { z } from 'zod';
import { one, q } from '../db/pool.js';
import { encryptSecret } from '../lib/crypto.js';
import { HttpError, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { assertPublicUrl } from '../lib/netguard.js';
import { disconnect, listServers, MCP_CATEGORIES, testServer, type McpServerRow } from '../mcp/manager.js';
import { buildConnection, getCatalogEntry, searchCatalog } from '../mcp/catalog.js';
import { BUILTIN_TOOLS } from '../tools/registry.js';
import { finishSignIn, hasPendingCode, hasStaticClient, hasTokens, parkCode, redirectUrlFor, rowForState, setStaticClient, signOut, startSignIn } from '../mcp/oauth.js';
import { getPopular, NOT_AVAILABLE, POPULAR } from '../mcp/popular.js';
import type { Request, Response } from 'express';

export const mcpRouter = Router();
const Uuid = z.string().uuid();

function view(s: McpServerRow) {
  const { headers_enc, user_id: _u, oauth_enc: _o, oauth_state_hash: _h, oauth_state_expires: _e, ...rest } = s;
  const oauth = s.auth_type === 'oauth';
  // "Waiting for your sign-in…" must not stay forever: the sign-in link lives 15 minutes. If the service
  // never sent the user back in that time, its page refused the app or the user left it.
  if (oauth && /^Waiting for your sign-in/.test(s.status_detail ?? '') && s.oauth_state_expires && new Date(s.oauth_state_expires).getTime() < Date.now()) {
    rest.status_detail = `Sign-in did not finish: ${s.name} never sent you back to MAFIA CLAUDE. If its page showed an error, ${s.name} does not allow outside apps yet. Otherwise tap Connect and finish the sign-in within 15 minutes.`;
  }
  return { ...rest, hasAuth: !!headers_enc || (oauth && hasTokens(s)), toolCount: s.tools.length,
    signedIn: oauth && hasTokens(s), ownClient: oauth && hasStaticClient(s), pendingSignIn: oauth && hasPendingCode(s) };
}
async function own(userId: string, id: string) {
  if (!Uuid.safeParse(id).success) throw new HttpError(404, 'Connector not found');
  const s = await one<McpServerRow>('SELECT * FROM mcp_servers WHERE id=$1 AND user_id=$2', [id, userId]);
  if (!s) throw new HttpError(404, 'Connector not found');
  return s;
}

/** Real counts only: tools the assistant can actually see right now. */
function totals(servers: McpServerRow[]) {
  const live = servers.filter((s) => s.enabled && s.status === 'working');
  const mcpTools = live.reduce((n, s) => n + s.tools.length, 0);
  return { builtinTools: BUILTIN_TOOLS.length, connectedServers: live.length, addedServers: servers.length, mcpTools, totalTools: BUILTIN_TOOLS.length + mcpTools };
}

mcpRouter.get('/', async (req, res) => {
  const servers = await listServers(req.user!.id);
  res.json({ categories: MCP_CATEGORIES, servers: servers.map(view), totals: totals(servers) });
});

// ---------- Catalog (official MCP Registry) ----------
const CatalogQuery = z.object({
  q: z.string().max(100).optional(),
  cursor: z.string().max(300).optional(),
  filter: z.enum(['all', 'nokey', 'key']).default('all'),
});

mcpRouter.get('/catalog', async (req, res) => {
  const b = parse(CatalogQuery, req.query);
  try {
    const page = await searchCatalog({ q: b.q, cursor: b.cursor, filter: b.filter });
    const mine = await listServers(req.user!.id);
    const added = new Map(mine.filter((s) => s.registry_name).map((s) => [s.registry_name!, s.id]));
    res.json({ ...page, entries: page.entries.map((e) => ({ ...e, addedId: added.get(e.id) ?? null })) });
  } catch (e: any) {
    throw new HttpError(502, `Could not reach the MCP Registry right now (${String(e?.message ?? e).slice(0, 120)}). Try again in a minute.`);
  }
});

const CatalogAdd = z.object({
  id: z.string().trim().min(3).max(200),
  values: z.record(z.string().max(200), z.string().max(2000)).default({}),
  permission: z.enum(['auto', 'confirm', 'smart']).default('smart'),
});

mcpRouter.post('/catalog/add', async (req, res) => {
  const b = parse(CatalogAdd, req.body);
  let entry;
  try { entry = await getCatalogEntry(b.id); } catch { throw new HttpError(502, 'Could not reach the MCP Registry right now. Try again in a minute.'); }
  if (!entry) throw new HttpError(404, 'This server is not in the MCP Registry (or has no online endpoint)');
  let conn;
  try { conn = buildConnection(entry, b.values); } catch (e: any) { throw new HttpError(400, e.message); }
  try { await assertPublicUrl(conn.url); } catch (e: any) { throw new HttpError(400, e.message); }
  const existing = await one<McpServerRow>('SELECT * FROM mcp_servers WHERE user_id=$1 AND registry_name=$2', [req.user!.id, entry.id]);
  const enc = Object.keys(conn.headers).length ? encryptSecret(JSON.stringify(conn.headers)) : null;
  const s = existing
    ? await one<McpServerRow>(`UPDATE mcp_servers SET url=$2, headers_enc=$3, enabled=true WHERE id=$1 RETURNING *`, [existing.id, conn.url, enc])
    : await one<McpServerRow>(`INSERT INTO mcp_servers(user_id, name, url, category, headers_enc, permission, registry_name) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [req.user!.id, entry.title.slice(0, 60), conn.url, entry.category, enc, b.permission, entry.id]);
  await audit(req.user!.id, 'mcp.add', { server: s!.id, url: conn.url, registry: entry.id }, req.ip);
  const tested = await testServer(s!);
  res.status(existing ? 200 : 201).json({ server: view(tested), totals: totals(await listServers(req.user!.id)) });
});

// ---------- Popular connectors (Claude-style directory) ----------
mcpRouter.get('/popular', async (req, res) => {
  const mine = await listServers(req.user!.id);
  const byKey = new Map(mine.filter((s) => s.registry_name?.startsWith('popular:')).map((s) => [s.registry_name!.slice(8), s]));
  res.json({
    redirectUrl: redirectUrlFor(req),
    connectors: POPULAR.map((p) => {
      const s = byKey.get(p.key);
      return { ...p, addedId: s?.id ?? null, status: s ? (s.enabled ? s.status : 'disabled') : null };
    }),
    notAvailable: NOT_AVAILABLE,
  });
});

const ClientCreds = { clientId: z.string().trim().min(3).max(500).optional(), clientSecret: z.string().trim().max(1000).optional() };
const PopularAdd = z.object({ key: z.string().max(60), apiKey: z.string().trim().max(2000).optional(), permission: z.enum(['auto', 'confirm', 'smart']).default('smart'), ...ClientCreds });

/** Sends the user to the service's sign-in page, or reports that no sign-in was needed. */
async function beginSignIn(req: Request, s: McpServerRow) {
  try {
    const r = await startSignIn(s, redirectUrlFor(req));
    if (r.url) {
      const u = await one<McpServerRow>(`UPDATE mcp_servers SET status='needs_login', status_detail='Waiting for your sign-in…' WHERE id=$1 RETURNING *`, [s.id]);
      return { server: view(u!), authorizeUrl: r.url };
    }
    return { server: view(await testServer((await one<McpServerRow>('SELECT * FROM mcp_servers WHERE id=$1', [s.id]))!)) };
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 200);
    await q(`UPDATE mcp_servers SET status='needs_login', status_detail=$2 WHERE id=$1`, [s.id, `Sign-in could not start: ${msg}`]);
    throw new HttpError(400, `Could not start sign-in for ${s.name}: ${msg}. Some services only allow apps they approved; if so, use "My own client ID" with a free app from that service.`);
  }
}

mcpRouter.post('/popular/add', async (req, res) => {
  const b = parse(PopularAdd, req.body);
  const p = getPopular(b.key);
  if (!p) throw new HttpError(404, 'Unknown connector');
  if (p.auth === 'key' && !b.apiKey) throw new HttpError(400, `Please paste your ${p.keyHeader!.label}`);
  if (p.auth === 'oauth_app' && !b.clientId) throw new HttpError(400, `${p.name} needs your own free app: paste its Client ID (and Secret).`);
  const regName = `popular:${p.key}`;
  const headers = p.auth === 'key' && b.apiKey
    ? encryptSecret(JSON.stringify({ [p.keyHeader!.name]: b.apiKey.startsWith(p.keyHeader!.prefix.trim()) ? b.apiKey : p.keyHeader!.prefix + b.apiKey })) : null;
  const authType = p.auth === 'oauth' || p.auth === 'oauth_app' ? 'oauth' : 'none';
  const existing = await one<McpServerRow>('SELECT * FROM mcp_servers WHERE user_id=$1 AND registry_name=$2', [req.user!.id, regName]);
  const s = existing
    ? await one<McpServerRow>(`UPDATE mcp_servers SET url=$2, headers_enc=$3, auth_type=$4, enabled=true WHERE id=$1 RETURNING *`, [existing.id, p.url, headers, authType])
    : await one<McpServerRow>(`INSERT INTO mcp_servers(user_id, name, url, category, headers_enc, permission, registry_name, auth_type) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [req.user!.id, p.name, p.url, p.category, headers, b.permission, regName, authType]);
  await audit(req.user!.id, 'mcp.add', { server: s!.id, url: p.url, popular: p.key }, req.ip);
  if (authType === 'oauth') {
    if (b.clientId) await setStaticClient(s!, { client_id: b.clientId, client_secret: b.clientSecret || undefined });
    const fresh = (await one<McpServerRow>('SELECT * FROM mcp_servers WHERE id=$1', [s!.id]))!;
    res.status(existing ? 200 : 201).json(await beginSignIn(req, fresh));
    return;
  }
  res.status(existing ? 200 : 201).json({ server: view(await testServer(s!)), totals: totals(await listServers(req.user!.id)) });
});

const Headers = z.record(z.string().regex(/^[A-Za-z0-9-]{1,60}$/), z.string().max(2000)).optional();
const Create = z.object({
  name: z.string().trim().min(1).max(60),
  url: z.string().trim().url().max(500),
  category: z.enum(MCP_CATEGORIES).default('automation'),
  headers: Headers,
  bearerToken: z.string().trim().max(2000).optional(),
  permission: z.enum(['auto', 'confirm', 'smart']).default('smart'),
  auth: z.enum(['none', 'oauth']).default('none'),
  ...ClientCreds,
});

function authHeaders(b: { headers?: Record<string, string>; bearerToken?: string }) {
  const h = { ...(b.headers ?? {}) };
  if (b.bearerToken) h.Authorization = `Bearer ${b.bearerToken}`;
  return Object.keys(h).length ? encryptSecret(JSON.stringify(h)) : null;
}

mcpRouter.post('/', async (req, res) => {
  const b = parse(Create, req.body);
  try { await assertPublicUrl(b.url); } catch (e: any) { throw new HttpError(400, e.message); }
  const s = await one<McpServerRow>(`INSERT INTO mcp_servers(user_id, name, url, category, headers_enc, permission, auth_type) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [req.user!.id, b.name, b.url, b.category, authHeaders(b), b.permission, b.auth]);
  await audit(req.user!.id, 'mcp.add', { server: s!.id, url: b.url }, req.ip);
  if (b.auth === 'oauth') {
    if (b.clientId) await setStaticClient(s!, { client_id: b.clientId, client_secret: b.clientSecret || undefined });
    res.status(201).json(await beginSignIn(req, (await one<McpServerRow>('SELECT * FROM mcp_servers WHERE id=$1', [s!.id]))!));
    return;
  }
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

// ---------- OAuth sign-in ----------
mcpRouter.post('/:id/oauth/start', async (req, res) => {
  const s = await own(req.user!.id, req.params.id);
  const b = parse(z.object({ ...ClientCreds, useDynamic: z.boolean().optional() }), req.body);
  if (b.clientId) await setStaticClient(s, { client_id: b.clientId, client_secret: b.clientSecret || undefined });
  else if (b.useDynamic) await setStaticClient(s, null);
  await q(`UPDATE mcp_servers SET auth_type='oauth', enabled=true WHERE id=$1`, [s.id]);
  await audit(req.user!.id, 'mcp.oauth.start', { server: s.id }, req.ip);
  res.json(await beginSignIn(req, (await one<McpServerRow>('SELECT * FROM mcp_servers WHERE id=$1', [s.id]))!));
});

/** Finishes a sign-in that was completed in another browser (e.g. Chrome on Android). */
mcpRouter.post('/:id/oauth/finish', async (req, res) => {
  const s = await own(req.user!.id, req.params.id);
  try { await finishSignIn(s); } catch (e: any) { throw new HttpError(400, String(e?.message ?? e).slice(0, 300)); }
  await audit(req.user!.id, 'mcp.oauth.connected', { server: s.id }, req.ip);
  const tested = await testServer((await one<McpServerRow>('SELECT * FROM mcp_servers WHERE id=$1', [s.id]))!);
  res.json({ server: view(tested), totals: totals(await listServers(req.user!.id)) });
});

mcpRouter.post('/:id/oauth/signout', async (req, res) => {
  const s = await own(req.user!.id, req.params.id);
  await disconnect(s.id);
  await signOut(s);
  await audit(req.user!.id, 'mcp.oauth.signout', { server: s.id }, req.ip);
  const u = await one<McpServerRow>(`UPDATE mcp_servers SET status='needs_login', status_detail='Signed out. Tap Connect to sign in again.' WHERE id=$1 RETURNING *`, [s.id]);
  res.json({ server: view(u!) });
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

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
function page(res: Response, status: number, title: string, body: string, appLink = true) {
  res.status(status).type('html').set('Cache-Control', 'no-store').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>body{font-family:system-ui,sans-serif;background:#0e0718;color:#f1eaff;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
main{max-width:420px;padding:28px;text-align:center}h1{color:#e6b84a;font-size:22px}p{color:#b9a8d6;line-height:1.5}a.b{display:block;margin:12px 0;padding:14px;border-radius:12px;background:#e6b84a;color:#0e0718;font-weight:700;text-decoration:none}a.g{color:#e6b84a}</style></head>
<body><main><h1>${esc(title)}</h1>${body}${appLink ? `<a class="b" href="intent://connectors#Intent;scheme=mafiaclaude;package=app.mafiaclaude;end">Open the MAFIA CLAUDE app</a><a class="g" href="/#/settings/connectors">Open in this browser instead</a>` : ''}</main></body></html>`);
}

/**
 * GET /api/mcp/oauth/callback — where each service sends the user back after sign-in.
 * Not behind requireUser: on Android the sign-in runs in Chrome, which has no app cookie.
 */
export async function mcpOAuthCallback(req: Request, res: Response) {
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const s = await rowForState<McpServerRow>(state);
  if (!s) return page(res, 400, 'Sign-in link expired', '<p>This sign-in link was already used or is older than 15 minutes. Go back to MAFIA CLAUDE and tap Connect again.</p>');
  if (typeof req.query.error === 'string' || !code) {
    const why = String(req.query.error_description ?? req.query.error ?? 'no code returned').slice(0, 200);
    await q(`UPDATE mcp_servers SET status='needs_login', status_detail=$2 WHERE id=$1`, [s.id, `Sign-in was cancelled or refused: ${why}`]);
    return page(res, 400, 'Sign-in not completed', `<p>${esc(s.name)} said: ${esc(why)}</p>`);
  }
  if (req.user && req.user.id === s.user_id) {
    try { await finishSignIn(s, code); } catch (e: any) {
      await q(`UPDATE mcp_servers SET status='needs_login', status_detail=$2 WHERE id=$1`, [s.id, `Sign-in failed: ${String(e?.message ?? e).slice(0, 200)}`]);
      return res.redirect(303, `/#/settings/connectors`);
    }
    await audit(s.user_id, 'mcp.oauth.connected', { server: s.id }, req.ip);
    await testServer((await one<McpServerRow>('SELECT * FROM mcp_servers WHERE id=$1', [s.id]))!);
    return res.redirect(303, `/#/settings/connectors`);
  }
  // Another browser: park the code; the app finishes it with your own session.
  await parkCode(s, code);
  await q(`UPDATE mcp_servers SET status='needs_login', status_detail='Sign-in received. Open MAFIA CLAUDE to finish connecting.' WHERE id=$1`, [s.id]);
  return page(res, 200, `${s.name}: almost done`, '<p>Your sign-in was received. Go back to the MAFIA CLAUDE app; it finishes connecting on its own (Settings → Connectors).</p>');
}
