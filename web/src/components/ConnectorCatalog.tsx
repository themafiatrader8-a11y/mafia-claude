import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { IconCheck, IconSearch, IconX } from './Icons';

export interface Totals { builtinTools: number; connectedServers: number; addedServers: number; mcpTools: number; totalTools: number }

interface Field { key: string; label: string; description: string; required: boolean; secret: boolean; placeholder?: string; default?: string; choices?: string[] }
interface Entry {
  id: string; title: string; description: string; website?: string; repository?: string; category: string;
  needsKey: boolean; optionalKey: boolean; addedId: string | null; remote: { type: string; url: string; fields: Field[] };
}

/** The real number of tools the assistant can use right now. */
export function ToolTotals({ t }: { t: Totals }) {
  return (
    <section className="panel glass totals">
      <div className="totals-big">{t.totalTools}</div>
      <div>
        <div className="p-title">tools ready right now</div>
        <div className="muted small">{t.builtinTools} built-in + {t.mcpTools} from {t.connectedServers} connected server{t.connectedServers === 1 ? '' : 's'}
          {t.addedServers > t.connectedServers ? ` · ${t.addedServers - t.connectedServers} added but not working` : ''}</div>
      </div>
    </section>
  );
}

const FILTERS: [string, string][] = [['all', 'All'], ['nokey', 'No key needed'], ['key', 'Needs a key']];

/** Browse the official MCP Registry and add a server in one tap. */
export function ConnectorCatalog({ onAdded }: { onAdded: (totals: Totals) => void }) {
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState('nokey');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState<Entry | null>(null);
  const reqId = useRef(0);

  const load = async (more = false) => {
    const id = ++reqId.current;
    setLoading(true); setErr('');
    const qs = new URLSearchParams({ filter });
    if (q.trim()) qs.set('q', q.trim());
    if (more && cursor) qs.set('cursor', cursor);
    try {
      const r = await api.get(`/mcp/catalog?${qs}`);
      if (id !== reqId.current) return;
      setEntries(more ? [...entries, ...r.entries.filter((e: Entry) => !entries.some((x) => x.id === e.id))] : r.entries);
      setCursor(r.nextCursor);
    } catch (e: any) { if (id === reqId.current) setErr(e.message); }
    finally { if (id === reqId.current) setLoading(false); }
  };
  useEffect(() => { const t = setTimeout(() => load(false), 350); return () => clearTimeout(t); }, [q, filter]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <section className="panel glass">
      <h3>Add tools from the MCP catalog</h3>
      <p className="muted small">Servers listed in the official public MCP Registry that work online. Tap <b>Add</b>; if a server needs a key, the form tells you where to get it. Every server is tested when you add it, and only working ones count as tools.</p>
      <div className="cat-bar">
        <label className="cat-search"><IconSearch width={16} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search: github, weather, notion, stocks…" /></label>
        <div className="row-gap">{FILTERS.map(([id, label]) => <button key={id} className={`pill ${filter === id ? 'on' : ''}`} onClick={() => setFilter(id)}>{label}</button>)}</div>
      </div>
      {err && <div className="form-err">{err}</div>}
      <div className="cat-list">
        {entries.map((e) => (
          <div key={e.id} className="cat-item">
            <div className="cat-main">
              <div className="cat-title">{e.title} {e.addedId && <span className="status ok">Added</span>}</div>
              <div className="muted small cat-desc">{e.description || 'No description'}</div>
              <div className="muted tiny">{e.category} · {e.needsKey ? 'needs a key' : e.optionalKey ? 'key optional' : 'no key listed'} · {e.id}</div>
            </div>
            <button className="btn ghost" onClick={() => setOpen(e)}>{e.addedId ? 'Update' : 'Add'}</button>
          </div>
        ))}
        {!loading && !err && entries.length === 0 && <div className="muted pad">Nothing found. Try another word or filter.</div>}
      </div>
      <div className="row-end">
        {loading && <span className="muted small">Loading…</span>}
        {!loading && cursor && <button className="btn ghost" onClick={() => load(true)}>Show more</button>}
      </div>
      {open && <AddDialog entry={open} onClose={() => setOpen(null)} onDone={(t, serverId) => {
        setEntries(entries.map((x) => (x.id === open.id ? { ...x, addedId: serverId } : x)));
        onAdded(t);
      }} />}
    </section>
  );
}

function AddDialog({ entry, onClose, onDone }: { entry: Entry; onClose: () => void; onDone: (t: Totals, serverId: string) => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const fields = entry.remote.fields;

  const add = async () => {
    setBusy(true); setResult(null);
    try {
      const r = await api.post('/mcp/catalog/add', { id: entry.id, values });
      onDone(r.totals, r.server.id);
      setResult(r.server.status === 'working'
        ? { ok: true, text: `Connected. ${r.server.toolCount} new tools are ready.` }
        : r.server.status === 'needs_login'
          ? { ok: true, text: 'Added. This server needs your sign-in: tap Connect on it under "Your connectors".' }
          : { ok: false, text: `Added, but the test failed: ${r.server.status_detail ?? 'unknown error'}. Check the key.` });
    } catch (e: any) { setResult({ ok: false, text: e.message }); }
    finally { setBusy(false); }
  };

  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal glass" onClick={(e) => e.stopPropagation()} role="dialog" aria-label={`Add ${entry.title}`}>
        <div className="row-between"><h3>{entry.title}</h3><button className="icon-btn tiny" onClick={onClose} title="Close"><IconX width={16} /></button></div>
        <p className="muted small">{entry.description}</p>
        <div className="muted tiny">Server: {entry.remote.url}</div>
        {(entry.website || entry.repository) && <div className="small">
          {entry.website && <a href={entry.website} target="_blank" rel="noreferrer noopener">Website / get a key</a>}
          {entry.website && entry.repository && ' · '}
          {entry.repository && <a href={entry.repository} target="_blank" rel="noreferrer noopener">Source code</a>}
        </div>}
        {fields.length === 0 && <p className="small">No key is listed for this server. Tap Connect to test it.</p>}
        <div className="form-grid">
          {fields.map((f) => (
            <label key={f.key}>{f.label}{f.required ? ' *' : ' (optional)'}
              {f.choices?.length
                ? <select value={values[f.key] ?? f.default ?? ''} onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}>{f.choices.map((c) => <option key={c}>{c}</option>)}</select>
                : <input type={f.secret ? 'password' : 'text'} value={values[f.key] ?? ''} placeholder={f.placeholder ?? f.default ?? ''} onChange={(e) => setValues({ ...values, [f.key]: e.target.value })} />}
              {f.description && <span className="tiny">{f.description}</span>}
            </label>
          ))}
        </div>
        {result && <div className={result.ok ? 'ok-text small' : 'form-err'}>{result.ok && <IconCheck width={14} />} {result.text}</div>}
        <div className="row-end">
          <button className="btn ghost" onClick={onClose}>{result?.ok ? 'Done' : 'Cancel'}</button>
          <button className="btn primary" disabled={busy} onClick={add}>{busy ? 'Connecting & testing…' : result ? 'Try again' : 'Connect'}</button>
        </div>
      </div>
    </div>
  );
}
