import { useEffect, useState } from 'react';
import { api, type User } from '../api';
import { go } from '../router';
import { IconTrash } from './Icons';
import { ConnectorCatalog, ToolTotals } from './ConnectorCatalog';
import { openSignIn, PopularConnectors } from './PopularConnectors';

const TABS: [string, string][] = [
  ['providers', 'AI Providers'], ['free', 'Free tools'], ['search', 'Web search'], ['connectors', 'Connectors (MCP)'], ['tools', 'Tools & permissions'],
  ['memory', 'Memory'], ['usage', 'Usage'], ['account', 'Account & security'],
];

export function SettingsPage({ tab, user }: { tab: string; user: User }) {
  return (
    <div className="page"><div className="page-inner wide">
      <h2>Settings</h2>
      <div className="tabs" role="tablist">
        {TABS.map(([id, label]) => <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => go(`/settings/${id}`)}>{label}</button>)}
      </div>
      {tab === 'providers' && <Providers />}
      {tab === 'free' && <FreeTools />}
      {tab === 'search' && <Search />}
      {tab === 'connectors' && <Connectors />}
      {tab === 'tools' && <Tools />}
      {tab === 'memory' && <Memory />}
      {tab === 'usage' && <Usage />}
      {tab === 'account' && <Account user={user} />}
    </div></div>
  );
}

export function Status({ s }: { s: string }) {
  const map: Record<string, [string, string]> = { working: ['Working', 'ok'], failed: ['Failed', 'bad'], not_tested: ['Not tested', 'idle'], disabled: ['Disabled', 'idle'], not_connected: ['Not connected', 'idle'], partial: ['Partially working', 'warn'], needs_login: ['Needs sign-in', 'warn'] };
  const [label, cls] = map[s] ?? [s, 'idle'];
  return <span className={`status ${cls}`}>{label}</span>;
}

function Providers() {
  const [catalog, setCatalog] = useState<any[]>([]);
  const [list, setList] = useState<any[]>([]);
  const [kind, setKind] = useState('anthropic');
  const [key, setKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [label, setLabel] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [hw, setHw] = useState<any>(null);
  const [preferFree, setPreferFree] = useState(true);
  const load = () => api.get('/providers').then((r) => setList(r.providers));
  useEffect(() => { api.get('/settings').then((r) => setPreferFree(r.settings?.routing?.preferFree !== false)).catch(() => {}); }, []);
  const toggleFree = async (v: boolean) => { setPreferFree(v); try { await api.put('/settings', { routing: { preferFree: v } }); } catch (e: any) { setErr(e.message); setPreferFree(!v); } };
  useEffect(() => { api.get('/providers/catalog').then((r) => setCatalog(r.providers)); load(); }, []);
  const meta = catalog.find((c) => c.kind === kind);
  useEffect(() => { if (kind === 'ollama') api.get('/providers/local/hardware').then(setHw).catch(() => {}); setBaseUrl(meta?.defaultBaseUrl ?? ''); }, [kind, meta?.defaultBaseUrl]);

  const add = async () => {
    setErr(''); setBusy('add');
    try {
      const r = await api.post('/providers', { kind, apiKey: key || undefined, baseUrl: baseUrl && baseUrl !== meta?.defaultBaseUrl ? baseUrl : undefined, label: label || undefined });
      setKey(''); setLabel('');
      await test(r.provider.id);
    } catch (e: any) { setErr(e.message); } finally { setBusy(null); }
  };
  const test = async (id: string) => {
    setBusy(id);
    try { const r = await api.post(`/providers/${id}/test`); if (!r.ok) setErr(r.error); else setErr(''); } catch (e: any) { setErr(e.message); }
    await load(); setBusy(null);
  };
  const patch = async (id: string, b: any) => { await api.patch(`/providers/${id}`, b); load(); };
  const remove = async (p: any) => { if (confirm(`Remove ${p.label}? Its saved key is deleted.`)) { await api.del(`/providers/${p.id}`); load(); } };

  return (
    <div className="settings-body">
      <QuickSetup onDone={load} hasWorking={list.some((p) => p.enabled && p.status === 'working')} />
      <p className="muted">MAFIA CLAUDE picks a model automatically for each request (coding, research, analysis, images…) from the providers below, in priority order, and switches to the next one if a provider fails or is rate-limited. Keys are stored encrypted on the server and never shown again. Usage is billed by each provider to your own account.</p>
      <BudgetPanel />
      <label className="check-row">
        <input type="checkbox" checked={preferFree} onChange={(e) => toggleFree(e.target.checked)} />
        <span><b>Free models first</b> <span className="muted small">— try local (Ollama), free-tier (Gemini, Groq) and “:free” models before paid ones. Free tiers have small limits; paid providers are still used as backup.</span></span>
      </label>
      <section className="panel glass">
        <h3>Status of every AI provider</h3>
        <div className="prov-grid">
          {catalog.map((c) => {
            const mine = list.filter((p) => p.kind === c.kind);
            const best = mine.find((p) => p.enabled && p.status === 'working') ?? mine.find((p) => p.enabled) ?? mine[0];
            const st = !best ? 'not_connected' : !best.enabled ? 'disabled' : best.status;
            return (
              <div key={c.kind} className="prov-cell">
                <span>{c.name}</span><Status s={st} />
                <span className="muted small">{!best ? (c.signIn ? 'Sign in above' : c.needsKey ? 'Needs your API key' : 'Needs a server URL') : st === 'working' ? 'Active and used automatically' : st === 'failed' ? 'Test failed: check key/URL' : st === 'disabled' ? 'Turned off' : 'Added, press Test'}</span>
              </div>
            );
          })}
        </div>
      </section>
      <section className="panel glass">
        <h3>Add a provider</h3>
        <div className="form-grid">
          <label>Provider<select value={kind} onChange={(e) => setKind(e.target.value)}>{catalog.filter((c) => !c.signIn).map((c) => <option key={c.kind} value={c.kind}>{c.name}</option>)}</select></label>
          <label>Label (optional)<input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={meta?.name} /></label>
          {(meta?.needsKey || kind === 'openai_compatible') && <label>API key{!meta?.needsKey && ' (if required)'}<input type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" placeholder="Paste key" /></label>}
          {meta?.baseUrlEditable && <label>Base URL<input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://…/v1" /></label>}
        </div>
        {meta && <p className="muted small">{meta.keyHelp}</p>}
        {kind === 'ollama' && hw && <div className="hint">This server: {hw.cpu} · {hw.cores} cores · {hw.totalMemoryGb} GB RAM ({hw.platform}). {hw.guidance} {hw.note}</div>}
        {err && <div className="form-err">{err}</div>}
        <div className="row-end"><button className="btn primary" onClick={add} disabled={busy === 'add'}>{busy === 'add' ? 'Adding & testing…' : 'Add & test connection'}</button></div>
      </section>
      {list.length > 0 && <PoolSummary list={list} />}
      {list.length === 0 && <div className="muted pad">No providers yet. Nothing is connected, so the assistant cannot answer.</div>}
      {list.map((p) => (
        <section key={p.id} className="panel glass provider">
          <div className="row-between">
            <div><div className="p-title">{p.label} <Status s={p.enabled ? p.status : 'disabled'} /></div>
              <div className="muted small">{p.kind}{p.base_url ? ` · ${p.base_url}` : ''}{p.hasKey ? ` · key ${p.keyMask}` : ''}</div></div>
            <div className="row-gap">
              <button className="btn ghost" onClick={() => test(p.id)} disabled={busy === p.id}>{busy === p.id ? 'Testing…' : 'Test'}</button>
              <button className="icon-btn tiny danger" title="Remove" onClick={() => remove(p)}><IconTrash width={16} /></button>
            </div>
          </div>
          {p.status_detail && <div className={`small ${p.status === 'failed' ? 'err-text' : 'muted'}`}>{p.status_detail}</div>}
          {p.cooldown_until && new Date(p.cooldown_until) > new Date() && <div className="small warn-text">Rate-limited until {new Date(p.cooldown_until).toLocaleTimeString()}; requests go to the next provider.</div>}
          {p.rate_limit?.updatedAt && <div className="muted small">Last rate-limit info: {p.rate_limit.requestsRemaining ?? '?'} requests / {p.rate_limit.tokensRemaining ?? '?'} tokens remaining ({new Date(p.rate_limit.updatedAt).toLocaleString()})</div>}
          <div className="form-grid">
            <label>Priority (lower = first)<input type="number" min={1} max={1000} defaultValue={p.priority} onBlur={(e) => +e.target.value !== p.priority && patch(p.id, { priority: +e.target.value })} /></label>
            <label>Enabled<select value={p.enabled ? 'yes' : 'no'} onChange={(e) => patch(p.id, { enabled: e.target.value === 'yes' })}><option value="yes">Yes</option><option value="no">No</option></select></label>
            {p.models.length > 0 && (
              <label>Default model<select value={p.default_model ?? ''} onChange={(e) => patch(p.id, { defaultModel: e.target.value || null })}>
                <option value="">Automatic ({p.effectiveModels.general})</option>
                {p.models.map((m: any) => <option key={m.id} value={m.id}>{m.label ?? m.id}</option>)}
              </select></label>
            )}
            {p.kind !== 'chatgpt' && <label>{p.status === 'working' ? 'Change API key' : 'Replace API key (tested automatically)'}<input type="password" placeholder="Paste new key" onBlur={(e) => { const v = e.target.value.trim(); if (!v) return; setBusy(p.id); api.patch(`/providers/${p.id}`, { apiKey: v }).then((r) => { e.target.value = ''; setErr(r.ok === false ? r.error : ''); }).catch((x) => setErr(x.message)).finally(() => { setBusy(null); load(); }); }} /></label>}
          </div>
          {p.status === 'working' && <div className="muted small">Auto routing: coding → {p.effectiveModels.coding}, research → {p.effectiveModels.research}, quick tasks → {p.effectiveModels.quick}</div>}
        </section>
      ))}
    </div>
  );
}

/** Budget mode: monthly cap for pay-per-use keys (OpenRouter, OpenAI, Anthropic). Spend is an estimate. */
function BudgetPanel() {
  const [b, setB] = useState<any>(null);
  const [err, setErr] = useState('');
  const load = () => api.get('/providers/budget').then(setB).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, []);
  if (!b) return null;
  const save = async (patch: any) => { setErr(''); try { await api.put('/settings', { budget: patch }); await load(); } catch (e: any) { setErr(e.message); } };
  const pct = b.monthlyInr > 0 ? Math.min(100, (b.spentInr / b.monthlyInr) * 100) : 100;
  const money = (x: number) => '₹' + (x < 10 ? x.toFixed(2) : String(Math.round(x)));
  return (
    <section className="panel glass budget">
      <div className="row-between">
        <h3>Budget mode</h3>
        <label className="check-row tight"><input type="checkbox" checked={b.enabled} onChange={(e) => save({ enabled: e.target.checked })} /> On</label>
      </div>
      <div className="budget-line"><b>{money(b.spentInr)}</b> <span className="muted">of {money(b.monthlyInr)} used this month (estimate) · resets {b.resetsOn}</span></div>
      <div className={'budget-bar ' + (b.over ? 'over' : b.warn ? 'warn' : '')}><span style={{ width: pct + '%' }} /></div>
      <div className="form-grid">
        <label>Monthly budget (₹)<input type="number" min={0} step={1} defaultValue={b.monthlyInr} onBlur={(e) => +e.target.value !== b.monthlyInr && save({ monthlyInr: +e.target.value })} /></label>
        <label>1 US$ = ₹<input type="number" min={1} step={0.5} defaultValue={b.usdInr} onBlur={(e) => +e.target.value !== b.usdInr && save({ usdInr: +e.target.value })} /></label>
      </div>
      <p className="muted small">
        Order: free AIs first, then cheap strong models (Gemini Flash, DeepSeek…) through a pay-per-use key such as OpenRouter. Premium models (Claude, GPT-5, Gemini Pro) are used for coding/analysis, and only as a last resort for other chats; they pause from 80% of the budget. At 100% paid AIs stop until next month and only free ones answer.
        {' '}Every paid call is estimated before it starts and skipped if it would cross the budget (chat models, paid images, Veo video); the server enforces this, not just this screen. Spend is estimated from token counts × list prices; your provider's dashboard shows the real bill (set a credit limit there too). Raising the budget here is the only way to allow more spending.
        {' '}{money(b.monthlyInr)} covers a lot of everyday chat on cheap models, but only limited heavy Claude use.
      </p>
      {!b.hasPaidProvider && <p className="small warn-text">No pay-per-use key added yet, so nothing is spent. For better answers within budget, create an OpenRouter key (openrouter.ai/keys), add credit, and paste it above.</p>}
      <Ledger money={money} />
      {err && <div className="form-err">{err}</div>}
    </section>
  );
}

/** This month's paid calls, newest first. */
function Ledger({ money }: { money: (x: number) => string }) {
  const [rows, setRows] = useState<any[] | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => { if (open && !rows) api.get('/providers/budget/ledger').then((r) => setRows(r.rows)).catch(() => setRows([])); }, [open, rows]);
  return (
    <div className="ledger">
      <button className="btn ghost small" onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Show'} spend ledger</button>
      {open && rows && (rows.length === 0 ? <p className="muted small">No paid calls this month. Everything so far was free.</p> : (
        <table className="ledger-table">
          <thead><tr><th>When</th><th>Provider</th><th>Model</th><th>Tokens</th><th>Cost</th></tr></thead>
          <tbody>{rows.map((r, i) => (
            <tr key={i}><td>{new Date(r.at).toLocaleString()}</td><td>{r.provider ?? '—'}</td><td>{r.model ?? '—'}</td>
              <td>{r.inputTokens || r.outputTokens ? `${r.inputTokens} / ${r.outputTokens}` : '—'}</td><td>{money(r.costInr)}</td></tr>
          ))}</tbody>
        </table>
      ))}
    </div>
  );
}

/** Honest overview of the AI pool: how many can answer now, which are resting after a limit and until when. */
function PoolSummary({ list }: { list: any[] }) {
  const now = Date.now();
  const working = list.filter((p) => p.enabled && p.status === 'working');
  const resting = working.filter((p) => p.cooldown_until && new Date(p.cooldown_until).getTime() > now);
  const ready = working.length - resting.length;
  return (
    <section className="panel glass pool">
      <b>{ready} AI{ready === 1 ? '' : 's'} ready{resting.length ? ` · ${resting.length} resting after a limit` : ''}</b>
      <span className="muted small">
        {working.length > 1 ? 'When one reaches its limit, MAFIA CLAUDE switches to the next automatically and shows which one answered.' : 'Add more free keys (another Gemini account, Groq, OpenRouter) so chat can switch when this one reaches its limit.'}
        {' '}Free keys still have real limits set by each company (requests per minute and per day); MAFIA CLAUDE adds none of its own.
      </span>
      {resting.map((p) => <span key={p.id} className="small warn-text">{p.label}: back at {new Date(p.cooldown_until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>)}
    </section>
  );
}

const FREE_KEYS: [string, string, string][] = [
  ['Google Gemini', 'https://aistudio.google.com/apikey', 'Free · best for most people · sign in with Google → “Create API key”'],
  ['Groq', 'https://console.groq.com/keys', 'Free · very fast Llama models'],
  ['OpenRouter', 'https://openrouter.ai/keys', 'Free “:free” models + many paid ones'],
];

/** First-run setup: Sign in with ChatGPT, or paste any key (provider is detected and tested automatically). */
function QuickSetup({ onDone, hasWorking }: { onDone: () => void; hasWorking: boolean }) {
  const [key, setKey] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState('');
  const [cgUrl, setCgUrl] = useState('');
  const [cb, setCb] = useState('');
  const quick = async () => {
    // Several keys can be pasted at once (one per line, or separated by spaces/commas): each is detected, saved and tested.
    const keys = [...new Set(key.split(/[\s,;]+/).map((k) => k.trim()).filter((k) => k.length >= 8))];
    if (!keys.length) return;
    setBusy('key'); setMsg(null);
    const lines: string[] = [];
    let ok = 0;
    for (const k of keys) {
      const tail = `…${k.slice(-4)}`;
      try {
        const r = await api.post('/providers/quick', { apiKey: k });
        if (r.ok) { ok++; lines.push(`✓ ${r.provider.label} (${tail}) connected`); } else lines.push(`✗ ${r.detected} (${tail}): ${r.error}`);
      } catch (e: any) { lines.push(`✗ ${tail}: ${e.message}`); }
    }
    setMsg({ ok: ok === keys.length, text: `${lines.join('\n')}${ok ? `\n${ok} of ${keys.length} key${keys.length > 1 ? 's' : ''} working — you can chat now. If one hits its free limit, I switch to the next automatically.` : ''}` });
    if (ok === keys.length) setKey('');
    setBusy(''); onDone();
  };
  const startCg = async () => {
    setBusy('cg'); setMsg(null);
    try { const r = await api.post('/providers/chatgpt/start'); setCgUrl(r.url); window.open(r.url, '_blank', 'noopener'); } catch (e: any) { setMsg({ ok: false, text: e.message }); }
    setBusy('');
  };
  const finishCg = async () => {
    setBusy('cgf'); setMsg(null);
    try {
      const r = await api.post('/providers/chatgpt/finish', { callbackUrl: cb.trim() });
      setMsg(r.ok ? { ok: true, text: `ChatGPT connected ✓ ${r.provider.status_detail ?? ''} — you can chat now.` } : { ok: false, text: r.error });
      if (r.ok) { setCb(''); setCgUrl(''); }
    } catch (e: any) { setMsg({ ok: false, text: e.message }); }
    setBusy(''); onDone();
  };
  return (
    <section className="panel glass quick-setup">
      <h3>{hasWorking ? 'Quick connect' : 'Start in 1 minute'}</h3>
      <div className="qs-block">
        <b>Option 1 · Sign in with ChatGPT</b>
        <span className="muted small">Uses your ChatGPT Plus/Pro plan (OpenAI’s official preview). No API key. Plain chat only; tools like web search use your other providers.</span>
        {!cgUrl ? (
          <div><button className="btn primary" onClick={startCg} disabled={busy === 'cg'}>{busy === 'cg' ? 'Opening…' : 'Continue with ChatGPT'}</button></div>
        ) : (
          <>
            <ol className="small qs-steps">
              <li>Sign in on the OpenAI page that opened (<a href={cgUrl} target="_blank" rel="noopener">open it again</a>) and press Allow.</li>
              <li>The browser then shows “can’t reach this page”. That is expected. Copy the full address from the address bar (starts with <code>http://127.0.0.1:1455/auth/callback?code=</code>).</li>
              <li>Paste it here:</li>
            </ol>
            <div className="inline-form">
              <input value={cb} onChange={(e) => setCb(e.target.value)} placeholder="http://127.0.0.1:1455/auth/callback?code=…" autoComplete="off" />
              <button className="btn primary" onClick={finishCg} disabled={!cb.trim() || busy === 'cgf'}>{busy === 'cgf' ? 'Connecting…' : 'Connect'}</button>
            </div>
          </>
        )}
      </div>
      <div className="qs-block">
        <b>Option 2 · Paste any API key</b>
        <span className="muted small">Gemini, Groq, OpenRouter, OpenAI or Anthropic. The app detects which one it is, picks a model your key can use, and tests it. Add several free keys (Shift+Enter for a new line): when one reaches its free limit, chat moves to the next one by itself. Keys from different accounts give more free use; two Gemini keys in the same Google project share one limit.</span>
        <div className="inline-form">
          <textarea className="key-box" rows={key.includes('\n') ? 3 : 1} value={key} onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); quick(); } }} placeholder="Paste one or more keys (AIza…, gsk_…, sk-or-…, sk-…, sk-ant-…)" autoComplete="off" spellCheck={false} />
          <button className="btn primary" onClick={quick} disabled={!key.trim() || busy === 'key'}>{busy === 'key' ? 'Testing…' : 'Connect'}</button>
        </div>
        <div className="qs-links">
          {FREE_KEYS.map(([n, u, d]) => <a key={n} className="btn ghost" href={u} target="_blank" rel="noopener" title={d}>Get free {n} key ↗</a>)}
        </div>
      </div>
      <p className="muted small">Claude account login is not possible: Anthropic does not allow other apps to use a Claude.ai subscription. For Claude, use an Anthropic API key (Option 2).</p>
      {msg && <div className={`${msg.ok ? 'small ok-text' : 'form-err'} pre-line`}>{msg.text}</div>}
    </section>
  );
}

const FREE_LABEL: Record<string, [string, string]> = { free: ['Free', 'ok'], free_key: ['Free with free key', 'warn'], not_possible: ['Not possible free', 'bad'] };

function FreeTools() {
  const [rows, setRows] = useState<any[] | null>(null);
  const [saved, setSaved] = useState<string | undefined>();
  const [key, setKey] = useState('');
  const [msg, setMsg] = useState('');
  const load = () => Promise.all([api.get('/settings/free-tools'), api.get('/settings')]).then(([f, s]) => { setRows(f.rows); setSaved(s.secrets.pollinations_key); });
  useEffect(() => { load(); }, []);
  const save = async (v: string) => {
    setMsg('');
    try { await api.put('/settings', { pollinationsKey: v }); setKey(''); await load(); setMsg(v ? 'Saved' : 'Removed'); } catch (e: any) { setMsg(e.message); }
  };
  if (!rows) return null;
  return (
    <div className="settings-body">
      <p className="muted">Everything here works without paying. "Free" needs nothing. "Free with free key" needs a free sign-up (no card). "Not possible free" means no free service exists for it anywhere, so it is not faked.</p>
      <section className="panel glass">
        <div className="p-title">Free AI pictures (Pollinations)</div>
        <div className="muted small">Sign in free at <a href="https://enter.pollinations.ai" target="_blank" rel="noreferrer">enter.pollinations.ai</a>, copy your key, paste it here. Used for images and for video scenes. Free daily allowance; no card.</div>
        <div className="form-grid">
          <label>Pollinations key {saved && <span className="muted small">(saved {saved})</span>}<input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="Paste free key" /></label>
        </div>
        <div className="row-end">{msg && <span className="muted small">{msg}</span>}{saved && <button className="btn" onClick={() => save('')}>Remove</button>}<button className="btn primary" disabled={!key} onClick={() => save(key)}>Save</button></div>
      </section>
      <section className="panel glass free-table">
        {rows.map((r) => (
          <div key={r.id} className="free-row">
            <div className="free-head"><b>{r.capability}</b> <span className={`status ${FREE_LABEL[r.status][1]}`}>{FREE_LABEL[r.status][0]}</span>
              {r.status !== 'not_possible' && <span className={`status ${r.ready ? "ok" : "idle"}`}>{r.ready ? 'Ready' : 'Setup needed'}</span>}</div>
            <div className="small">{r.freeRoute}</div>
            <div className="muted small">Paid in Claude: {r.paidInClaude}</div>
            {r.howTo && !r.ready && <div className="small">How: {r.howTo}</div>}
            {r.why && <div className="muted small">{r.why}</div>}
          </div>
        ))}
      </section>
    </div>
  );
}

function Search() {
  const [s, setS] = useState<any>(null);
  const [prov, setProv] = useState<string>('');
  const [key, setKey] = useState('');
  const [url, setUrl] = useState('');
  const [msg, setMsg] = useState('');
  const load = () => api.get('/settings').then((r) => { setS(r); setProv(r.settings.search?.provider ?? 'free'); setUrl(r.settings.search?.baseUrl ?? ''); });
  useEffect(() => { load(); }, []);
  const save = async () => {
    setMsg('');
    try { await api.put('/settings', { search: { provider: prov || null, baseUrl: prov === 'searxng' ? url : '' }, searchKey: key || undefined }); setKey(''); await load(); setMsg('Saved'); }
    catch (e: any) { setMsg(e.message); }
  };
  if (!s) return null;
  return (
    <div className="settings-body">
      <p className="muted">Web search is free and on by default (DuckDuckGo, with Wikipedia as backup), no key needed. The assistant decides on its own when to search, opens pages, compares sources and gives you links. Tavily, Brave and SearXNG are optional.</p>
      <section className="panel glass">
        <div className="p-title">Status: <Status s={s.search.ok ? 'working' : 'not_connected'} /></div>
        {!s.search.ok && <div className="muted small">{s.search.reason}</div>}
        {s.search.ok && s.search.note && <div className="muted small">{s.search.note}</div>}
        <div className="form-grid">
          <label>Search provider<select value={prov} onChange={(e) => setProv(e.target.value)}>
            <option value="free">Free: DuckDuckGo + Wikipedia (no key)</option><option value="duckduckgo">DuckDuckGo only (no key)</option><option value="wikipedia">Wikipedia only (no key)</option>
            <option value="tavily">Tavily (API key)</option><option value="brave">Brave Search (API key)</option><option value="searxng">SearXNG (your own instance)</option><option value="off">Off</option>
          </select></label>
          {(prov === 'tavily' || prov === 'brave') && <label>API key {s.secrets[`${prov}_key`] && <span className="muted small">(saved {s.secrets[`${prov}_key`]})</span>}<input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="Paste key" /></label>}
          {prov === 'searxng' && <label>SearXNG URL<input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://search.example.com" /></label>}
        </div>
        <div className="row-end">{msg && <span className="muted small">{msg}</span>}<button className="btn primary" onClick={save}>Save</button></div>
      </section>
    </div>
  );
}

function Connectors() {
  const [data, setData] = useState<any>(null);
  const [form, setForm] = useState({ name: '', url: '', category: 'productivity', bearerToken: '', permission: 'smart', auth: 'none' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const load = async () => {
    const d = await api.get('/mcp');
    setData(d);
    // A sign-in finished in another browser (Android opens Chrome): complete it with this session.
    const pending = d.servers.filter((s: any) => s.pendingSignIn);
    if (pending.length) {
      for (const s of pending) await api.post(`/mcp/${s.id}/oauth/finish`).catch(() => {});
      setData(await api.get('/mcp'));
    }
  };
  useEffect(() => {
    load();
    const onVis = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);
  const add = async () => {
    setErr(''); setBusy('add');
    try {
      const r = await api.post('/mcp', { ...form, bearerToken: form.bearerToken || undefined });
      if (r.authorizeUrl) { openSignIn(r.authorizeUrl); return; }
      if (r.server.status === 'failed') setErr(r.server.status_detail);
      setForm({ ...form, name: '', url: '', bearerToken: '' }); load();
    }
    catch (e: any) { setErr(e.message); load(); } finally { setBusy(null); }
  };
  const signIn = async (id: string) => {
    setBusy(id); setErr('');
    try { const r = await api.post(`/mcp/${id}/oauth/start`, {}); if (r.authorizeUrl) { openSignIn(r.authorizeUrl); return; } }
    catch (e: any) { setErr(e.message); } finally { setBusy(null); load(); }
  };
  const act = async (id: string, path: string, body?: any) => { setBusy(id); try { if (body) await api.patch(`/mcp/${id}`, body); else await api.post(`/mcp/${id}/${path}`); } finally { setBusy(null); load(); } };
  if (!data) return null;
  return (
    <div className="settings-body">
      <p className="muted">Connect MCP servers (remote, over HTTP) to give the assistant more tools: Notion, Canva, Jira, Gmail, databases, your own APIs… Their tools are discovered automatically and the assistant uses them when they fit the task. "Smart" asks for approval before any tool that is not read-only.</p>
      {data.totals && <ToolTotals t={data.totals} />}
      {data.servers.length > 0 && <h3>Your connectors</h3>}
      {err && <div className="form-err">{err}</div>}
      {data.servers.map((s: any) => (
        <section key={s.id} className="panel glass">
          <div className="row-between">
            <div><div className="p-title">{s.name} <Status s={s.enabled ? s.status : 'disabled'} /></div><div className="muted small">{s.url} · {s.category} · {s.auth_type === 'oauth' ? (s.signedIn ? 'signed in' + (s.ownClient ? ' (own client ID)' : '') : 'sign-in needed') : s.hasAuth ? 'key saved' : 'no key'}</div></div>
            <div className="row-gap">
              {s.auth_type === 'oauth' && s.status !== 'working' && <button className="btn primary" onClick={() => signIn(s.id)} disabled={busy === s.id}>{busy === s.id ? 'Opening…' : 'Connect'}</button>}
              <button className="btn ghost" onClick={() => act(s.id, 'test')} disabled={busy === s.id}>Test</button>
              {s.auth_type === 'oauth' && s.signedIn && <button className="btn ghost" onClick={() => act(s.id, 'oauth/signout')}>Sign out</button>}
              {s.enabled ? <button className="btn ghost" onClick={() => act(s.id, 'disconnect')}>Turn off</button> : <button className="btn ghost" onClick={() => act(s.id, '', { enabled: true })}>Turn on</button>}
              <button className="icon-btn tiny danger" title="Remove" onClick={async () => { if (confirm(`Remove ${s.name}?`)) { await api.del(`/mcp/${s.id}`); load(); } }}><IconTrash width={16} /></button>
            </div>
          </div>
          {s.status_detail && <div className={`small ${s.status === 'failed' ? 'err-text' : 'muted'}`}>{s.status_detail}</div>}
          <label className="inline">Permission <select value={s.permission} onChange={(e) => act(s.id, '', { permission: e.target.value })}>
            <option value="smart">Smart</option><option value="confirm">Always ask</option><option value="auto">Never ask</option></select></label>
          {s.tools.length > 0 && <details><summary className="small">{s.tools.length} tools</summary><ul className="tool-list">{s.tools.map((t: any) => <li key={t.name}><b>{t.name}</b>{t.readOnly ? ' · read-only' : ''} — <span className="muted">{t.description}</span></li>)}</ul></details>}
        </section>
      ))}
      <PopularConnectors onChange={() => load()} />
      <ConnectorCatalog onAdded={() => load()} />
      <section className="panel glass">
        <h3>Add your own MCP server (by URL)</h3>
        <div className="form-grid">
          <label>Name<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Company docs" /></label>
          <label>Server URL<input value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="https://example.com/mcp" /></label>
          <label>Category<select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>{data.categories.map((c: string) => <option key={c}>{c}</option>)}</select></label>
          <label>Login<select value={form.auth} onChange={(e) => setForm({ ...form, auth: e.target.value })}>
            <option value="none">None or bearer token</option><option value="oauth">Sign in with my account (OAuth)</option></select></label>
          {form.auth === 'none' && <label>Bearer token (optional)<input type="password" value={form.bearerToken} onChange={(e) => setForm({ ...form, bearerToken: e.target.value })} /></label>}
          <label>Permission<select value={form.permission} onChange={(e) => setForm({ ...form, permission: e.target.value })}>
            <option value="smart">Smart: ask before write actions</option><option value="confirm">Always ask</option><option value="auto">Never ask</option></select></label>
        </div>
        <div className="row-end"><button className="btn primary" disabled={busy === 'add' || !form.name || !form.url} onClick={add}>{busy === 'add' ? 'Connecting…' : form.auth === 'oauth' ? 'Add & sign in' : 'Add & test'}</button></div>
      </section>
    </div>
  );
}

function Tools() {
  const [data, setData] = useState<any>(null);
  const load = () => api.get('/settings/tools').then(setData);
  useEffect(() => { load(); }, []);
  const set = async (id: string, v: string) => { await api.put('/settings', { permissions: { [id]: v } }); load(); };
  if (!data) return null;
  return (
    <div className="settings-body">
      <p className="muted">These are the built-in capabilities the assistant can use on its own. You never need to open them; this page only shows what is available and lets you control permissions.</p>
      {data.geminiWarnings?.some((w: any) => w.dropped) && (
        <div className="notice small" style={{ display: 'block', margin: '0 0 12px' }}>
          <b>Gemini can't use these tools</b> (their input format isn't supported by Gemini). Chat still works: Gemini answers without them, other AIs still use them.
          <ul>{data.geminiWarnings.filter((w: any) => w.dropped).map((w: any) => <li key={w.tool}><b>{w.label}</b> <span className="muted">{w.message}</span></li>)}</ul>
        </div>
      )}
      <div className="table-wrap"><table className="tbl">
        <thead><tr><th>Capability</th><th>Status</th><th>Needs</th><th>Permission</th></tr></thead>
        <tbody>{data.tools.map((t: any) => (
          <tr key={t.id}><td><b>{t.name}</b><div className="muted small">{t.description}</div></td>
            <td><Status s={t.available ? (t.note ? 'partial' : 'working') : 'not_connected'} />{!t.available && t.reason && <div className="muted small">{t.reason}</div>}{t.available && t.note && <div className="muted small">{t.note}</div>}</td>
            <td className="small">{t.auth}</td>
            <td><select value={t.permission} onChange={(e) => set(t.id, e.target.value)}><option value="auto">Run automatically</option><option value="confirm">Ask me first</option><option value="off">Off</option></select></td></tr>
        ))}
          <tr><td><b>Music / sound effects</b></td><td><Status s="not_connected" /><div className="muted small">Not integrated in this version.</div></td><td className="small">—</td><td>—</td></tr>
        </tbody>
      </table></div>
      <h3>Specialist agents</h3>
      <p className="muted small">The central assistant can hand sub-tasks to these agents. Each runs its own plan-act-check loop with the tools listed, and reports back. Agents never run actions that need your approval.</p>
      <ul className="tool-list">{data.agents.map((a: any) => <li key={a.id}><b>{a.id}</b> — <span className="muted">{a.brief}</span></li>)}</ul>
    </div>
  );
}

function Memory() {
  const [list, setList] = useState<any[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [text, setText] = useState('');
  const load = () => { api.get('/memory').then((r) => setList(r.memories)); api.get('/settings').then((r) => setEnabled(r.settings.memoryEnabled !== false)); };
  useEffect(() => { load(); }, []);
  const add = async () => { if (text.trim().length < 2) return; await api.post('/memory', { content: text.trim() }); setText(''); load(); };
  const edit = async (m: any) => { const t = prompt('Edit memory', m.content); if (t?.trim()) { await api.patch(`/memory/${m.id}`, { content: t.trim() }); load(); } };
  return (
    <div className="settings-body">
      <p className="muted">Memory is only saved when you approve it (or add it here). It is private to your account. Project memory is used only inside that project.</p>
      <label className="inline"><input type="checkbox" checked={enabled} onChange={async (e) => { await api.put('/settings', { memoryEnabled: e.target.checked }); setEnabled(e.target.checked); }} /> Use memory in chats</label>
      <div className="inline-form"><input value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. I prefer replies in Hinglish" /><button className="btn primary" onClick={add}>Add</button></div>
      {list.length === 0 && <div className="muted pad">Nothing saved.</div>}
      {list.map((m) => (
        <div key={m.id} className="list-row glass">
          <div className="list-main static"><span>{m.content}</span><span className="muted small">{m.project_name ? `Project: ${m.project_name}` : 'Global'}</span></div>
          <button className="btn ghost" onClick={() => edit(m)}>Edit</button>
          <button className="icon-btn tiny danger" title="Delete" onClick={async () => { await api.del(`/memory/${m.id}`); load(); }}><IconTrash width={15} /></button>
        </div>
      ))}
    </div>
  );
}

function Usage() {
  const [u, setU] = useState<any[] | null>(null);
  useEffect(() => { api.get('/providers/usage/summary').then((r) => setU(r.usage)); }, []);
  if (!u) return null;
  return (
    <div className="settings-body">
      <p className="muted">Recorded by this server for the last 30 days. Token counts come from each provider's own response. Check your provider dashboards for billing.</p>
      {u.length === 0 ? <div className="muted pad">No requests yet.</div> : (
        <div className="table-wrap"><table className="tbl">
          <thead><tr><th>Provider</th><th>Model</th><th>Requests</th><th>Failures</th><th>Input tokens</th><th>Output tokens</th><th>Est. cost</th><th>Last used</th></tr></thead>
          <tbody>{u.map((r, i) => <tr key={i}><td>{r.provider_kind}</td><td>{r.model}</td><td>{r.requests}</td><td>{r.failures}</td><td>{r.input_tokens}</td><td>{r.output_tokens}</td><td>{r.cost_usd > 0 ? "$" + r.cost_usd.toFixed(4) : "free"}</td><td className="small">{new Date(r.last_used).toLocaleString()}</td></tr>)}</tbody>
        </table></div>
      )}
    </div>
  );
}

function Account({ user }: { user: User }) {
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [msg, setMsg] = useState('');
  const [events, setEvents] = useState<any[]>([]);
  useEffect(() => { api.get('/settings/audit').then((r) => setEvents(r.events)); }, []);
  const change = async () => { setMsg(''); try { await api.post('/auth/password', { current: cur, next }); setCur(''); setNext(''); setMsg('Password changed. Other sessions were signed out.'); } catch (e: any) { setMsg(e.message); } };
  return (
    <div className="settings-body">
      <section className="panel glass">
        <h3>Account</h3>
        <div>{user.name && <b>{user.name} · </b>}{user.email}</div>
      </section>
      <section className="panel glass">
        <h3>Change password</h3>
        <div className="form-grid">
          <label>Current password<input type="password" value={cur} onChange={(e) => setCur(e.target.value)} autoComplete="current-password" /></label>
          <label>New password<input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" placeholder="At least 10 characters" /></label>
        </div>
        <div className="row-end">{msg && <span className="muted small">{msg}</span>}<button className="btn primary" onClick={change} disabled={!cur || next.length < 10}>Change</button></div>
      </section>
      <section className="panel glass">
        <h3>Security log</h3>
        <div className="table-wrap"><table className="tbl small">
          <thead><tr><th>When</th><th>Action</th><th>Details</th></tr></thead>
          <tbody>{events.slice(0, 60).map((e, i) => <tr key={i}><td>{new Date(e.created_at).toLocaleString()}</td><td>{e.action}</td><td className="muted">{JSON.stringify(e.detail).slice(0, 120)}</td></tr>)}</tbody>
        </table></div>
      </section>
    </div>
  );
}
