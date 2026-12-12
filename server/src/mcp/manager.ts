import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { q, one } from '../db/pool.js';
import { decryptSecret } from '../lib/crypto.js';
import { assertPublicUrl } from '../lib/netguard.js';

export const MCP_CATEGORIES = ['research', 'development', 'productivity', 'documents', 'data', 'business', 'design', 'media', 'cloud', 'automation'] as const;

export interface McpToolInfo { name: string; description: string; inputSchema: Record<string, unknown>; readOnly: boolean; destructive: boolean }
export interface McpServerRow {
  id: string; user_id: string; name: string; url: string; category: string; headers_enc: string | null;
  permission: 'auto' | 'confirm' | 'smart'; enabled: boolean; status: 'not_tested' | 'working' | 'failed';
  status_detail: string | null; tools: McpToolInfo[]; last_tested_at: string | null; registry_name?: string | null;
}

interface Live { client: Client; lastUsed: number }
const live = new Map<string, Live>();

function headersOf(row: McpServerRow): Record<string, string> {
  if (!row.headers_enc) return {};
  try { return JSON.parse(decryptSecret(row.headers_enc) ?? '{}'); } catch { return {}; }
}

async function open(row: McpServerRow): Promise<Client> {
  const url = await assertPublicUrl(row.url);
  const requestInit = { headers: headersOf(row) };
  const client = new Client({ name: 'mafia-claude', version: '0.1.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit }));
    return client;
  } catch (first) {
    // Older servers only speak the HTTP+SSE transport.
    const c2 = new Client({ name: 'mafia-claude', version: '0.1.0' });
    try { await c2.connect(new SSEClientTransport(url, { requestInit })); return c2; }
    catch { throw first; }
  }
}

async function getClient(row: McpServerRow): Promise<Client> {
  const cur = live.get(row.id);
  if (cur) { cur.lastUsed = Date.now(); return cur.client; }
  const client = await open(row);
  live.set(row.id, { client, lastUsed: Date.now() });
  return client;
}

export async function disconnect(id: string): Promise<void> {
  const cur = live.get(id);
  live.delete(id);
  if (cur) await cur.client.close().catch(() => {});
}

setInterval(() => {
  const cutoff = Date.now() - 10 * 60_000;
  for (const [id, l] of live) if (l.lastUsed < cutoff) void disconnect(id);
}, 60_000).unref();

/** Connects, discovers tools and stores status. Returns the updated row. */
export async function testServer(row: McpServerRow): Promise<McpServerRow> {
  await disconnect(row.id);
  try {
    const client = await getClient(row);
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    do {
      const r = await client.listTools(cursor ? { cursor } : undefined);
      for (const t of r.tools) tools.push({
        name: t.name, description: t.description ?? '', inputSchema: (t.inputSchema as any) ?? { type: 'object' },
        readOnly: !!t.annotations?.readOnlyHint, destructive: t.annotations?.destructiveHint !== false && !t.annotations?.readOnlyHint,
      });
      cursor = r.nextCursor;
    } while (cursor && tools.length < 500);
    const info = client.getServerVersion();
    const updated = await one<McpServerRow>(`UPDATE mcp_servers SET status='working', status_detail=$2, tools=$3, last_tested_at=now() WHERE id=$1 RETURNING *`,
      [row.id, `Connected to ${info?.name ?? 'server'} ${info?.version ?? ''} · ${tools.length} tools`.trim(), JSON.stringify(tools)]);
    return updated!;
  } catch (e: any) {
    await disconnect(row.id);
    const updated = await one<McpServerRow>(`UPDATE mcp_servers SET status='failed', status_detail=$2, last_tested_at=now() WHERE id=$1 RETURNING *`,
      [row.id, String(e?.message ?? e).slice(0, 300)]);
    return updated!;
  }
}

export async function callMcpTool(row: McpServerRow, tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string; isError: boolean }> {
  const client = await getClient(row);
  const r: any = await client.callTool({ name: tool, arguments: args }, undefined, { signal, timeout: 120_000 });
  const parts: string[] = [];
  for (const c of r.content ?? []) {
    if (c.type === 'text') parts.push(c.text);
    else if (c.type === 'resource' && c.resource?.text) parts.push(c.resource.text);
    else if (c.type === 'image') parts.push(`[image ${c.mimeType}, ${String(c.data ?? '').length} base64 chars]`);
    else parts.push(JSON.stringify(c).slice(0, 2000));
  }
  if (r.structuredContent && !parts.length) parts.push(JSON.stringify(r.structuredContent));
  return { text: parts.join('\n').slice(0, 60_000), isError: !!r.isError };
}

export async function listServers(userId: string): Promise<McpServerRow[]> {
  return q<McpServerRow>('SELECT * FROM mcp_servers WHERE user_id=$1 ORDER BY created_at', [userId]);
}

/** Model-facing name: mcp_<6 hex of server id>_<tool>, limited to 64 chars of [A-Za-z0-9_-]. */
export function mcpToolName(serverId: string, tool: string): string {
  return `mcp_${serverId.replace(/-/g, '').slice(0, 6)}_${tool.replace(/[^A-Za-z0-9_-]/g, '_')}`.slice(0, 64);
}
