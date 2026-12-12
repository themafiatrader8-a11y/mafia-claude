/**
 * MCP connector catalog backed by the official, public MCP Registry
 * (https://registry.modelcontextprotocol.io, free, no key). Only servers that publish a
 * remote (HTTP) endpoint are listed, because this app connects to MCP servers over HTTP.
 */
import { safeFetch } from '../lib/netguard.js';
import { MCP_CATEGORIES } from './manager.js';

export const DEFAULT_REGISTRY = 'https://registry.modelcontextprotocol.io';
export function registryBase(): string {
  return (process.env.MCP_REGISTRY_URL || DEFAULT_REGISTRY).replace(/\/+$/, '');
}

/** One value the user may have to type before connecting (an API key, a URL part…). */
export interface CatalogField {
  key: string;            // 'url:<var>' | 'h:<Header>' | 'h:<Header>:<var>'
  label: string;
  description: string;
  required: boolean;
  secret: boolean;
  placeholder?: string;
  default?: string;
  choices?: string[];
}
export interface CatalogRemote {
  type: string; url: string; fields: CatalogField[];
  headerTemplates?: Record<string, string>;  // header -> value with {var} parts
  fixedHeaders?: Record<string, string>;     // headers the registry gives a fixed value for
}
export interface CatalogEntry {
  id: string;             // registry name, e.g. "io.github.owner/server"
  title: string;
  description: string;
  version: string;
  website?: string;
  repository?: string;
  category: (typeof MCP_CATEGORIES)[number];
  needsKey: boolean;      // at least one required field
  optionalKey: boolean;   // has fields, none required
  remote: CatalogRemote;  // the endpoint we will connect to
}

type Var = { description?: string; isRequired?: boolean; isSecret?: boolean; default?: string; choices?: string[]; placeholder?: string };
type RawHeader = Var & { name: string; value?: string; variables?: Record<string, Var> };
type RawRemote = { type?: string; url?: string; headers?: RawHeader[]; variables?: Record<string, Var> };

const str = (v: unknown, max = 500) => (typeof v === 'string' ? v.slice(0, max) : '');
const HEADER_NAME = /^[A-Za-z0-9-]{1,60}$/;

function varField(key: string, label: string, v: Var): CatalogField {
  return {
    key, label, description: str(v.description), required: !!v.isRequired, secret: !!v.isSecret,
    placeholder: str(v.placeholder, 200) || undefined, default: str(v.default, 500) || undefined,
    choices: Array.isArray(v.choices) ? v.choices.filter((c) => typeof c === 'string').slice(0, 50) : undefined,
  };
}

function remoteFields(r: RawRemote): CatalogField[] {
  const out: CatalogField[] = [];
  for (const [name, v] of Object.entries(r.variables ?? {})) out.push(varField(`url:${name}`, name, v ?? {}));
  for (const h of r.headers ?? []) {
    if (!h || !HEADER_NAME.test(h.name ?? '')) continue;
    const vars = Object.entries(h.variables ?? {});
    if (h.value && vars.length) {
      for (const [name, v] of vars) out.push(varField(`h:${h.name}:${name}`, name, { ...v, isRequired: v?.isRequired ?? h.isRequired, isSecret: v?.isSecret ?? h.isSecret }));
    } else if (!h.value) {
      out.push(varField(`h:${h.name}`, h.name, h));
    } // a fixed header value needs no input
  }
  return out;
}

function pickRemote(remotes: RawRemote[]): RawRemote | null {
  const ok = remotes.filter((r) => r && typeof r.url === 'string' && /^https?:\/\//i.test(r.url));
  return ok.find((r) => r.type === 'streamable-http') ?? ok[0] ?? null;
}

const CATEGORY_WORDS: [CatalogEntry['category'], RegExp][] = [
  ['development', /\b(github|gitlab|code|developer|api docs|sdk|repo|deploy|debug|programming|npm|python)\b/i],
  ['data', /\b(database|sql|postgres|analytics|dataset|bigquery|warehouse|metrics|blockchain|crypto|stock|finance|market)\b/i],
  ['documents', /\b(docs?|document|pdf|notes?|wiki|knowledge|notion|confluence)\b/i],
  ['design', /\b(design|figma|ui|color|icon|font)\b/i],
  ['media', /\b(image|video|audio|music|voice|speech|tts|photo|youtube)\b/i],
  ['cloud', /\b(cloud|aws|azure|gcp|kubernetes|server|hosting|dns|storage)\b/i],
  ['business', /\b(crm|sales|invoice|payment|ecommerce|shop|marketing|ads?|seo|hr|accounting)\b/i],
  ['productivity', /\b(calendar|email|mail|task|todo|project|slack|chat|meeting|schedule)\b/i],
  ['research', /\b(search|research|papers?|arxiv|news|web|scrape|browse|weather|maps?)\b/i],
];
export function guessCategory(text: string): CatalogEntry['category'] {
  for (const [cat, re] of CATEGORY_WORDS) if (re.test(text)) return cat;
  return 'automation';
}

/** Turns one registry record into a catalog entry, or null if it has no usable remote endpoint. */
export function toEntry(raw: any): CatalogEntry | null {
  const s = raw?.server ?? raw;
  if (!s || typeof s.name !== 'string') return null;
  const r = pickRemote(Array.isArray(s.remotes) ? s.remotes : []);
  if (!r) return null;
  const fields = remoteFields(r);
  const headerTemplates: Record<string, string> = {};
  const fixedHeaders: Record<string, string> = {};
  for (const h of r.headers ?? []) {
    if (!h || !HEADER_NAME.test(h.name ?? '') || !h.value) continue;
    if (Object.keys(h.variables ?? {}).length) headerTemplates[h.name] = str(h.value, 2000);
    else fixedHeaders[h.name] = str(h.value, 2000);
  }
  const title = str(s.title, 120) || s.name.split('/').pop() || s.name;
  const description = str(s.description, 400);
  return {
    id: s.name, title, description, version: str(s.version, 40),
    website: str(s.websiteUrl) || undefined, repository: str(s.repository?.url) || undefined,
    category: guessCategory(`${title} ${description}`),
    needsKey: fields.some((f) => f.required), optionalKey: fields.length > 0 && !fields.some((f) => f.required),
    remote: { type: str(r.type, 40) || 'streamable-http', url: r.url!, fields, headerTemplates, fixedHeaders },
  };
}

// ---------- registry access (small in-memory cache) ----------
const cache = new Map<string, { at: number; data: any }>();
const TTL = 10 * 60_000;

async function getJson(path: string): Promise<any> {
  const url = registryBase() + path;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < TTL) return hit.data;
  const { res, body } = await safeFetch(url, { headers: { accept: 'application/json' }, maxBytes: 8 * 1024 * 1024, timeoutMs: 20_000 });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`MCP Registry answered ${res.status}`);
  const data = JSON.parse(body.toString('utf8'));
  cache.set(url, { at: Date.now(), data });
  if (cache.size > 500) cache.delete(cache.keys().next().value!);
  return data;
}
export function clearCatalogCache() { cache.clear(); }

export type CatalogFilter = 'all' | 'nokey' | 'key';
export interface CatalogPage { entries: CatalogEntry[]; nextCursor: string | null; source: string }

/**
 * One page of the catalog. Reads registry pages until it has `want` matching entries
 * (servers without a remote endpoint, or not matching the filter, are skipped).
 */
export async function searchCatalog(opts: { q?: string; cursor?: string; filter?: CatalogFilter; want?: number }): Promise<CatalogPage> {
  const want = Math.min(Math.max(opts.want ?? 30, 1), 60);
  const entries: CatalogEntry[] = [];
  const seen = new Set<string>();
  let cursor = opts.cursor || undefined;
  for (let pages = 0; pages < 6 && entries.length < want; pages++) {
    const qs = new URLSearchParams({ limit: '100', version: 'latest' });
    if (opts.q?.trim()) qs.set('search', opts.q.trim().slice(0, 100));
    if (cursor) qs.set('cursor', cursor);
    const d = await getJson(`/v0/servers?${qs}`);
    for (const raw of d?.servers ?? []) {
      const e = toEntry(raw);
      if (!e || seen.has(e.id)) continue;
      if (opts.filter === 'nokey' && e.needsKey) continue;
      if (opts.filter === 'key' && !e.needsKey) continue;
      seen.add(e.id);
      entries.push(e);
    }
    cursor = d?.metadata?.nextCursor || undefined;
    if (!cursor) break;
  }
  return { entries, nextCursor: cursor ?? null, source: registryBase() };
}

/** Looks a server up again on the registry (never trust a URL sent by the browser). */
export async function getCatalogEntry(id: string): Promise<CatalogEntry | null> {
  const d = await getJson(`/v0/servers/${encodeURIComponent(id)}/versions/latest`);
  return d ? toEntry(d) : null;
}

/** Fills in the URL and headers from what the user typed. Throws a friendly error for missing values. */
export function buildConnection(e: CatalogEntry, values: Record<string, string>): { url: string; headers: Record<string, string> } {
  const val = (f: CatalogField) => (values[f.key] ?? '').trim() || f.default || '';
  const missing = e.remote.fields.filter((f) => f.required && !val(f)).map((f) => f.label);
  if (missing.length) throw new Error(`Please fill in: ${missing.join(', ')}`);

  let url = e.remote.url;
  for (const f of e.remote.fields.filter((x) => x.key.startsWith('url:'))) {
    url = url.split(`{${f.key.slice(4)}}`).join(encodeURIComponent(val(f)));
  }
  if (/\{[^}]+\}/.test(url)) throw new Error('This server URL needs a value that the registry does not describe');

  const headers: Record<string, string> = {};
  const templated = new Map<string, string>();
  for (const f of e.remote.fields) {
    if (!f.key.startsWith('h:')) continue;
    const [, name, v] = f.key.split(':');
    if (v === undefined) {
      let x = val(f);
      if (!x) continue;
      if (name.toLowerCase() === 'authorization' && !/\s/.test(x)) x = `Bearer ${x}`; // user pasted only the key
      headers[name] = x;
    } else {
      const tpl = templated.get(name) ?? e.remote.headerTemplates?.[name] ?? `{${v}}`;
      templated.set(name, tpl.split(`{${v}}`).join(val(f)));
    }
  }
  for (const [name, tpl] of templated) if (!/\{[^}]+\}/.test(tpl) && tpl.trim()) headers[name] = tpl;
  for (const [name, fixed] of Object.entries(e.remote.fixedHeaders ?? {})) if (!headers[name]) headers[name] = fixed;
  return { url, headers };
}
