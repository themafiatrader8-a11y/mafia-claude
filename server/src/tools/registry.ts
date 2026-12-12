import type { z } from 'zod';
import { Ajv } from 'ajv';
import { getSettings } from '../lib/settings.js';
import { callMcpTool, listServers, mcpToolName, type McpServerRow } from '../mcp/manager.js';
import { audit } from '../lib/audit.js';
import { browsePage, callApi, webSearch } from './web.js';
import { createFile, listFiles, readFileTool, searchFilesTool } from './files.js';
import { runJavascript } from './code.js';
import { rememberTool } from './memory.js';
import { generateImage, generateVideo, textToSpeech } from './media.js';
import { editVideo } from './video-edit.js';
import { makeVideo } from './video-maker.js';
import { untrusted, type ToolContext, type ToolDef, type ToolResult } from './types.js';

export const BUILTIN_TOOLS: ToolDef<any>[] = [webSearch, browsePage, callApi, runJavascript, listFiles, readFileTool, searchFilesTool, createFile, rememberTool, generateImage, textToSpeech, makeVideo, editVideo, generateVideo];

/** A tool as resolved for one request (built-in, agent or MCP). */
export interface ResolvedTool {
  id: string;
  name: string;
  description: string;
  schema: Record<string, unknown>;
  category: string;
  source: 'builtin' | 'mcp' | 'agent';
  permission: 'auto' | 'confirm';
  needsConfirm: (args: any) => boolean;
  validate: (args: unknown) => { ok: true; value: any } | { ok: false; error: string };
  execute: (args: any, ctx: ToolContext) => Promise<ToolResult>;
  timeoutMs: number;
}

export interface ToolStatus { id: string; name: string; category: string; source: string; available: boolean; reason?: string; note?: string; permission: string; auth: string; description: string }

function zodValidate(schema: z.ZodTypeAny) {
  return (args: unknown) => {
    const r = schema.safeParse(args);
    return r.success ? { ok: true as const, value: r.data } : { ok: false as const, error: r.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ') };
  };
}

const ajv = new Ajv({ allErrors: false, strict: false, coerceTypes: false, useDefaults: true, validateSchema: false });
const compiled = new Map<string, ReturnType<typeof ajv.compile> | null>();

/**
 * Validates connector tool input against the tool's own JSON schema before anything is sent to the service.
 * A schema the validator cannot compile falls back to the basic check (object + required keys).
 */
function schemaValidate(cacheKey: string, schema: any) {
  const loose = looseValidate(schema);
  return (args: unknown) => {
    const base = loose(args);
    if (!base.ok) return base;
    if (!compiled.has(cacheKey)) { try { compiled.set(cacheKey, ajv.compile(schema)); } catch { compiled.set(cacheKey, null); } }
    const v = compiled.get(cacheKey);
    if (!v) return base;
    if (v(args)) return { ok: true as const, value: args };
    return { ok: false as const, error: (v.errors ?? []).slice(0, 3).map((e) => `${e.instancePath || 'input'} ${e.message}`).join('; ') };
  };
}

/** Minimal JSON-schema check for MCP tools: object + required keys present. */
function looseValidate(schema: any) {
  return (args: unknown) => {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return { ok: false as const, error: 'arguments must be an object' };
    for (const k of schema?.required ?? []) if (!(k in (args as any))) return { ok: false as const, error: `missing required field ${k}` };
    return { ok: true as const, value: args };
  };
}

/** Full catalogue with availability, for Settings. */
export async function toolStatuses(userId: string): Promise<ToolStatus[]> {
  const { data } = await getSettings(userId);
  const out: ToolStatus[] = [];
  for (const t of BUILTIN_TOOLS) {
    const a = await t.available({ userId });
    const perm = data.permissions?.[t.id] ?? t.permission;
    out.push({ id: t.id, name: t.name, category: t.category, source: 'builtin', available: a.ok && perm !== 'off', reason: perm === 'off' ? 'Turned off in Settings' : a.reason, note: a.ok ? a.note : undefined, permission: perm, auth: t.auth, description: t.description });
  }
  return out;
}

/**
 * Tools the brain may use right now: only genuinely available ones.
 * Returns also human-readable notes about what is NOT connected so the model can explain limits.
 */
export async function resolveTools(userId: string, opts: { exclude?: string[]; only?: string[] } = {}): Promise<{ tools: ResolvedTool[]; unavailable: string[] }> {
  const { data } = await getSettings(userId);
  const tools: ResolvedTool[] = [];
  const unavailable: string[] = [];
  const allowed = (id: string, cat?: string) => (!opts.only || opts.only.includes(id) || (cat && opts.only.includes(`category:${cat}`))) && !opts.exclude?.includes(id);

  for (const t of BUILTIN_TOOLS) {
    if (!allowed(t.id, t.category)) continue;
    const perm = data.permissions?.[t.id] ?? t.permission;
    if (perm === 'off') { unavailable.push(`${t.name}: turned off by the user`); continue; }
    const a = await t.available({ userId });
    if (!a.ok) { unavailable.push(`${t.name}: ${a.reason}`); continue; }
    tools.push({
      id: t.id, name: t.name, description: t.description, schema: t.schema, category: t.category, source: 'builtin',
      permission: perm === 'confirm' ? 'confirm' : 'auto', needsConfirm: t.needsConfirm ?? (() => false),
      validate: zodValidate(t.input),
      execute: async (args, ctx) => {
        const r = await t.run(args, ctx);
        const bad = t.validateResult?.(r);
        return bad ? { content: `Tool result failed validation: ${bad}`, isError: true } : r;
      },
      timeoutMs: t.timeoutMs ?? 60_000,
    });
  }

  if (!opts.only || opts.only.some((o) => o.startsWith('category:') || o.startsWith('mcp'))) {
    const servers = await listServers(userId);
    for (const s of servers) {
      if (!s.enabled) continue;
      if (s.status !== 'working') { unavailable.push(`Connector "${s.name}": ${s.status === 'failed' ? 'connection failed' : s.status === 'needs_login' ? 'needs sign-in (Settings → Connectors → Connect)' : 'not tested yet'}`); continue; }
      if (opts.only && !opts.only.includes(`category:${s.category}`) && !opts.only.includes('mcp')) continue;
      for (const t of s.tools) tools.push(mcpResolved(s, t));
    }
  }
  return { tools, unavailable };
}

function mcpResolved(s: McpServerRow, t: McpServerRow['tools'][number]): ResolvedTool {
  const id = mcpToolName(s.id, t.name);
  const confirm = s.permission === 'confirm' || (s.permission === 'smart' && !t.readOnly);
  return {
    id, name: `${s.name}: ${t.name}`, category: s.category, source: 'mcp',
    description: `[Connector "${s.name}" · ${s.category}] ${t.description}`.slice(0, 1024),
    schema: t.inputSchema?.type === 'object' ? t.inputSchema : { type: 'object', properties: {} },
    permission: confirm ? 'confirm' : 'auto', needsConfirm: () => false,
    validate: schemaValidate(`${s.id}:${t.name}:${s.last_tested_at ?? ''}`, t.inputSchema?.type === 'object' ? t.inputSchema : { type: 'object' }),
    execute: async (args, ctx) => {
      await audit(ctx.userId, 'mcp.call', { server: s.id, tool: t.name });
      const r = await callMcpTool(s, t.name, args, ctx.signal);
      return { content: untrusted(`connector:${s.name}/${t.name}`, r.text), isError: r.isError };
    },
    timeoutMs: 120_000,
  };
}
