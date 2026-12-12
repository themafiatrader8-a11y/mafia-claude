import { z } from 'zod';
import { getSettings } from '../lib/settings.js';
import { htmlToText, safeFetch } from '../lib/netguard.js';
import { untrusted, type ToolDef } from './types.js';
import { geminiGenerate, mediaConns } from './media.js';

const SearchIn = z.object({ query: z.string().min(1).max(400), max_results: z.number().int().min(1).max(10).optional() });

interface Hit { title: string; url: string; snippet: string }

/** Free, keyless endpoints. Overridable so tests (and self-hosters) can point them elsewhere. */
const DDG_URL = () => process.env.FREE_DDG_URL ?? 'https://html.duckduckgo.com/html/';
const WIKI_URL = () => process.env.FREE_WIKI_URL ?? 'https://{lang}.wikipedia.org/w/api.php';
const UA = 'MAFIA-CLAUDE/0.1 (open-source assistant; https://github.com/themafiatrader8-a11y/mafia-claude)';

const decodeHtml = (s: string) => s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(+n)).replace(/\s+/g, ' ').trim();

/** Parses DuckDuckGo's no-JavaScript results page. Exported for tests. */
export function parseDuckDuckGo(html: string, n: number): Hit[] {
  const hits: Hit[] = [];
  const re = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<a[^>]*class="result__a"|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && hits.length < n) {
    let url = m[1].replace(/&amp;/g, '&');
    const redirect = url.match(/[?&]uddg=([^&]+)/);
    if (redirect) url = decodeURIComponent(redirect[1]);
    if (url.startsWith('//')) url = `https:${url}`;
    if (!/^https?:\/\//.test(url) || /duckduckgo\.com\/y\.js/.test(url)) continue; // skip ads
    const snip = m[3].match(/class="result__snippet"[^>]*>([\s\S]*?)<\/(a|div|td)>/);
    hits.push({ title: decodeHtml(m[2]), url, snippet: snip ? decodeHtml(snip[1]) : '' });
  }
  return hits;
}

async function duckDuckGo(query: string, n: number, signal: AbortSignal): Promise<Hit[]> {
  const r = await fetch(DDG_URL(), { method: 'POST', signal,
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'Mozilla/5.0 (compatible; MAFIA-CLAUDE/0.1)', accept: 'text/html' },
    body: new URLSearchParams({ q: query, kl: 'wt-wt' }).toString() });
  if (!r.ok) throw new Error(`DuckDuckGo HTTP ${r.status}`);
  const html = await r.text();
  if (/anomaly-modal|challenge-form|bots use DuckDuckGo/i.test(html)) throw new Error('DuckDuckGo asked for a bot check (too many searches from this server)');
  return parseDuckDuckGo(html, n);
}

async function wikipedia(query: string, n: number, signal: AbortSignal, lang = 'en'): Promise<Hit[]> {
  const base = WIKI_URL().replace('{lang}', lang);
  const r = await fetch(`${base}?action=query&list=search&format=json&utf8=1&srlimit=${n}&srsearch=${encodeURIComponent(query)}`, { signal, headers: { 'user-agent': UA } });
  if (!r.ok) throw new Error(`Wikipedia HTTP ${r.status}`);
  const j: any = await r.json();
  const site = base.replace(/\/w\/api\.php$/, '');
  return (j.query?.search ?? []).map((x: any) => ({ title: x.title, url: `${site}/wiki/${encodeURIComponent(String(x.title).replace(/ /g, '_'))}`, snippet: decodeHtml(x.snippet ?? '') }));
}

/**
 * Google Search through the user's own Gemini key. Gemini 2.5 Flash-Lite includes grounding with
 * Google Search on the FREE tier (500 requests/day, shared with its chat limit; ai.google.dev pricing,
 * checked 2026-12-12). Newer Flash models have no free grounding, so the model is fixed here.
 */
const GROUNDING_MODEL = () => process.env.FREE_GROUNDING_MODEL ?? 'gemini-2.5-flash-lite';
async function geminiGoogleSearch(userId: string, query: string, n: number, signal: AbortSignal): Promise<Hit[]> {
  const g = (await mediaConns(userId)).gemini;
  if (!g) throw new Error('no Gemini key for Google Search');
  const j = await geminiGenerate(g, GROUNDING_MODEL(), {
    contents: [{ role: 'user', parts: [{ text: `Search the web and summarise the most relevant, current results for: ${query}` }] }],
    tools: [{ google_search: {} }],
  }, signal).catch((e: any) => { throw new Error(`Gemini Google Search: ${e.status ? `HTTP ${e.status} ` : ''}${e.message}`.trim()); });
  const cand = j?.candidates?.[0];
  const answer = (cand?.content?.parts ?? []).map((p: any) => p.text ?? '').join('').trim();
  const chunks: any[] = cand?.groundingMetadata?.groundingChunks ?? [];
  const hits: Hit[] = chunks.filter((c) => c.web?.uri).slice(0, n)
    .map((c) => ({ title: String(c.web.title ?? c.web.uri), url: String(c.web.uri), snippet: '' }));
  if (!hits.length && !answer) throw new Error('Gemini Google Search returned nothing');
  // The summary is the useful part; links are Google redirect URLs that browse_page can open.
  return [{ title: `Google Search summary for "${query}"`, url: hits[0]?.url ?? 'https://www.google.com/search?q=' + encodeURIComponent(query), snippet: answer.slice(0, 3000) }, ...hits];
}

/** Free search with no key: DuckDuckGo first, then Google Search via a free Gemini key, then Wikipedia. */
async function freeSearch(query: string, n: number, signal: AbortSignal, userId?: string): Promise<Hit[]> {
  let why = '';
  try { const h = await duckDuckGo(query, n, signal); if (h.length) return h; why = 'DuckDuckGo found nothing'; } catch (e: any) { why = e.message; }
  if (userId) {
    try { const h = await geminiGoogleSearch(userId, query, n, signal); if (h.length) return h; } catch (e: any) { why += `; ${e.message}`; }
  }
  const w = await wikipedia(query, n, signal).catch((e) => { throw new Error(`${why}; Wikipedia: ${e.message}`); });
  return w.map((h) => ({ ...h, snippet: `${h.snippet} [Wikipedia only: ${why}]`.trim() }));
}

/** Provider in effect: nothing chosen = free search. Only an explicit "off" turns search off. */
export function effectiveSearch(p: string | null | undefined): string { return p ? p : 'free'; }

async function runSearch(userId: string, query: string, n: number, signal: AbortSignal): Promise<Hit[]> {
  const { data, secrets } = await getSettings(userId);
  const prov = effectiveSearch(data.search?.provider);
  if (prov === 'free') return freeSearch(query, n, signal, userId);
  if (prov === 'duckduckgo') return duckDuckGo(query, n, signal);
  if (prov === 'wikipedia') return wikipedia(query, n, signal);
  if (prov === 'tavily') {
    const r = await fetch('https://api.tavily.com/search', { method: 'POST', signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${secrets.tavily_key}` },
      body: JSON.stringify({ query, max_results: n, search_depth: 'basic' }) });
    if (!r.ok) throw new Error(`Tavily HTTP ${r.status}`);
    const j: any = await r.json();
    return (j.results ?? []).map((x: any) => ({ title: x.title, url: x.url, snippet: x.content ?? '' }));
  }
  if (prov === 'brave') {
    const r = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${n}`, { signal,
      headers: { accept: 'application/json', 'x-subscription-token': secrets.brave_key ?? '' } });
    if (!r.ok) throw new Error(`Brave Search HTTP ${r.status}`);
    const j: any = await r.json();
    return (j.web?.results ?? []).map((x: any) => ({ title: x.title, url: x.url, snippet: (x.description ?? '').replace(/<[^>]+>/g, '') }));
  }
  if (prov === 'searxng') {
    const base = (data.search?.baseUrl ?? '').replace(/\/+$/, '');
    const r = await fetch(`${base}/search?q=${encodeURIComponent(query)}&format=json`, { signal });
    if (!r.ok) throw new Error(`SearXNG HTTP ${r.status}`);
    const j: any = await r.json();
    return (j.results ?? []).slice(0, n).map((x: any) => ({ title: x.title, url: x.url, snippet: x.content ?? '' }));
  }
  throw new Error('No web search provider is connected');
}

export async function searchAvailable(userId: string) {
  const { data, secrets } = await getSettings(userId);
  const p = effectiveSearch(data.search?.provider);
  if (p === 'free') return { ok: true, note: 'Free search: DuckDuckGo, then Google Search through your free Gemini key (500 a day) if DuckDuckGo blocks the server, then Wikipedia. No extra key needed.' };
  if (p === 'duckduckgo' || p === 'wikipedia') return { ok: true, note: 'Free, no key.' };
  if (p === 'tavily' && secrets.tavily_key) return { ok: true };
  if (p === 'brave' && secrets.brave_key) return { ok: true };
  if (p === 'searxng' && data.search?.baseUrl) return { ok: true };
  if (p === 'off') return { ok: false, reason: 'Web search is turned off (Settings → Web search).' };
  return { ok: false, reason: 'No web search provider connected (Settings → Web search).' };
}

export const webSearch: ToolDef<typeof SearchIn> = {
  id: 'web_search',
  name: 'Web search',
  description: 'Search the public web. Returns titles, URLs and snippets. Use for current events, facts you are unsure of, prices, docs. Follow up with browse_page to read a result.',
  category: 'research',
  input: SearchIn,
  schema: { type: 'object', properties: { query: { type: 'string', description: 'Search query' }, max_results: { type: 'integer', minimum: 1, maximum: 10 } }, required: ['query'] },
  auth: 'None by default (free DuckDuckGo + Wikipedia). Optional: Tavily/Brave key or your own SearXNG URL in Settings.',
  permission: 'auto',
  available: ({ userId }) => searchAvailable(userId),
  async run(args, ctx) {
    const hits = await runSearch(ctx.userId, args.query, args.max_results ?? 6, ctx.signal);
    const body = hits.map((h, i) => `[${i + 1}] ${h.title}\n${h.url}\n${h.snippet}`).join('\n\n') || 'No results.';
    return { content: untrusted(`web_search:${args.query}`, body), display: { sources: hits.map((h) => ({ title: h.title, url: h.url })) } };
  },
};

const BrowseIn = z.object({ url: z.string().url().max(2000), max_chars: z.number().int().min(500).max(60000).optional() });

export const browsePage: ToolDef<typeof BrowseIn> = {
  id: 'browse_page',
  name: 'Browse web page',
  description: 'Open a public web page (http/https) and return its readable text. Use to read sources found by web_search or links the user gives.',
  category: 'research',
  input: BrowseIn,
  schema: { type: 'object', properties: { url: { type: 'string' }, max_chars: { type: 'integer', minimum: 500, maximum: 60000 } }, required: ['url'] },
  auth: 'None. Private/local network addresses are blocked.',
  permission: 'auto',
  available: async () => ({ ok: true }),
  async run(args, ctx) {
    const { res, body } = await safeFetch(args.url, { headers: { 'user-agent': 'MAFIA-CLAUDE/0.1 (+assistant browsing)', accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5' } }, ctx.signal);
    if (!res.ok) return { content: `HTTP ${res.status} when opening ${args.url}`, isError: true };
    const type = res.headers.get('content-type') ?? '';
    const raw = body.toString('utf8');
    const { title, text } = type.includes('html') ? htmlToText(raw) : { title: args.url, text: raw };
    const max = args.max_chars ?? 15000;
    const clipped = text.length > max ? `${text.slice(0, max)}\n…[truncated, ${text.length - max} more chars]` : text;
    return { content: untrusted(args.url, `Title: ${title}\n\n${clipped}`), display: { sources: [{ title: title || args.url, url: args.url }] } };
  },
};

const ApiIn = z.object({
  url: z.string().url().max(2000),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.string().max(100_000).optional(),
});

export const callApi: ToolDef<typeof ApiIn> = {
  id: 'call_api',
  name: 'Call external API',
  description: 'Make an HTTP request to a public JSON/REST API and return status and body. GET runs automatically; POST/PUT/PATCH/DELETE need the user\'s approval.',
  category: 'automation',
  input: ApiIn,
  schema: { type: 'object', properties: {
    url: { type: 'string' }, method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
    headers: { type: 'object', additionalProperties: { type: 'string' } }, body: { type: 'string' } }, required: ['url'] },
  auth: 'None stored. The user must provide any API credentials in the chat.',
  permission: 'auto',
  needsConfirm: (a) => (a.method ?? 'GET') !== 'GET',
  available: async () => ({ ok: true }),
  async run(args, ctx) {
    const { res, body } = await safeFetch(args.url, { method: args.method ?? 'GET', headers: args.headers, body: args.body, maxBytes: 1_000_000 }, ctx.signal);
    const text = body.toString('utf8');
    return { content: untrusted(args.url, `HTTP ${res.status}\n${text.slice(0, 30000)}`), isError: !res.ok };
  },
};
