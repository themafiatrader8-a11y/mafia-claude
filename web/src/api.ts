/** Thin API client. All calls send the CSRF header and the session cookie. */
export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, credentials: 'same-origin', headers: { 'x-mafia-csrf': '1' } };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) { (init.headers as any)['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  let res: Response;
  try { res = await fetch(`/api${path}`, init); } catch { throw new ApiError(0, 'Can\'t reach the server. Check your internet and try again.', 'network'); }
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  if (!res.ok) {
    const msg = res.status >= 502 && res.status <= 504 && !json?.error ? 'The server is waking up or restarting. Wait a few seconds and try again.' : json?.error ?? `Request failed (${res.status})`;
    throw new ApiError(res.status, msg, json?.code);
  }
  return json as T;
}

export const api = {
  get: <T = any>(p: string) => req<T>('GET', p),
  post: <T = any>(p: string, b: unknown = {}) => req<T>('POST', p, b),
  patch: <T = any>(p: string, b: unknown) => req<T>('PATCH', p, b),
  put: <T = any>(p: string, b: unknown) => req<T>('PUT', p, b),
  del: <T = any>(p: string) => req<T>('DELETE', p),
};

export type StreamEvent = { type: string; [k: string]: any };

/** POST (or GET) and read the server-sent event stream. */
export async function streamPost(path: string, body: unknown, onEvent: (e: StreamEvent) => void, signal?: AbortSignal, method: 'POST' | 'GET' = 'POST'): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { method, signal, credentials: 'same-origin',
      headers: { 'x-mafia-csrf': '1', ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) }, body: method === 'POST' ? JSON.stringify(body) : undefined });
  } catch (e: any) {
    if (e?.name === 'AbortError') throw e;
    throw new ApiError(0, NETWORK_ERROR, 'network');
  }
  if (!res.ok || !res.body) {
    let msg = `Request failed (${res.status})`;
    let code: string | undefined;
    try { const j = await res.json(); msg = j.error ?? msg; code = j.code; } catch { /* ignore */ }
    if (res.status >= 502 && res.status <= 504) msg = 'The server is waking up or restarting. Wait a few seconds and tap Retry.';
    throw new ApiError(res.status, msg, code);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try { chunk = await reader.read(); } catch (e: any) {
      if (e?.name === 'AbortError') throw e;
      throw new ApiError(0, NETWORK_ERROR, 'network');
    }
    const { value, done } = chunk;
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const part = buf.slice(0, i); buf = buf.slice(i + 2);
      for (const line of part.split('\n')) if (line.startsWith('data: ')) { try { onEvent(JSON.parse(line.slice(6))); } catch { /* skip */ } }
    }
  }
}

export const NETWORK_ERROR = 'Connection lost. Check your internet; the reply keeps going on the server and will show up here.';

export interface User { id: string; email: string; name: string }
export interface ChatSummary { id: string; title: string; project_id: string | null; updated_at: string }
export interface Msg { id: string; seq: string; role: 'user' | 'assistant' | 'tool'; status: string; meta: any; content: any; created_at: string }
export interface Project { id: string; name: string; instructions: string; chat_count?: number; file_count?: number; updated_at: string }
