/** A real MCP server (official SDK, Streamable HTTP) used as a test fixture. */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

export async function startMcpServer(requiredToken = 'secret-token') {
  const calls: string[] = [];
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${requiredToken}`) { res.writeHead(401); res.end('unauthorized'); return; }
    let raw = '';
    for await (const c of req) raw += c;
    const mcp = new McpServer({ name: 'test-mcp', version: '1.0.0' });
    mcp.registerTool('echo_upper', { description: 'Upper-cases text', inputSchema: { text: z.string() }, annotations: { readOnlyHint: true } },
      async ({ text }) => { calls.push(`echo_upper:${text}`); return { content: [{ type: 'text', text: text.toUpperCase() }] }; });
    mcp.registerTool('delete_item', { description: 'Deletes an item', inputSchema: { id: z.string() }, annotations: { destructiveHint: true } },
      async ({ id }) => { calls.push(`delete_item:${id}`); return { content: [{ type: 'text', text: `deleted ${id}` }] }; });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/mcp`, calls, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}
