import { q } from '../db/pool.js';
import { hasStaticClient, hasTokens } from './oauth.js';
import { listServers, testServer, type McpServerRow } from './manager.js';
import { NOT_AVAILABLE, POPULAR, type PopularConnector } from './popular.js';

/**
 * Browse Connectors: one honest list. Every connector carries its REAL status (section 13 labels):
 *   connection: AVAILABLE + NOT CONNECTED (in the directory, not added) · AUTHENTICATION REQUIRED (added, sign-in/key missing)
 *               · CONNECTED (only after a real connection test passed) · TEST FAILED · NOT CONNECTED (added but off / not tested)
 *               · UNAVAILABLE (no public server anyone can connect to)
 *   price:      FREE TIER (free or free plan) · PAID PLAN REQUIRED (the service sells credits/plans)
 * and the stages kept apart: in catalog → account connected → working (tested).
 */
export type ConnLabel = 'AVAILABLE' | 'CONNECTED' | 'NOT CONNECTED' | 'AUTHENTICATION REQUIRED' | 'UNAVAILABLE' | 'TEST FAILED';
export type PriceLabel = 'FREE TIER' | 'PAID PLAN REQUIRED';

export interface MarketEntry {
  key: string; name: string; description: string; category: string; source: 'directory' | 'custom' | 'unavailable';
  status: ConnLabel; labels: (ConnLabel | PriceLabel)[]; price: PriceLabel | null; priceNote: string | null;
  stages: { inCatalog: boolean; accountConnected: boolean; working: boolean };
  auth: string; url: string | null; serverId: string | null; tools: { name: string; description: string; readOnly?: boolean }[];
  permission: string | null; detail: string | null; lastTestedAt: string | null; note: string | null; verifiedAt: string | null;
  /** The directory entry itself (sign-in kind, key help, where the URL was verified) for the Connect dialog. */
  directory?: PopularConnector;
}

function priceLabel(p: PopularConnector['price']): PriceLabel { return p === 'paid' ? 'PAID PLAN REQUIRED' : 'FREE TIER'; }

/** Credentials are in place (or none are needed), so a test can tell whether it works. */
function accountConnected(s: McpServerRow): boolean {
  if (s.auth_type === 'oauth') return hasTokens(s);
  return true; // URL-only or key-header servers: the key (if any) was saved when added
}

export function connLabel(s: McpServerRow | undefined): ConnLabel {
  if (!s) return 'NOT CONNECTED';
  if (!s.enabled) return 'NOT CONNECTED';
  if (s.status === 'working') return 'CONNECTED';
  if (s.status === 'failed') return 'TEST FAILED';
  if (s.status === 'needs_login') return 'AUTHENTICATION REQUIRED';
  return 'NOT CONNECTED'; // added, not tested yet
}

function serverPart(s: McpServerRow | undefined) {
  return {
    serverId: s?.id ?? null, tools: (s?.tools ?? []).map((t) => ({ name: t.name, description: (t.description ?? '').slice(0, 300), readOnly: t.readOnly })),
    permission: s?.permission ?? null, detail: s?.status_detail ?? null, lastTestedAt: s?.last_tested_at ?? null,
  };
}

export async function marketplace(userId: string): Promise<{ entries: MarketEntry[]; counts: Record<string, number> }> {
  const mine = await listServers(userId);
  const byKey = new Map(mine.filter((s) => s.registry_name?.startsWith('popular:')).map((s) => [s.registry_name!.slice(8), s]));
  const entries: MarketEntry[] = [];
  for (const p of POPULAR) {
    const s = byKey.get(p.key);
    const status = connLabel(s);
    const price = priceLabel(p.price);
    const labels: MarketEntry['labels'] = s ? [status, price] : ['AVAILABLE', 'NOT CONNECTED', price];
    entries.push({ key: p.key, name: p.name, description: p.description, category: p.category, source: 'directory', status: s ? status : 'AVAILABLE', labels, price, priceNote: p.priceNote,
      stages: { inCatalog: true, accountConnected: !!s && accountConnected(s) && s.status !== 'needs_login', working: s?.status === 'working' && s.enabled },
      auth: p.auth === 'oauth_app' && s && s.auth_type === 'oauth' && !hasStaticClient(s) ? 'oauth_app' : p.auth, url: p.url, note: p.note ?? null,
      verifiedAt: p.source.ref, directory: p, ...serverPart(s) });
  }
  // Servers the user added themselves (MCP catalog or a URL).
  for (const s of mine.filter((x) => !x.registry_name?.startsWith('popular:'))) {
    const status = connLabel(s);
    entries.push({ key: `custom:${s.id}`, name: s.name, description: s.registry_name ? `From the MCP catalog (${s.registry_name}).` : 'Added by URL.', category: s.category, source: 'custom',
      status, labels: [status], price: null, priceNote: 'Price set by that service', stages: { inCatalog: !!s.registry_name, accountConnected: accountConnected(s), working: s.status === 'working' && s.enabled },
      auth: s.auth_type === 'oauth' ? 'oauth' : 'key', url: s.url, note: 'Not checked by MAFIA CLAUDE: run by whoever published it.', verifiedAt: null, ...serverPart(s) });
  }
  for (const n of NOT_AVAILABLE) {
    entries.push({ key: `na:${n.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, name: n.name, description: n.reason, category: 'unavailable', source: 'unavailable', status: 'UNAVAILABLE', labels: ['UNAVAILABLE'],
      price: null, priceNote: null, stages: { inCatalog: false, accountConnected: false, working: false }, auth: 'none', url: null, note: null, verifiedAt: null, ...serverPart(undefined) });
  }
  const counts = {
    all: entries.filter((e) => e.source !== 'unavailable').length,
    connected: entries.filter((e) => e.status === 'CONNECTED').length,
    available: entries.filter((e) => e.status === 'AVAILABLE').length,
    needsAttention: entries.filter((e) => e.status === 'AUTHENTICATION REQUIRED' || e.status === 'TEST FAILED').length,
    unavailable: entries.filter((e) => e.status === 'UNAVAILABLE').length,
  };
  return { entries, counts };
}

/** Plain list for the brain, so it can point the user to the right connector instead of pretending. */
export async function connectorHints(userId: string): Promise<{ connected: string[]; attention: string[]; available: string[]; unavailable: string[] }> {
  const { entries } = await marketplace(userId);
  return {
    connected: entries.filter((e) => e.status === 'CONNECTED').map((e) => e.name),
    attention: entries.filter((e) => e.status === 'AUTHENTICATION REQUIRED' || e.status === 'TEST FAILED').map((e) => `${e.name} (${e.status.toLowerCase()})`),
    available: entries.filter((e) => e.status === 'AVAILABLE').map((e) => e.name),
    unavailable: entries.filter((e) => e.status === 'UNAVAILABLE').map((e) => e.name),
  };
}

// ------------------------------------------------------------------ health checks

const HEALTH_EVERY_H = Number(process.env.CONNECTOR_HEALTH_HOURS ?? 6);
let timer: NodeJS.Timeout | undefined;

/** Re-tests connected connectors that were last checked long ago; a broken one flips to TEST FAILED. */
export async function healthCheckDue(limit = 10): Promise<number> {
  const rows = await q<McpServerRow>(`SELECT * FROM mcp_servers WHERE enabled AND status='working' AND (last_tested_at IS NULL OR last_tested_at < now() - ($1 || ' hours')::interval)
    ORDER BY last_tested_at NULLS FIRST LIMIT $2`, [String(HEALTH_EVERY_H), limit]);
  for (const r of rows) await testServer(r).catch(() => undefined);
  return rows.length;
}

export function startHealthChecks(intervalMs = 15 * 60_000): void {
  if (timer) return;
  timer = setInterval(() => { healthCheckDue().catch((e) => console.error('connector health', e)); }, intervalMs);
  timer.unref();
}
