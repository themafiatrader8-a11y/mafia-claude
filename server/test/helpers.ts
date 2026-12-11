import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApp } from '../src/app.js';
import { migrate } from '../src/db/migrate.js';
import { pool } from '../src/db/pool.js';

export async function startApp() {
  await migrate();
  await pool.query('TRUNCATE users, audit_log RESTART IDENTITY CASCADE');
  const server: Server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  return { base, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

/** Minimal browser-like client: keeps the session cookie and sends the CSRF header. */
export class Client {
  cookie = '';
  constructor(public base: string) {}
  async req(method: string, path: string, body?: unknown, opts: { csrf?: boolean; raw?: boolean } = {}) {
    const headers: Record<string, string> = {};
    if (this.cookie) headers.cookie = this.cookie;
    if (opts.csrf !== false) headers['x-mafia-csrf'] = '1';
    let payload: any;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(this.base + path, { method, headers, body: payload });
    const sc = res.headers.get('set-cookie');
    if (sc) this.cookie = sc.split(';')[0];
    if (opts.raw) return res as any;
    const text = await res.text();
    let json: any; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  }
  get(p: string) { return this.req('GET', p); }
  post(p: string, b?: unknown) { return this.req('POST', p, b ?? {}); }
  patch(p: string, b: unknown) { return this.req('PATCH', p, b); }
  put(p: string, b: unknown) { return this.req('PUT', p, b); }
  del(p: string) { return this.req('DELETE', p); }

  /** POST that returns SSE events as an array. Optional onEvent can abort early. */
  async stream(path: string, body: unknown, onEvent?: (e: any) => void | 'stop') {
    const ctrl = new AbortController();
    const res: Response = await fetch(this.base + path, { method: 'POST', signal: ctrl.signal,
      headers: { cookie: this.cookie, 'x-mafia-csrf': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok) return { status: res.status, events: [], error: await res.json() };
    const events: any[] = [];
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (!line) continue;
          const ev = JSON.parse(line.slice(6));
          events.push(ev);
          if (onEvent?.(ev) === 'stop') { ctrl.abort(); return { status: res.status, events }; }
        }
      }
    } catch (e: any) { if (e.name !== 'AbortError') throw e; }
    return { status: res.status, events };
  }
}

export function textOf(events: any[]): string {
  return events.filter((e) => e.type === 'text').map((e) => e.delta).join('');
}
