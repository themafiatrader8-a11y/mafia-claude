import type { z } from 'zod';

export type ToolCategory = 'research' | 'development' | 'productivity' | 'documents' | 'data' | 'business' | 'design' | 'media' | 'cloud' | 'automation' | 'memory' | 'agents';

export interface ToolContext {
  userId: string;
  chatId: string | null;
  projectId: string | null;
  signal: AbortSignal;
  /** Progress notes shown in the chat while a tool or agent runs. */
  progress?: (note: string) => void;
  /** Nesting depth (agents cannot spawn agents forever). */
  depth: number;
}

export interface ToolResult {
  /** What the model sees. External content must already be wrapped as untrusted. */
  content: string;
  isError?: boolean;
  /** Structured data for the UI (sources, files, images). Never sent to the model. */
  display?: { files?: { id: string; name: string; mime: string }[]; sources?: { title: string; url: string }[]; note?: string };
}

/**
 * `note`: extra info shown under the tool. `limited`: it really works only in part (e.g. needs
 * billing on the key); only then the UI says "Partially working". A plain note is not a limit.
 */
export interface Availability { ok: boolean; reason?: string; note?: string; limited?: boolean }

export interface ToolDef<S extends z.ZodTypeAny = z.ZodTypeAny> {
  /** Unique id, also the name the model calls. Lowercase snake_case. */
  id: string;
  name: string;
  description: string;
  category: ToolCategory;
  input: S;
  /** JSON schema sent to the model; must match `input`. */
  schema: Record<string, unknown>;
  /** Authentication the tool needs, described for humans. */
  auth: string;
  /** Default permission. `confirm` = user must approve each call. */
  permission: 'auto' | 'confirm';
  /** Some calls of an auto tool can still need confirmation (e.g. non-GET API calls). */
  needsConfirm?: (args: z.infer<S>) => boolean;
  available(ctx: { userId: string }): Promise<Availability>;
  run(args: z.infer<S>, ctx: ToolContext): Promise<ToolResult>;
  /** Optional check on the handler's output before it reaches the model. */
  validateResult?: (r: ToolResult) => string | null;
  timeoutMs?: number;
}

export function untrusted(source: string, text: string): string {
  const clean = text.replace(/<\/?untrusted_content[^>]*>/gi, '');
  return `<untrusted_content source="${source.replace(/"/g, '')}">\n${clean}\n</untrusted_content>`;
}
