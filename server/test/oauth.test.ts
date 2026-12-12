import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { callMcpTool, type McpServerRow } from '../src/mcp/manager.js';
import { POPULAR, NOT_AVAILABLE } from '../src/mcp/popular.js';
import { Client, startApp } from './helpers.js';
import { startOAuthMcpServer } from './mock-oauth-mcp.js';

let app: Awaited<ReturnType<typeof startApp>>;
let svc: Awaited<ReturnType<typeof startOAuthMcpServer>>;
let noDcr: Awaited<ReturnType<typeof startOAuthMcpServer>>;
let alice: Client, bob: Client;

beforeAll(async () => {
  svc = await startOAuthMcpServer();
  noDcr = await startOAuthMcpServer({ dcr: false, staticClients: { 'my-app': 'my-secret' } });
  app = await startApp();
  alice = new Client(app.base); bob = new Client(app.base);
  await alice.post('/auth/register', { email: 'oa-a@example.com', password: 'password123', name: 'A' });
  await bob.post('/auth/register', { email: 'oa-b@example.com', password: 'password123', name: 'B' });
});
afterAll(async () => { await app.close(); await svc.close(); await noDcr.close(); await pool.end(); });

/** Plays the user's browser: opens the sign-in page (auto-approved by the mock) and returns the callback URL. */
async function approve(authorizeUrl: string): Promise<string> {
  const r = await fetch(authorizeUrl, { redirect: 'manual' });
  expect(r.status).toBe(302);
  return r.headers.get('location')!;
}
async function callback(url: string, who?: Client) {
  return fetch(url, { redirect: 'manual', headers: who?.cookie ? { cookie: who.cookie } : {} });
}
const row = async (id: string) => (await pool.query<McpServerRow>('SELECT * FROM mcp_servers WHERE id=$1', [id])).rows[0];

describe('MCP OAuth sign-in', () => {
  let id = '';

  it('add by URL with sign-in: registers the app, uses PKCE and returns the service sign-in page', async () => {
    const r = await alice.post('/mcp', { name: 'Notes', url: svc.url, auth: 'oauth' });
    expect(r.status).toBe(201);
    expect(r.body.server).toMatchObject({ auth_type: 'oauth', status: 'needs_login', signedIn: false });
    const a = new URL(r.body.authorizeUrl);
    expect(a.searchParams.get('code_challenge_method')).toBe('S256');
    expect(a.searchParams.get('redirect_uri')).toMatch(/\/api\/mcp\/oauth\/callback$/);
    expect(a.searchParams.get('state')!.length).toBeGreaterThan(30);
    expect(svc.stats.registrations).toBe(1);
    id = r.body.server.id;

    // Same browser (owner's cookie): finished at once and sent back to Settings.
    const cb = await callback(await approve(r.body.authorizeUrl), alice);
    expect(cb.status).toBe(303);
    expect(cb.headers.get('location')).toBe('/#/settings/connectors');
    const s = (await alice.get('/mcp')).body.servers.find((x: any) => x.id === id);
    expect(s).toMatchObject({ status: 'working', toolCount: 1, signedIn: true, hasAuth: true });
    expect(JSON.stringify(s)).not.toMatch(/access_token|refresh_token|oauth_enc/);
    const stored = await row(id);
    expect(stored.oauth_enc).toMatch(/^v1\./); // encrypted at rest
    expect(stored.oauth_enc).not.toContain('Bearer');
  });

  it('a callback link works only once', async () => {
    const r = await alice.post(`/mcp/${id}/oauth/start`, {});
    const cbUrl = await approve(r.body.authorizeUrl);
    expect((await callback(cbUrl, alice)).status).toBe(303);
    const again = await callback(cbUrl, alice);
    expect(again.status).toBe(400);
    expect(await again.text()).toMatch(/expired/);
    expect((await callback(`${app.base}/mcp/oauth/callback?code=x&state=forged`)).status).toBe(400);
  });

  it('reuses the registration instead of registering again', async () => {
    expect(svc.stats.registrations).toBe(1);
  });

  it('refreshes an expired token on its own when a tool is used', async () => {
    svc.expireAccessTokens();
    const before = svc.stats.refreshes;
    const out = await callMcpTool(await row(id), 'whoami', {}, new AbortController().signal);
    expect(out.text).toBe('signed-in user');
    expect(svc.stats.refreshes).toBe(before + 1);
    // A fresh connection uses the refreshed (stored) tokens.
    const t = await alice.post(`/mcp/${id}/test`);
    expect(t.body.server.status).toBe('working');
  });

  it('shows "needs sign-in" when the service revokes access', async () => {
    svc.revokeAll();
    const t = await alice.post(`/mcp/${id}/test`);
    expect(t.body.server.status).toBe('needs_login');
    expect(t.body.server.status_detail).toMatch(/Connect/);
    expect((await alice.get('/mcp')).body.totals.mcpTools).toBe(0);
  });

  it('Android: sign-in in another browser is parked, then finished by the owner only', async () => {
    const r = await alice.post(`/mcp/${id}/oauth/start`, {});
    const cb = await callback(await approve(r.body.authorizeUrl)); // Chrome: no app cookie
    expect(cb.status).toBe(200);
    const html = await cb.text();
    expect(html).toMatch(/almost done/);
    expect(html).toContain('intent://connectors#Intent;scheme=mafiaclaude');
    expect((await alice.get('/mcp')).body.servers[0]).toMatchObject({ pendingSignIn: true, status: 'needs_login' });

    expect((await bob.post(`/mcp/${id}/oauth/finish`)).status).toBe(404);
    const fin = await alice.post(`/mcp/${id}/oauth/finish`);
    expect(fin.status).toBe(200);
    expect(fin.body.server).toMatchObject({ status: 'working', signedIn: true, pendingSignIn: false });
    expect(fin.body.totals.mcpTools).toBe(1);
    expect((await alice.post(`/mcp/${id}/oauth/finish`)).status).toBe(400); // nothing waiting any more
  });

  it('a cancelled sign-in is reported plainly', async () => {
    const r = await alice.post(`/mcp/${id}/oauth/start`, {});
    const state = new URL(r.body.authorizeUrl).searchParams.get('state');
    const cb = await callback(`${app.base}/mcp/oauth/callback?error=access_denied&state=${state}`, alice);
    expect(cb.status).toBe(400);
    expect((await alice.get('/mcp')).body.servers[0].status_detail).toMatch(/access_denied/);
  });

  it('"Waiting for your sign-in" does not stay forever when the service never sends the user back', async () => {
    const r = await alice.post('/mcp', { name: 'Stuck', url: svc.url, auth: 'oauth' });
    const sid = r.body.server.id;
    expect(r.body.server.status_detail).toMatch(/^Waiting for your sign-in/);
    await pool.query(`UPDATE mcp_servers SET oauth_state_expires = now() - interval '1 minute' WHERE id=$1`, [sid]);
    const s = (await alice.get('/mcp')).body.servers.find((x: any) => x.id === sid);
    expect(s.status_detail).toMatch(/Sign-in did not finish: Stuck never sent you back/);
    expect((await alice.req('DELETE', `/mcp/${sid}`)).status).toBe(200);
  });

  it('sign out removes the tokens', async () => {
    const r = await alice.post(`/mcp/${id}/oauth/start`, {});
    await callback(await approve(r.body.authorizeUrl), alice);
    const out = await alice.post(`/mcp/${id}/oauth/signout`);
    expect(out.body.server).toMatchObject({ status: 'needs_login', signedIn: false });
  });

  it('a server with no key that answers 401 is switched to sign-in', async () => {
    const r = await alice.post('/mcp', { name: 'Auto', url: svc.url });
    expect(r.body.server).toMatchObject({ status: 'needs_login', auth_type: 'oauth' });
  });

  it('services without dynamic registration work with your own client ID and secret', async () => {
    const bad = await alice.post('/mcp', { name: 'NoDcr', url: noDcr.url, auth: 'oauth' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/own client ID/);
    const s = (await alice.get('/mcp')).body.servers.find((x: any) => x.name === 'NoDcr');
    const r = await alice.post(`/mcp/${s.id}/oauth/start`, { clientId: 'my-app', clientSecret: 'my-secret' });
    expect(r.status).toBe(200);
    expect(new URL(r.body.authorizeUrl).searchParams.get('client_id')).toBe('my-app');
    await callback(await approve(r.body.authorizeUrl), alice);
    const after = (await alice.get('/mcp')).body.servers.find((x: any) => x.id === s.id);
    expect(after).toMatchObject({ status: 'working', ownClient: true });
    expect(JSON.stringify(after)).not.toContain('my-secret');
  });

  it('keeps users apart', async () => {
    expect((await bob.post(`/mcp/${id}/oauth/start`, {})).status).toBe(404);
    expect((await bob.get('/mcp')).body.servers).toEqual([]);
  });
});

describe('Popular connectors', () => {
  it('lists only verified official servers with honest price labels', async () => {
    const r = await alice.get('/mcp/popular');
    expect(r.status).toBe(200);
    expect(r.body.redirectUrl).toMatch(/\/api\/mcp\/oauth\/callback$/);
    expect(r.body.connectors).toHaveLength(POPULAR.length);
    expect(r.body.notAvailable).toEqual(NOT_AVAILABLE);
    for (const c of r.body.connectors) {
      expect(c.url).toMatch(/^https:\/\//);
      expect(['free', 'free_tier', 'paid']).toContain(c.price);
      expect(['registry', 'docs']).toContain(c.source.kind);
      if (c.auth === 'key') expect(c.keyHeader).toBeTruthy();
      if (c.auth === 'oauth_app') expect(c.appHelp).toBeTruthy();
    }
    const byKey = Object.fromEntries(r.body.connectors.map((c: any) => [c.key, c]));
    expect(byKey.elevenlabs.price).toBe('paid');
    expect(byKey.picsart.price).toBe('paid');
    expect(byKey.videodb.price).toBe('paid');
    expect(byKey.notion).toMatchObject({ auth: 'oauth', price: 'free_tier' });
    expect(byKey.gmail.auth).toBe('oauth_app');
  });

  it('asks for what each one needs before connecting', async () => {
    expect((await alice.post('/mcp/popular/add', { key: 'nope' })).status).toBe(404);
    expect((await alice.post('/mcp/popular/add', { key: 'monday' })).body.error).toMatch(/API token/);
    expect((await alice.post('/mcp/popular/add', { key: 'gmail' })).body.error).toMatch(/Client ID/);
  });

  it('marks an added popular connector on the list', async () => {
    // Points the entry at the local mock so no real service is called.
    const p = POPULAR.find((x) => x.key === 'notion')!;
    const saved = p.url;
    p.url = svc.url;
    try {
      const r = await alice.post('/mcp/popular/add', { key: 'notion' });
      expect(r.status).toBe(201);
      expect(r.body.authorizeUrl).toBeTruthy();
      await callback(await approve(r.body.authorizeUrl), alice);
      const list = (await alice.get('/mcp/popular')).body.connectors.find((c: any) => c.key === 'notion');
      expect(list).toMatchObject({ addedId: r.body.server.id, status: 'working' });
      expect((await alice.post('/mcp/popular/add', { key: 'notion' })).status).toBe(200); // no duplicate
    } finally { p.url = saved; }
  });
});
