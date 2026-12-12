/** Provider-neutral message and streaming types used by the central brain. */

export type Part = { type: 'text'; text: string } | { type: 'image'; mime: string; data: string /* base64 */ };

/** providerData carries opaque fields a provider needs back verbatim (e.g. Gemini thought signatures). */
export interface ToolCall { id: string; name: string; args: Record<string, unknown>; providerData?: Record<string, unknown> }

export type NormMessage =
  | { role: 'user'; parts: Part[] }
  | { role: 'assistant'; text: string; toolCalls: ToolCall[]; providerData?: { kind: string; anthropicThinking?: unknown[] } }
  | { role: 'tool'; toolCallId: string; name: string; content: string; isError: boolean };

export interface ToolSpec { name: string; description: string; schema: Record<string, unknown> }

export interface ChatRequest {
  model: string;
  system: string;
  messages: NormMessage[];
  tools: ToolSpec[];
  maxTokens: number;
  signal?: AbortSignal;
}

export interface RateLimitInfo {
  requestsRemaining?: number;
  tokensRemaining?: number;
  resetAt?: string;
  retryAfterSec?: number;
}

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'usage'; input: number; output: number }
  | { type: 'ratelimit'; info: RateLimitInfo }
  | { type: 'provider_data'; data: { kind: string; anthropicThinking?: unknown[] } }
  | { type: 'done'; stopReason: string };

export interface ProviderConn {
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string | null;
  /** Saved provider row id; lets sign-in providers persist refreshed tokens. */
  providerId?: string;
}

export type ProviderKind = 'anthropic' | 'openai' | 'gemini' | 'groq' | 'openai_compatible' | 'ollama' | 'chatgpt';

export interface ModelInfo { id: string; label?: string; vision?: boolean; /** USD per 1M tokens, when the provider publishes it (OpenRouter). */ price?: { in: number; out: number } }

export interface ProviderAdapter {
  kind: ProviderKind;
  listModels(conn: ProviderConn, signal?: AbortSignal): Promise<ModelInfo[]>;
  stream(conn: ProviderConn, req: ChatRequest): AsyncGenerator<StreamEvent>;
}

export class ProviderError extends Error {
  constructor(message: string, public status?: number, public retryable = false, public rateLimit?: RateLimitInfo) {
    super(message);
  }
}
