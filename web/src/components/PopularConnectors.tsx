import { useEffect, useState } from 'react';
import { api } from '../api';
import { IconCheck, IconX } from './Icons';

type Price = 'free' | 'free_tier' | 'paid';
export interface Popular {
  key: string; name: string; description: string; category: string; url: string;
  auth: 'oauth' | 'oauth_app' | 'key' | 'none'; price: Price; priceNote: string;
  source: { kind: 'registry' | 'docs'; ref: string };
  keyHeader?: { label: string; help: string }; appHelp?: string; note?: string;
  addedId: string | null; status: string | null;
}

const PRICE: Record<Price, [string, string]> = { free: ['Free', 'ok'], free_tier: ['Free tier', 'idle'], paid: ['Paid service', 'warn'] };
const AUTH: Record<Popular['auth'], string> = { oauth: 'Sign in', oauth_app: 'Sign in with your own free app', key: 'Paste a key', none: 'Nothing needed' };

/** Sends the browser to the service's sign-in page. In the Android app this opens Chrome. */
export function openSignIn(url: string) { window.location.href = url; }

/** Claude-style directory: one tap to connect services you already use, with honest price labels. */
export function PopularConnectors({ onChange }: { onChange: () => void }) {
  const [data, setData] = useState<{ redirectUrl: string; connectors: Popular[]; notAvailable: { name: string; reason: string }[] } | null>(null);
  const [filter, setFilter] = useState<'all' | Price>('all');
  const [open, setOpen] = useState<Popular | null>(null);
  const load = () => api.get('/mcp/popular').then(setData).catch(() => {});
  useEffect(() => { load(); }, []);
  if (!data) return null;
  const list = data.connectors.filter((c) => filter === 'all' || c.price === filter);
  return (
    <section className="panel glass">
      <h3>Popular connectors</h3>
      <p className="muted small">The same services as Claude's connector directory that have an official public server. Connecting is free here: you sign in to <b>your own</b> account, so that service's own free or paid limits apply. "Paid service" means the service itself sells credits.</p>
      <div className="row-gap">{([['all', 'All'], ['free', 'Free'], ['free_tier', 'Free tier'], ['paid', 'Paid service']] as const).map(([id, l]) =>
        <button key={id} className={`pill ${filter === id ? 'on' : ''}`} onClick={() => setFilter(id)}>{l}</button>)}</div>
      <div className="pop-grid">
        {list.map((c) => (
          <div key={c.key} className="pop-card">
            <div className="cat-title">{c.name} <span className={`status ${PRICE[c.price][1]}`}>{PRICE[c.price][0]}</span>
              {c.status === 'working' && <span className="status ok">Connected</span>}
              {c.status === 'needs_login' && <span className="status warn">Needs sign-in</span>}</div>
            <div className="muted small">{c.description}</div>
            <div className="muted tiny">{c.priceNote} · {AUTH[c.auth]}</div>
            <button className="btn ghost" onClick={() => setOpen(c)}>{c.status === 'working' ? 'Manage' : 'Connect'}</button>
          </div>
        ))}
      </div>
      <details><summary className="small">Not available yet ({data.notAvailable.length})</summary>
        <ul className="tool-list">{data.notAvailable.map((n) => <li key={n.name}><b>{n.name}</b> — <span className="muted">{n.reason}</span></li>)}</ul>
      </details>
      {open && <ConnectDialog c={open} redirectUrl={data.redirectUrl} onClose={() => setOpen(null)} onDone={() => { load(); onChange(); }} />}
    </section>
  );
}

export function ConnectDialog({ c, redirectUrl, onClose, onDone }: { c: Popular; redirectUrl: string; onClose: () => void; onDone: () => void }) {
  const [apiKey, setApiKey] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [own, setOwn] = useState(c.auth === 'oauth_app');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const connect = async () => {
    setBusy(true); setResult(null);
    try {
      const r = await api.post('/mcp/popular/add', { key: c.key, apiKey: apiKey || undefined, clientId: own && clientId ? clientId : undefined, clientSecret: own && clientSecret ? clientSecret : undefined });
      if (r.authorizeUrl) { setResult({ ok: true, text: `Opening ${c.name} sign-in…` }); openSignIn(r.authorizeUrl); return; }
      onDone();
      setResult(r.server.status === 'working'
        ? { ok: true, text: `Connected. ${r.server.toolCount} tools are ready.` }
        : { ok: false, text: r.server.status_detail ?? 'Could not connect' });
    } catch (e: any) { setResult({ ok: false, text: e.message }); }
    finally { setBusy(false); }
  };

  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal glass" onClick={(e) => e.stopPropagation()} role="dialog" aria-label={`Connect ${c.name}`}>
        <div className="row-between"><h3>{c.name}</h3><button className="icon-btn tiny" onClick={onClose} title="Close"><IconX width={16} /></button></div>
        <p className="muted small">{c.description}</p>
        <div className="small"><b>{PRICE[c.price][0]}:</b> {c.priceNote}</div>
        {c.note && <div className="small warn-text">{c.note}</div>}
        <div className="muted tiny">Server: {c.url} · verified in {c.source.kind === 'registry' ? `the official MCP Registry (${c.source.ref})` : 'the vendor\'s docs'}</div>
        {c.auth === 'oauth' && <p className="small">Tap Connect, sign in to {c.name} and tap Allow. You come back here connected. On the Android app the sign-in opens in your browser; then come back to the app.</p>}
        {c.auth === 'key' && c.keyHeader && <div className="form-grid"><label>{c.keyHeader.label}<input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} /><span className="tiny">{c.keyHeader.help}</span></label></div>}
        {(c.auth === 'oauth' || c.auth === 'oauth_app') && <>
          {c.auth === 'oauth' && <label className="inline small"><input type="checkbox" checked={own} onChange={(e) => setOwn(e.target.checked)} /> My own client ID (only if one-tap sign-in is refused)</label>}
          {own && <>
            {c.appHelp && <p className="small">{c.appHelp}</p>}
            <div className="small">Redirect URL: <code className="copy" onClick={() => navigator.clipboard?.writeText(redirectUrl)} title="Tap to copy">{redirectUrl}</code></div>
            <div className="form-grid">
              <label>Client ID<input value={clientId} onChange={(e) => setClientId(e.target.value)} /></label>
              <label>Client secret<input type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} /></label>
            </div>
          </>}
        </>}
        {result && <div className={result.ok ? 'ok-text small' : 'form-err'}>{result.ok && <IconCheck width={14} />} {result.text}</div>}
        <div className="row-end">
          <button className="btn ghost" onClick={onClose}>Close</button>
          <button className="btn primary" disabled={busy || (c.auth === 'key' && !apiKey) || (own && !clientId)} onClick={connect}>{busy ? 'Connecting…' : 'Connect'}</button>
        </div>
      </div>
    </div>
  );
}
