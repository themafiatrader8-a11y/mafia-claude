import dns from 'node:dns/promises';
import net from 'node:net';
import { config } from '../config.js';

function privateV4(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}
function privateV6(ip: string): boolean {
  const l = ip.toLowerCase();
  if (l.startsWith('::ffff:')) return privateV4(l.slice(7));
  return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80');
}

/** Blocks requests to localhost / private networks (SSRF) unless ALLOW_PRIVATE_FETCH=1. */
export async function assertPublicUrl(raw: string): Promise<URL> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('Invalid URL'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Only http and https URLs are allowed');
  if (u.username || u.password) throw new Error('URLs with credentials are not allowed');
  if (config.allowPrivateFetch) return u;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((r) => r.address);
  for (const ip of ips) {
    if (net.isIPv4(ip) ? privateV4(ip) : privateV6(ip)) throw new Error('Access to private or local network addresses is blocked');
  }
  return u;
}

/** fetch with SSRF check on every redirect hop, timeout and size cap. */
export async function safeFetch(url: string, init: RequestInit & { maxBytes?: number; timeoutMs?: number } = {}, signal?: AbortSignal): Promise<{ res: Response; body: Buffer }> {
  let current = url;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), init.timeoutMs ?? 20_000);
  signal?.addEventListener('abort', () => ctrl.abort(), { once: true });
  try {
    for (let hop = 0; hop < 5; hop++) {
      await assertPublicUrl(current);
      const res = await fetch(current, { ...init, redirect: 'manual', signal: ctrl.signal });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        current = new URL(res.headers.get('location')!, current).toString();
        continue;
      }
      const max = init.maxBytes ?? 3_000_000;
      const chunks: Buffer[] = [];
      let total = 0;
      if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          total += value.length;
          if (total > max) { await reader.cancel(); break; }
          chunks.push(Buffer.from(value));
        }
      }
      return { res, body: Buffer.concat(chunks) };
    }
    throw new Error('Too many redirects');
  } finally { clearTimeout(timer); }
}

/** Very small HTML → readable text extraction. */
export function htmlToText(html: string): { title: string; text: string } {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').trim();
  let s = html
    .replace(/<(script|style|noscript|svg|iframe|template)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)[^>]*>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n• ')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, '$2')
    .replace(/<[^>]+>/g, ' ');
  s = s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(+n));
  s = s.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join('\n');
  return { title: title.replace(/\s+/g, ' '), text: s };
}
