/** Thin API client. All calls send the CSRF header and the session cookie. */
export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, credentials: 'same-origin', headers: { 'x-mafia-csrf': '1' } };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) { (init.headers as any)['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(`/api${path}`, init);
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  if (!res.ok) throw new ApiError(res.status, json?.error ?? `Request failed (${res.status})`, json?.code);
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

/** POST and read the server-sent event stream. */
export async function streamPost(path: string, body: unknown, onEvent: (e: StreamEvent) => void, signal?: AbortSignal): Promise<void> {
  const res = await fetch(`/api${path}`, { method: 'POST', signal, credentials: 'same-origin',
    headers: { 'x-mafia-csrf': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok || !res.body) {
    let msg = `Request failed (${res.status})`;
    try { msg = (await res.json()).error ?? msg; } catch { /* ignore */ }
    throw new ApiError(res.status, msg);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
      for (const line of chunk.split('\n')) if (line.startsWith('data: ')) { try { onEvent(JSON.parse(line.slice(6))); } catch { /* skip */ } }
    }
  }
}

export interface User { id: string; email: string; name: string }
export interface ChatSummary { id: string; title: string; project_id: string | null; updated_at: string }
export interface Msg { id: string; seq: string; role: 'user' | 'assistant' | 'tool'; status: string; meta: any; content: any; created_at: string }
export interface Project { id: string; name: string; instructions: string; chat_count?: number; file_count?: number; updated_at: string }
