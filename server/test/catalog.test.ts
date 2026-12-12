import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { buildConnection, clearCatalogCache, guessCategory, toEntry } from '../src/mcp/catalog.js';
import { Client, startApp } from './helpers.js';
import { startMcpServer } from './mock-mcp.js';

let app: Awaited<ReturnType<typeof startApp>>;
let mcp: Awaited<ReturnType<typeof startMcpServer>>;
let registry: http.Server;
let alice: Client, bob: Client;
let registryHits = 0;

/** A stand-in for registry.modelcontextprotocol.io with the same response shape. */
function servers() {
  return [
    { server: { name: 'io.test/echo', title: 'Echo Tools', description: 'Upper-cases text for testing', version: '1.0.0',
      remotes: [{ type: 'streamable-http', url: mcp.url, headers: [{ name: 'Authorization', description: 'Bearer <your key>', isRequired: true, isSecret: true }] }] } },
    { server: { name: 'io.test/templated', description: 'Search the web', version: '2.0.0',
      remotes: [{ type: 'sse', url: 'https://old.example.com/sse' }, { type: 'streamable-http', url: mcp.url.replace('/mcp', '/{path}'),
        variables: { path: { description: 'Endpoint path', default: 'mcp' } },
        headers: [{ name: 'Authorization', value: 'Bearer {token}', isRequired: true, variables: { token: { description: 'API token', isSecret: true } } },
          { name: 'X-Client', value: 'mafia' }] }] } },
    { server: { name: 'io.test/local-only', description: 'Runs only on your computer', version: '1.0.0', packages: [{ registryType: 'npm', identifier: 'x' }] } },
    { server: { name: 'io.test/free', title: 'Free Weather', description: 'Weather forecasts', version: '1.0.0',
      remotes: [{ type: 'streamable-http', url: 'https://free.example.com/mcp' }] } },
  ];
}

beforeAll(async () => {
  mcp = await startMcpServer();
  registry = http.createServer((req, res) => {
    registryHits++;
    const u = new URL(req.url!, 'http://x');
    const all = servers();
    res.setHeader('content-type', 'application/json');
    const one = u.pathname.match(/^\/v0\/servers\/(.+)\/versions\/latest$/);
    if (one) {
      const s = all.find((x) => x.server.name === decodeURIComponent(one[1]));
      if (!s) { res.writeHead(404); res.end('{"error":"not found"}'); return; }
      res.end(JSON.stringify(s)); return;
    }
    if (u.pathname === '/v0/servers') {
      const q = (u.searchParams.get('search') ?? '').toLowerCase();
      const list = all.filter((s) => s.server.name.toLowerCase().includes(q));
      // two pages, to exercise the cursor
      const page = u.searchParams.get('cursor') === 'p2' ? list.slice(2) : list.slice(0, 2);
      res.end(JSON.stringify({ servers: page, metadata: { count: page.length, nextCursor: u.searchParams.get('cursor') || list.length <= 2 ? undefined : 'p2' } }));
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise<void>((r) => registry.listen(0, '127.0.0.1', r));
  process.env.MCP_REGISTRY_URL = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
  app = await startApp();
  alice = new Client(app.base); bob = new Client(app.base);
  await alice.post('/auth/register', { email: 'cat-a@example.com', password: 'password123', name: 'A' });
  await bob.post('/auth/register', { email: 'cat-b@example.com', password: 'password123', name: 'B' });
});
afterAll(async () => { await app.close(); await mcp.close(); registry.closeAllConnections(); registry.close(); await pool.end(); });

describe('catalog parsing', () => {
  it('keeps only servers with an online endpoint and prefers streamable-http', () => {
    const [echo, tpl, local, free] = servers().map(toEntry);
    expect(local).toBeNull();
    expect(echo).toMatchObject({ id: 'io.test/echo', needsKey: true, optionalKey: false });
    expect(free).toMatchObject({ needsKey: false, optionalKey: false, category: 'research' });
    expect(tpl!.remote.type).toBe('streamable-http');
    expect(tpl!.remote.fields.map((f) => f.key)).toEqual(['url:path', 'h:Authorization:token']);
  });

  it('builds URL and headers from what the user typed', () => {
    const [echo, tpl] = servers().map(toEntry);
    expect(() => buildConnection(echo!, {})).toThrow(/Please fill in: Authorization/);
    expect(buildConnection(echo!, { 'h:Authorization': 'abc' }).headers).toEqual({ Authorization: 'Bearer abc' });
    expect(buildConnection(echo!, { 'h:Authorization': 'Token abc' }).headers).toEqual({ Authorization: 'Token abc' });
    const c = buildConnection(tpl!, { 'h:Authorization:token': 'tok' });
    expect(c.url).toBe(mcp.url); // {path} took its default "mcp"
    expect(c.headers).toEqual({ Authorization: 'Bearer tok', 'X-Client': 'mafia' });
  });

  it('guesses a category from the description', () => {
    expect(guessCategory('Query your Postgres database')).toBe('data');
    expect(guessCategory('Something else entirely')).toBe('automation');
  });
});

describe('catalog API', () => {
  it('needs a signed-in user', async () => {
    expect((await new Client(app.base).get('/mcp/catalog')).status).toBe(401);
  });

  it('lists registry servers across pages, with search and filters', async () => {
    const r = await alice.get('/mcp/catalog');
    expect(r.status).toBe(200);
    expect(r.body.entries.map((e: any) => e.id)).toEqual(['io.test/echo', 'io.test/templated', 'io.test/free']);
    expect(r.body.nextCursor).toBeNull();
    expect((await alice.get('/mcp/catalog?filter=nokey')).body.entries.map((e: any) => e.id)).toEqual(['io.test/free']);
    expect((await alice.get('/mcp/catalog?filter=key')).body.entries).toHaveLength(2);
    expect((await alice.get('/mcp/catalog?q=echo')).body.entries.map((e: any) => e.id)).toEqual(['io.test/echo']);
    expect((await alice.get('/mcp/catalog?filter=bogus')).status).toBe(400);
  });

  it('caches registry answers', async () => {
    clearCatalogCache();
    const before = registryHits;
    await alice.get('/mcp/catalog?q=free');
    await alice.get('/mcp/catalog?q=free');
    expect(registryHits - before).toBe(1);
  });

  it('starts with real totals: built-in tools only', async () => {
    const t = (await alice.get('/mcp')).body.totals;
    expect(t.mcpTools).toBe(0);
    expect(t.connectedServers).toBe(0);
    expect(t.totalTools).toBe(t.builtinTools);
    expect(t.builtinTools).toBeGreaterThan(0);
  });

  it('one-tap add asks for a required key, then connects and counts the real tools', async () => {
    const miss = await alice.post('/mcp/catalog/add', { id: 'io.test/echo' });
    expect(miss.status).toBe(400);
    expect(miss.body.error).toMatch(/Authorization/);

    const wrong = await alice.post('/mcp/catalog/add', { id: 'io.test/echo', values: { 'h:Authorization': 'nope' } });
    expect(wrong.status).toBe(201);
    expect(wrong.body.server.status).toBe('failed');
    expect(wrong.body.totals.mcpTools).toBe(0);

    // Adding again updates the same connector instead of making a duplicate.
    const ok = await alice.post('/mcp/catalog/add', { id: 'io.test/echo', values: { 'h:Authorization': 'secret-token' } });
    expect(ok.status).toBe(200);
    expect(ok.body.server).toMatchObject({ status: 'working', toolCount: 2, registry_name: 'io.test/echo', name: 'Echo Tools', hasAuth: true });
    expect(ok.body.server.id).toBe(wrong.body.server.id);
    expect(ok.body.totals).toMatchObject({ connectedServers: 1, mcpTools: 2 });
    expect(ok.body.totals.totalTools).toBe(ok.body.totals.builtinTools + 2);

    const list = await alice.get('/mcp');
    expect(list.body.servers).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain('secret-token');
    const cat = await alice.get('/mcp/catalog?q=echo');
    expect(cat.body.entries[0].addedId).toBe(ok.body.server.id);
  });

  it('fills templated headers and URL variables', async () => {
    const r = await alice.post('/mcp/catalog/add', { id: 'io.test/templated', values: { 'h:Authorization:token': 'secret-token' } });
    expect(r.status).toBe(201);
    expect(r.body.server.status).toBe('working');
    expect(r.body.totals).toMatchObject({ connectedServers: 2, mcpTools: 4 });
  });

  it('disabled or failed connectors do not count', async () => {
    const list = (await alice.get('/mcp')).body.servers;
    await alice.post(`/mcp/${list[0].id}/disconnect`);
    expect((await alice.get('/mcp')).body.totals).toMatchObject({ connectedServers: 1, mcpTools: 2, addedServers: 2 });
  });

  it('rejects unknown servers and keeps users apart', async () => {
    expect((await alice.post('/mcp/catalog/add', { id: 'io.test/nope' })).status).toBe(404);
    expect((await alice.post('/mcp/catalog/add', { id: 'io.test/local-only' })).status).toBe(404);
    expect((await bob.get('/mcp')).body.servers).toEqual([]);
    expect((await bob.get('/mcp/catalog?q=echo')).body.entries[0].addedId).toBeNull();
  });

  it('says so plainly when the registry is down', async () => {
    const saved = process.env.MCP_REGISTRY_URL;
    process.env.MCP_REGISTRY_URL = 'http://127.0.0.1:1';
    clearCatalogCache();
    const r = await alice.get('/mcp/catalog');
    process.env.MCP_REGISTRY_URL = saved;
    expect(r.status).toBe(502);
    expect(r.body.error).toMatch(/MCP Registry/);
  });
});
