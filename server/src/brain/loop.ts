import { routeStream, type RoutedEvent } from '../providers/router.js';
import type { TaskKind } from '../providers/catalog.js';
import type { NormMessage, ToolCall, ToolSpec } from '../providers/types.js';
import type { ResolvedTool } from '../tools/registry.js';
import type { ToolContext, ToolResult } from '../tools/types.js';

export const MAX_OUTPUT_TOKENS = Number(process.env.MAX_OUTPUT_TOKENS ?? 8192);

export function toSpecs(tools: ResolvedTool[]): ToolSpec[] {
  return tools.map((t) => ({ name: t.id, description: t.description, schema: t.schema }));
}

/** One model call: streams events out, returns the assistant text + tool calls. */
export async function* modelTurn(userId: string, task: TaskKind, system: string, messages: NormMessage[], tools: ResolvedTool[], signal: AbortSignal)
  : AsyncGenerator<RoutedEvent, { text: string; toolCalls: ToolCall[]; stopReason: string; providerData?: any; route?: { providerLabel: string; model: string; providerKind: string } }> {
  let text = '';
  const toolCalls: ToolCall[] = [];
  let stopReason = 'end_turn';
  let route: { providerLabel: string; model: string; providerKind: string } | undefined;
  let providerData: any;
  for await (const ev of routeStream(userId, task, { system, messages, tools: toSpecs(tools), maxTokens: MAX_OUTPUT_TOKENS, signal })) {
    if (ev.type === 'route') { route = { providerLabel: ev.providerLabel, model: ev.model, providerKind: ev.providerKind }; text = ''; toolCalls.length = 0; }
    if (ev.type === 'text') text += ev.delta;
    if (ev.type === 'tool_call') toolCalls.push(ev.call);
    if (ev.type === 'done') stopReason = ev.stopReason;
    if (ev.type === 'provider_data') providerData = ev.data;
    yield ev;
  }
  return { text, toolCalls, stopReason, route, providerData };
}

/** Validate + execute one tool call with timeout. Errors become error results the model can recover from. */
export async function executeTool(tool: ResolvedTool | undefined, call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
  if (!tool) return { content: `Tool "${call.name}" is not available. Use only the tools you were given.`, isError: true };
  if ('__invalid_json' in call.args) return { content: 'Your tool arguments were not valid JSON. Retry with valid JSON.', isError: true };
  const v = tool.validate(call.args);
  if (!v.ok) return { content: `Invalid arguments: ${v.error}. Fix them and retry.`, isError: true };
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  ctx.signal.addEventListener('abort', onAbort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<ToolResult>((resolve) => {
      timer = setTimeout(() => { ctrl.abort(); resolve({ content: `Tool timed out after ${tool.timeoutMs / 1000}s.`, isError: true }); }, tool.timeoutMs);
    });
    return await Promise.race([tool.execute(v.value, { ...ctx, signal: ctrl.signal }), timeout]);
  } catch (e: any) {
    return { content: `Tool error: ${String(e?.message ?? e).slice(0, 500)}`, isError: true };
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener('abort', onAbort);
  }
}
