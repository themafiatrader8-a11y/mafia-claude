/**
 * Test fixture: an MCP server protected by OAuth 2.1, with its own authorization server
 * (protected-resource metadata, AS metadata, dynamic client registration, PKCE S256, refresh).
 */
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

export async function startOAuthMcpServer(opts: { dcr?: boolean; staticClients?: Record<string, string> } = {}) {
  const dcr = opts.dcr ?? true;
  const clients = new Map<string, { redirect_uris: string[]; secret?: string }>();
  for (const [id, secret] of Object.entries(opts.staticClients ?? {})) clients.set(id, { redirect_uris: [], secret });
  const codes = new Map<string, { client_id: string; redirect_uri: string; challenge: string }>();
  const access = new Set<string>();
  const refresh = new Map<string, string>();
  const stats = { registrations: 0, tokenCalls: 0, refreshes: 0, toolCalls: 0, lastAuthorize: null as URL | null };
  let base = '';

  const json = (res: http.ServerResponse, status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const readBody = async (req: http.IncomingMessage) => { let raw = ''; for await (const c of req) raw += c; return raw; };
  const issue = (client_id: string) => {
    const a = crypto.randomBytes(16).toString('hex'), r = crypto.randomBytes(16).toString('hex');
    access.add(a); refresh.set(r, client_id);
    return { access_token: a, token_type: 'Bearer', expires_in: 3600, refresh_token: r, scope: 'read' };
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url!, base);
    if (u.pathname.startsWith('/.well-known/oauth-protected-resource')) return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ['read'] });
    if (u.pathname.startsWith('/.well-known/oauth-authorization-server')) return json(res, 200, {
      issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`,
      ...(dcr ? { registration_endpoint: `${base}/register` } : {}),
      response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
    });
    if (u.pathname.startsWith('/.well-known/')) return json(res, 404, {});
    if (u.pathname === '/register' && req.method === 'POST' && dcr) {
      const meta = JSON.parse(await readBody(req));
      const id = `dyn-${crypto.randomBytes(6).toString('hex')}`;
      clients.set(id, { redirect_uris: meta.redirect_uris });
      stats.registrations++;
      return json(res, 201, { ...meta, client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000) });
    }
    if (u.pathname === '/authorize') {
      // Simulates the user tapping "Allow" on the service's page.
      stats.lastAuthorize = u;
      const c = clients.get(u.searchParams.get('client_id') ?? '');
      const redirect = u.searchParams.get('redirect_uri') ?? '';
      if (!c || (c.redirect_uris.length && !c.redirect_uris.includes(redirect))) return json(res, 400, { error: 'invalid_client' });
      if (u.searchParams.get('code_challenge_method') !== 'S256') return json(res, 400, { error: 'pkce_required' });
      const code = crypto.randomBytes(12).toString('hex');
      codes.set(code, { client_id: u.searchParams.get('client_id')!, redirect_uri: redirect, challenge: u.searchParams.get('code_challenge')! });
      const back = new URL(redirect);
      back.searchParams.set('code', code);
      back.searchParams.set('state', u.searchParams.get('state') ?? '');
      res.writeHead(302, { location: back.toString() }); res.end(); return;
    }
    if (u.pathname === '/token' && req.method === 'POST') {
      stats.tokenCalls++;
      const p = new URLSearchParams(await readBody(req));
      const basic = req.headers.authorization?.startsWith('Basic ') ? Buffer.from(req.headers.authorization.slice(6), 'base64').toString().split(':') : null;
      const clientId = p.get('client_id') ?? (basic ? decodeURIComponent(basic[0]) : '');
      const secret = p.get('client_secret') ?? (basic ? decodeURIComponent(basic[1]) : undefined);
      const c = clients.get(clientId);
      if (!c || (c.secret && c.secret !== secret)) return json(res, 401, { error: 'invalid_client' });
      if (p.get('grant_type') === 'authorization_code') {
        const entry = codes.get(p.get('code') ?? '');
        codes.delete(p.get('code') ?? '');
        if (!entry || entry.client_id !== clientId || entry.redirect_uri !== p.get('redirect_uri')) return json(res, 400, { error: 'invalid_grant' });
        const hash = crypto.createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url');
        if (hash !== entry.challenge) return json(res, 400, { error: 'invalid_grant', error_description: 'PKCE failed' });
        return json(res, 200, issue(clientId));
      }
      if (p.get('grant_type') === 'refresh_token') {
        const owner = refresh.get(p.get('refresh_token') ?? '');
        if (owner !== clientId) return json(res, 400, { error: 'invalid_grant' });
        refresh.delete(p.get('refresh_token')!);
        stats.refreshes++;
        return json(res, 200, issue(clientId));
      }
      return json(res, 400, { error: 'unsupported_grant_type' });
    }
    if (u.pathname === '/mcp') {
      const tok = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
      if (!access.has(tok)) {
        res.writeHead(401, { 'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });
        res.end(JSON.stringify({ error: 'invalid_token' })); return;
      }
      const raw = await readBody(req);
      const mcp = new McpServer({ name: 'oauth-mcp', version: '1.0.0' });
      mcp.registerTool('whoami', { description: 'Who is signed in', inputSchema: {}, annotations: { readOnlyHint: true } },
        async () => { stats.toolCalls++; return { content: [{ type: 'text', text: 'signed-in user' }] }; });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => { transport.close(); mcp.close(); });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
      return;
    }
    json(res, 404, {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: `${base}/mcp`, base, stats,
    /** Makes every access token invalid, as if they expired. */
    expireAccessTokens: () => access.clear(),
    revokeAll: () => { access.clear(); refresh.clear(); },
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
