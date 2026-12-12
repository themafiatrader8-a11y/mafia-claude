import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { IconCheck, IconX } from './Icons';
import { ConnectDialog, openSignIn, type Popular } from './PopularConnectors';

type Label = 'AVAILABLE' | 'CONNECTED' | 'NOT CONNECTED' | 'AUTHENTICATION REQUIRED' | 'UNAVAILABLE' | 'TEST FAILED' | 'FREE TIER' | 'PAID PLAN REQUIRED';
interface Entry {
  key: string; name: string; description: string; category: string; source: 'directory' | 'custom' | 'unavailable';
  status: Label; labels: Label[]; price: Label | null; priceNote: string | null;
  stages: { inCatalog: boolean; accountConnected: boolean; working: boolean };
  auth: string; url: string | null; serverId: string | null; tools: { name: string; description: string; readOnly?: boolean }[];
  permission: string | null; detail: string | null; lastTestedAt: string | null; note: string | null; verifiedAt: string | null;
  directory?: Omit<Popular, 'addedId' | 'status'>;
}
interface Market { redirectUrl: string; categories: string[]; entries: Entry[]; counts: Record<string, number> }

const TONE: Record<Label, string> = {
  CONNECTED: 'ok', 'TEST FAILED': 'bad', 'AUTHENTICATION REQUIRED': 'warn', 'NOT CONNECTED': 'idle', AVAILABLE: 'idle',
  UNAVAILABLE: 'bad', 'FREE TIER': 'ok', 'PAID PLAN REQUIRED': 'warn',
};
const TABS = [['all', 'All'], ['connected', 'Connected'], ['available', 'Available'], ['attention', 'Needs attention'], ['unavailable', 'Not possible']] as const;
type Tab = (typeof TABS)[number][0];

function inTab(e: Entry, t: Tab): boolean {
  if (t === 'all') return e.source !== 'unavailable';
  if (t === 'connected') return e.status === 'CONNECTED';
  if (t === 'available') return e.status === 'AVAILABLE';
  if (t === 'attention') return e.status === 'AUTHENTICATION REQUIRED' || e.status === 'TEST FAILED' || (e.source !== 'unavailable' && e.serverId !== null && e.status === 'NOT CONNECTED');
  return e.status === 'UNAVAILABLE';
}

export function Labels({ labels }: { labels: Label[] }) {
  return <>{labels.map((l) => <span key={l} className={`status ${TONE[l]}`}>{l}</span>)}</>;
}

/** Browse Connectors: search, categories, connected / available, details, connect / disconnect, permissions. */
export function BrowseConnectors({ onChange }: { onChange: () => void }) {
  const [data, setData] = useState<Market | null>(null);
  const [tab, setTab] = useState<Tab>('all');
  const [cat, setCat] = useState('');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const load = () => api.get('/mcp/marketplace').then(setData).catch(() => {});
  useEffect(() => { load(); }, []);
  const list = useMemo(() => {
    if (!data) return [];
    const ql = query.trim().toLowerCase();
    return data.entries.filter((e) => inTab(e, tab) && (!cat || e.category === cat)
      && (!ql || `${e.name} ${e.description} ${e.category}`.toLowerCase().includes(ql)));
  }, [data, tab, cat, query]);
  if (!data) return null;
  const c = data.counts;
  const current = open ? data.entries.find((e) => e.key === open) ?? null : null;
  const refresh = () => { load(); onChange(); };
  return (
    <section className="panel glass browse">
      <h3>Browse connectors</h3>
      <p className="muted small">
        {c.connected} connected and tested · {c.available} available to connect · {c.needsAttention} need attention · {c.unavailable} not possible.
        {' '}A connector shows <b>CONNECTED</b> only after a real test with your account passed. <b>FREE TIER</b> / <b>PAID PLAN REQUIRED</b> is that service's own pricing, never part of your ₹159 AI budget.
      </p>
      <input className="search-input" placeholder="Search connectors (Notion, Gmail, GitHub…)" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search connectors" />
      <div className="row-gap" role="tablist">
        {TABS.map(([id, l]) => <button key={id} role="tab" aria-selected={tab === id} className={`pill ${tab === id ? 'on' : ''}`} onClick={() => setTab(id)}>{l}</button>)}
      </div>
      {tab !== 'unavailable' && (
        <div className="row-gap cats">
          <button className={`pill small ${cat === '' ? 'on' : ''}`} onClick={() => setCat('')}>All categories</button>
          {data.categories.map((k) => <button key={k} className={`pill small ${cat === k ? 'on' : ''}`} onClick={() => setCat(k)}>{k}</button>)}
        </div>
      )}
      {tab === 'unavailable' && <p className="muted small">These services have no official public server that outside apps can use. Unofficial third-party gateways for some of them are in the MCP catalog below: add those only if you trust whoever runs them.</p>}
      {list.length === 0 && <p className="muted small">Nothing here{query ? ` for "${query}"` : ''}.</p>}
      <div className="pop-grid">
        {list.map((e) => (
          <button key={e.key} className="pop-card as-button" onClick={() => setOpen(e.key)}>
            <div className="cat-title">{e.name}</div>
            <div className="row-gap labels"><Labels labels={e.labels} /></div>
            <div className="muted small">{e.description}</div>
            {e.priceNote && <div className="muted tiny">{e.priceNote}</div>}
          </button>
        ))}
      </div>
      {current && <Details e={current} redirectUrl={data.redirectUrl} onClose={() => setOpen(null)} onChanged={refresh} />}
    </section>
  );
}

function Details({ e, redirectUrl, onClose, onChanged }: { e: Entry; redirectUrl: string; onClose: () => void; onChanged: () => void }) {
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [connect, setConnect] = useState(false);
  const run = async (what: string, fn: () => Promise<any>) => {
    setBusy(what); setMsg(null);
    try {
      const r = await fn();
      if (r?.authorizeUrl) { openSignIn(r.authorizeUrl); return; }
      if (r?.server) setMsg(r.server.status === 'working' ? { ok: true, text: `Test passed: ${r.server.tools?.length ?? r.server.toolCount ?? 0} tools ready.` } : { ok: false, text: r.server.status_detail ?? 'Not working' });
      onChanged();
    } catch (err: any) { setMsg({ ok: false, text: err.message }); }
    finally { setBusy(''); }
  };
  const id = e.serverId;
  const Stage = ({ ok, label }: { ok: boolean; label: string }) => <li className={ok ? 'ok-text' : 'muted'}>{ok ? <IconCheck width={13} /> : <IconX width={13} />} {label}</li>;
  if (connect && e.directory) {
    return <ConnectDialog c={{ ...e.directory, addedId: id, status: null } as Popular} redirectUrl={redirectUrl} onClose={() => setConnect(false)} onDone={onChanged} />;
  }
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal glass" onClick={(ev) => ev.stopPropagation()} role="dialog" aria-label={`${e.name} details`}>
        <div className="row-between"><h3>{e.name}</h3><button className="icon-btn tiny" onClick={onClose} title="Close"><IconX width={16} /></button></div>
        <div className="row-gap labels"><Labels labels={e.labels} /></div>
        <p className="muted small">{e.description}</p>
        {e.source !== 'unavailable' && (
          <ul className="stages small">
            <Stage ok={e.stages.inCatalog} label={e.source === 'custom' && !e.stages.inCatalog ? 'Added by URL (not in a directory)' : 'Listed in the directory'} />
            <Stage ok={e.stages.accountConnected} label="Your account is connected" />
            <Stage ok={e.stages.working} label={`Working: a real test passed${e.lastTestedAt ? ` (last test ${new Date(e.lastTestedAt).toLocaleString()})` : ''}`} />
          </ul>
        )}
        {e.priceNote && <div className="small"><b>Price:</b> {e.priceNote}</div>}
        {e.note && <div className="small warn-text">{e.note}</div>}
        {e.detail && <div className={`small ${e.status === 'TEST FAILED' ? 'err-text' : 'muted'}`}>{e.detail}</div>}
        {e.url && <div className="muted tiny">Server: {e.url}{e.directory ? ` · verified in ${e.directory.source.kind === 'registry' ? `the official MCP Registry (${e.directory.source.ref})` : 'the vendor\'s docs'}` : ''}</div>}
        {id && (
          <label className="inline small">Permission <select value={e.permission ?? 'smart'} disabled={!!busy} onChange={(ev) => run('perm', () => api.patch(`/mcp/${id}`, { permission: ev.target.value }))}>
            <option value="smart">Smart: ask before anything that changes data</option><option value="confirm">Always ask</option><option value="auto">Never ask</option></select></label>
        )}
        {e.tools.length > 0 && (
          <details><summary className="small">{e.tools.length} tools</summary>
            <ul className="tool-list">{e.tools.map((t) => <li key={t.name}><b>{t.name}</b> · {t.readOnly ? 'read-only' : 'can change data'} — <span className="muted">{t.description}</span></li>)}</ul>
          </details>
        )}
        {msg && <div className={msg.ok ? 'ok-text small' : 'form-err'}>{msg.text}</div>}
        <div className="row-end wrap">
          {e.source === 'unavailable' && <button className="btn ghost" onClick={onClose}>OK</button>}
          {id && <button className="btn ghost" disabled={!!busy} onClick={() => run('test', () => api.post(`/mcp/${id}/test`))}>{busy === 'test' ? 'Testing…' : 'Test now'}</button>}
          {id && e.auth === 'oauth' && e.stages.accountConnected && <button className="btn ghost" disabled={!!busy} onClick={() => run('out', () => api.post(`/mcp/${id}/oauth/signout`))}>Disconnect account</button>}
          {id && <button className="btn ghost danger" disabled={!!busy} onClick={() => { if (confirm(`Remove ${e.name} from MAFIA CLAUDE? Saved sign-in and keys are deleted.`)) run('del', async () => { await api.del(`/mcp/${id}`); onClose(); }); }}>Remove</button>}
          {e.directory && e.status !== 'CONNECTED' && <button className="btn primary" disabled={!!busy} onClick={() => setConnect(true)}>Connect account</button>}
          {!e.directory && id && e.auth === 'oauth' && e.status !== 'CONNECTED' && <button className="btn primary" disabled={!!busy} onClick={() => run('in', () => api.post(`/mcp/${id}/oauth/start`, {}))}>Sign in</button>}
        </div>
      </div>
    </div>
  );
}
