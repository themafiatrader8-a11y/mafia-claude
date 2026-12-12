import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, NETWORK_ERROR, streamPost, type Msg, type StreamEvent } from '../api';
import { go } from '../router';
import { Composer, type Attachment } from './Composer';
import { Crown, Horizon, Wordmark } from './Brand';
import { Markdown } from './Markdown';
import { openPreview, PreviewPanel } from './Preview';
import { IconCheck, IconCopy, IconEdit, IconFile, IconRefresh, IconSpeaker, IconStop, IconTool, IconX } from './Icons';

/** A send started on the welcome screen, picked up after the new chat's view mounts. */
let pendingSend: { chatId: string; text: string; atts: Attachment[] } | null = null;

interface LiveTool { callId: string; toolName: string; notes: string[] }
interface Confirm { callId: string; tool: string; toolName: string; args: any; reason: string }

export function ChatView({ chatId, projectId, onChanged }: { chatId: string | null; projectId?: string; onChanged: () => void }) {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState<Record<string, LiveTool>>({});
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [task, setTask] = useState<any>(null);
  const [error, setError] = useState<{ text: string; code?: string; retry?: () => void } | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const seen = useRef(0);
  const [route, setRoute] = useState<Record<string, string>>({});
  const [loaded, setLoaded] = useState(!chatId);
  const [providerCount, setProviderCount] = useState<number | null>(null);
  const [projectName, setProjectName] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const attachRef = useRef<((id: string) => void) | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const scroller = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    if (!chatId) return;
    try {
      const r = await api.get(`/chats/${chatId}`);
      setMsgs(r.messages);
      setTask(r.task ?? null);
      const last = [...r.messages].reverse().find((m: Msg) => m.role === 'assistant');
      if (last?.status === 'awaiting_confirmation' && last.meta?.pendingCallId) {
        const c = (last.content.toolCalls ?? []).find((x: any) => x.id === last.meta.pendingCallId);
        if (c) setConfirm({ callId: c.id, tool: c.name, toolName: c.name, args: c.args, reason: 'This action needs your approval.' });
      }
      if (r.running && !abortRef.current) attachRef.current?.(chatId);
      if (r.chat.project_id) api.get(`/projects/${r.chat.project_id}`).then((p) => setProjectName(p.project.name)).catch(() => {});
    } catch (e: any) { setError({ text: e.message }); }
    setLoaded(true);
  }, [chatId]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { api.get('/providers').then((r) => setProviderCount(r.providers.filter((p: any) => p.status === 'working' && p.enabled).length)).catch(() => {}); }, []);
  useEffect(() => { if (!chatId && projectId) api.get(`/projects/${projectId}`).then((p) => setProjectName(p.project.name)).catch(() => {}); }, [chatId, projectId]);
  useEffect(() => { if (stick.current) endRef.current?.scrollIntoView({ block: 'end' }); }, [msgs, live, confirm]);

  const onEvent = useCallback((e: StreamEvent) => {
    switch (e.type) {
      case 'message':
        setMsgs((m) => (m.some((x) => x.id === e.message.id) ? m.map((x) => (x.id === e.message.id ? e.message : x)) : [...m, e.message]));
        if (e.message.role === 'tool') setLive((l) => { const n = { ...l }; delete n[e.message.content.toolCallId]; return n; });
        break;
      case 'text':
        setMsgs((m) => m.map((x) => (x.id === e.messageId ? { ...x, content: { ...x.content, text: (x.content.text ?? '') + e.delta } } : x)));
        break;
      case 'retry': setMsgs((m) => m.filter((x) => x.id !== e.messageId)); break;
      case 'route': setRoute((r) => ({ ...r, [e.messageId]: `${e.provider} · ${e.model}` })); break;
      case 'fallback': setRoute((r) => ({ ...r, [e.messageId]: `${e.from} unavailable, trying another model…` })); break;
      case 'tool_start': setLive((l) => ({ ...l, [e.callId]: { callId: e.callId, toolName: e.toolName, notes: [] } })); break;
      case 'tool_progress': setLive((l) => (l[e.callId] ? { ...l, [e.callId]: { ...l[e.callId], notes: [...l[e.callId].notes.slice(-4), e.note] } } : l)); break;
      case 'task': setTask(e.task); break;
      case 'plan': setTask((t: any) => (t ? { ...t, plan: e.plan } : t)); break;
      case 'confirm': setConfirm({ callId: e.callId, tool: e.tool, toolName: e.toolName, args: e.args, reason: e.reason }); break;
      // Provider errors are already shown inside the failed reply; only show other errors (length limit, refusal…) here.
      case 'error': if (!['provider_error', 'no_provider', 'empty_reply', 'all_limited', 'budget_over'].includes(e.code)) setError({ text: e.error, code: e.code }); break;
    }
  }, []);

  /**
   * Sends (or attaches to) a reply and follows it to the end. If the connection drops (bad network, app in background),
   * it re-attaches to the reply that keeps running on the server and continues from the last event it saw.
   */
  const run = useCallback(async (path: string, body: unknown, id: string, attachOnly = false) => {
    setBusy(true); setError(null); setConfirm(null); setReconnecting(false);
    seen.current = 0;
    const ctrl = new AbortController(); abortRef.current = ctrl;
    let finished = false;
    const handle = (e: StreamEvent) => { seen.current++; if (e.type === 'done') finished = true; onEvent(e); };
    let failure: ApiError | null = null;
    try {
      if (!attachOnly) {
        try { await streamPost(`/chats/${id}${path}`, body, handle, ctrl.signal); }
        catch (e: any) {
          if (e.name === 'AbortError') throw e;
          if (!(e instanceof ApiError) || (e.code !== 'network' && e.status !== 409 && e.status < 502)) throw e;
          failure = e;
        }
      }
      for (let attempt = 0; !finished && !ctrl.signal.aborted && attempt < 8; attempt++) {
        if (!attachOnly || attempt > 0) {
          setReconnecting(true);
          await whenVisible();
          await new Promise((r) => setTimeout(r, Math.min(600 * 2 ** attempt, 8000)));
        }
        try { await streamPost(`/chats/${id}/stream?from=${seen.current}`, undefined, handle, ctrl.signal, 'GET'); failure = null; }
        catch (e: any) {
          if (e.name === 'AbortError') throw e;
          if (e instanceof ApiError && e.status === 404) break; // nothing running any more: the saved chat has the result
          failure = e;
        }
      }
      if (!finished && failure && !ctrl.signal.aborted) {
        // Never lose the message: Retry resends it if the server didn't get it, or answers it again if it did.
        const text = (body as any)?.text;
        setError({ text: failure.code === 'network' ? NETWORK_ERROR : failure.message, code: 'network', retry: async () => {
          const r = await api.get(`/chats/${id}`).catch(() => null);
          const lastUser = r ? [...r.messages].reverse().find((m: Msg) => m.role === 'user') : null;
          if (path === '/messages' && text !== undefined && lastUser?.content.text !== text) run('/messages', body, id);
          else run('/regenerate', {}, id);
        } });
      }
    } catch (e: any) { if (e.name !== 'AbortError') setError({ text: e.message }); }
    finally { setBusy(false); setReconnecting(false); setLive({}); setRoute({}); abortRef.current = null; await load(); onChanged(); }
  }, [onEvent, load, onChanged]);
  attachRef.current = (id: string) => { run('', undefined, id, true); };

  // Pick up a message typed on the welcome screen.
  useEffect(() => {
    if (chatId && pendingSend?.chatId === chatId && loaded) {
      const p = pendingSend; pendingSend = null;
      run('/messages', { text: p.text, attachments: p.atts.map((a) => a.id) }, chatId);
    }
  }, [chatId, loaded, run]);

  const send = async (text: string, atts: Attachment[]) => {
    if (!chatId) {
      try {
        const r = await api.post('/chats', { projectId: projectId ?? null });
        pendingSend = { chatId: r.chat.id, text, atts };
        onChanged();
        go(`/chat/${r.chat.id}`);
      } catch (e: any) { setError({ text: e.message }); }
      return;
    }
    const optimistic: Msg = { id: `tmp-${Date.now()}`, seq: '0', role: 'user', status: 'complete', meta: {}, created_at: new Date().toISOString(), content: { text, attachments: atts } };
    setMsgs((m) => [...m, optimistic]);
    stick.current = true;
    run('/messages', { text, attachments: atts.map((a) => a.id) }, chatId);
  };
  const stop = async () => { if (chatId) await api.post(`/chats/${chatId}/stop`).catch(() => {}); abortRef.current?.abort(); };
  const regenerate = () => chatId && run('/regenerate', {}, chatId);
  // A queued/interrupted long task resumes on the server by itself: check now and then and re-attach when it runs.
  useEffect(() => {
    if (!chatId || busy || !task || !['queued', 'interrupted'].includes(task.status)) return;
    const t = setInterval(() => { api.get(`/chats/${chatId}/task`).then((r) => { if (r.running) load(); else setTask(r.task); }).catch(() => {}); }, 15000);
    return () => clearInterval(t);
  }, [chatId, busy, task, load]);
  const resumeNow = () => chatId && run('/task/resume', {}, chatId);
  const cancelTask = () => chatId && api.post(`/chats/${chatId}/task/cancel`, {}).then((r) => setTask(r.task)).catch((e) => setError({ text: e.message }));

  const decide = (approve: boolean) => confirm && chatId && run('/decision', { callId: confirm.callId, approve }, chatId);
  const saveEdit = () => {
    if (!editing || !chatId || !editing.text.trim()) return;
    const { id, text } = editing; setEditing(null);
    setMsgs((m) => { const i = m.findIndex((x) => x.id === id); return m.slice(0, i + 1).map((x) => (x.id === id ? { ...x, content: { ...x.content, text } } : x)); });
    run(`/messages/${id}/edit`, { text }, chatId);
  };

  // Tool results belong to the closest preceding assistant message.
  const toolResults = new Map<string, Msg>();
  let owner = '';
  for (const m of msgs) {
    if (m.role === 'assistant') owner = m.id;
    else if (m.role === 'tool') toolResults.set(`${owner}:${m.content.toolCallId}`, m);
  }
  const visible = msgs.filter((m) => m.role !== 'tool');
  const lastAssistantId = [...visible].reverse().find((m) => m.role === 'assistant')?.id;
  const empty = loaded && visible.length === 0;

  return (
    <div className="chat">
      {empty ? (
        <div className="welcome">
          <Horizon />
          <div className="welcome-inner">
            <Crown size={150} glow />
            <h1><Wordmark /></h1>
            <div className="tagline-lines"><span />Your Advanced AI Assistant<span /></div>
            <p className="welcome-msg">Tell me what you need in plain words. I'll plan it, choose the right model and tools, do the work and show you the result here.</p>
            {projectName && <div className="project-pill">Project: {projectName}</div>}
            {providerCount === 0 && (
              <div className="notice">No AI provider is connected yet, so I can't answer. <a href="#/settings/providers">Connect one in Settings</a>.</div>
            )}
          </div>
        </div>
      ) : (
        <div className="thread" ref={scroller} onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; if (stick.current !== atBottom) setAtBottom(stick.current); }}>
          <div className="thread-inner">
            <div className="thread-tools">
              {projectName && <div className="project-pill">Project: {projectName}</div>}
              <span className="spacer" />
              {visible.length > 0 && !busy && <button className="btn ghost small" title="Download this chat as Markdown" onClick={() => exportChat(msgs)}>Export</button>}
            </div>
            {visible.map((m) => m.role === 'user' ? (
              <div key={m.id} className="msg user">
                {editing?.id === m.id ? (
                  <div className="edit-box glass">
                    <textarea value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })} autoFocus rows={3} />
                    <div className="row-end"><button className="btn ghost" onClick={() => setEditing(null)}>Cancel</button><button className="btn primary" onClick={saveEdit}>Save & resend</button></div>
                  </div>
                ) : (
                  <>
                    <div className="bubble">
                      {(m.content.attachments ?? []).length > 0 && <div className="att-row">{m.content.attachments.map((a: any) => <FileChip key={a.id} f={a} />)}</div>}
                      <div className="user-text">{m.content.text}</div>
                    </div>
                    {!busy && !m.id.startsWith('tmp') && <div className="msg-actions right"><button className="icon-btn tiny" title="Edit and resend" onClick={() => setEditing({ id: m.id, text: m.content.text })}><IconEdit width={15} /></button></div>}
                  </>
                )}
              </div>
            ) : (
              <AssistantMsg key={m.id} m={m} results={toolResults} live={live} route={route[m.id]} isLast={m.id === lastAssistantId} busy={busy} onRegenerate={regenerate} />
            ))}
            {confirm && (
              <div className="confirm glass">
                <div className="confirm-title"><IconTool width={18} /> Approve this action?</div>
                <div className="confirm-reason">{confirm.reason}</div>
                <div className="confirm-tool">{confirm.toolName}</div>
                <pre className="confirm-args">{JSON.stringify(confirm.args, null, 2).slice(0, 2000)}</pre>
                <div className="row-end">
                  <button className="btn ghost" disabled={busy} onClick={() => decide(false)}><IconX width={16} /> Decline</button>
                  <button className="btn primary" disabled={busy} onClick={() => decide(true)}><IconCheck width={16} /> Approve</button>
                </div>
              </div>
            )}
            {error && (
              <div className="chat-error">
                {error.text}
                {(error.code === 'no_provider' || error.code === 'budget_warn') && <> <a href="#/settings/providers">Open AI Providers</a></>}
                {error.retry && !busy && <button className="btn ghost small" onClick={() => { const r = error.retry!; setError(null); r(); }}><IconRefresh width={14} /> Retry</button>}
              </div>
            )}
            <TaskBar task={task} busy={busy} onResume={resumeNow} onCancel={cancelTask} />
            {reconnecting && busy && (
              <div className="meta-line warn reconnecting"><span className="spin" /> Connection lost. Reconnecting… the reply keeps going on the server.</div>
            )}
            <div ref={endRef} />
          </div>
        </div>
      )}
      {!empty && !atBottom && (
        <button className="to-bottom" aria-label="Scroll to latest" onClick={() => { stick.current = true; setAtBottom(true); endRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' }); }}>↓</button>
      )}
      <PreviewPanel />
      <Composer busy={busy} onSend={send} onStop={stop} projectId={projectId} autoFocus={!chatId} />
    </div>
  );
}

/** Downloads the chat as a Markdown file (text, files and tool steps), like Claude's export. */
function exportChat(msgs: Msg[]) {
  const out: string[] = [];
  for (const m of msgs) {
    if (m.role === 'user') {
      out.push(`## You\n\n${m.content.text ?? ''}`);
      for (const a of m.content.attachments ?? []) out.push(`- Attachment: ${a.name}`);
    } else if (m.role === 'assistant') {
      const parts = [`## MAFIA CLAUDE${m.meta?.model ? ` (${m.meta.model})` : ''}`];
      if (m.content.text) parts.push(m.content.text);
      for (const c of m.content.toolCalls ?? []) parts.push(`> Tool: ${c.name}`);
      if (m.status === 'error' && m.content.error) parts.push(`> Error: ${m.content.error}`);
      out.push(parts.join('\n\n'));
    }
  }
  const blob = new Blob([`# MAFIA CLAUDE chat\n\n${out.join('\n\n---\n\n')}\n`], { type: 'text/markdown' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `mafia-claude-chat-${new Date().toISOString().slice(0, 10)}.md`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/** Free read-aloud with the phone/browser voice (no API key). Code blocks and Markdown symbols are skipped. */
function SpeakButton({ text }: { text: string }) {
  const [on, setOn] = useState(false);
  useEffect(() => () => { if (on) speechSynthesis.cancel(); }, [on]);
  const toggle = () => {
    if (on) { speechSynthesis.cancel(); setOn(false); return; }
    const plain = text.replace(/```[\s\S]*?```/g, ' (code) ').replace(/[#*_`>|~-]+/g, ' ').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(plain.slice(0, 6000));
    u.lang = /[\u0900-\u097F]/.test(plain) ? 'hi-IN' : navigator.language || 'en-IN';
    u.onend = u.onerror = () => setOn(false);
    speechSynthesis.speak(u); setOn(true);
  };
  return <button className={`icon-btn tiny ${on ? 'speaking' : ''}`} title={on ? 'Stop reading' : 'Read aloud'} aria-label={on ? 'Stop reading' : 'Read aloud'} onClick={toggle}>{on ? <IconStop width={15} /> : <IconSpeaker width={15} />}</button>;
}

function whenVisible(): Promise<void> {
  if (document.visibilityState === 'visible') return Promise.resolve();
  return new Promise((r) => document.addEventListener('visibilitychange', function f() {
    if (document.visibilityState === 'visible') { document.removeEventListener('visibilitychange', f); r(); }
  }));
}

function FileChip({ f }: { f: { id: string; name: string; mime: string } }) {
  const url = `/api/files/${f.id}/download`;
  if (f.mime?.startsWith('image/') && !f.mime.includes('svg')) return <a href={url} target="_blank" rel="noopener"><img className="att-img" src={`${url}?inline=1`} alt={f.name} /></a>;
  if (f.mime?.startsWith('video/')) return <div className="att-video"><video controls playsInline preload="metadata" src={`${url}?inline=1`} /><a href={url}>{f.name}</a></div>;
  if (f.mime?.startsWith('audio/')) return <div className="att-audio"><audio controls src={`${url}?inline=1`} /><a href={url}>{f.name}</a></div>;
  const prev = /html|svg/.test(f.mime ?? '') || /\.(html?|svg)$/i.test(f.name);
  return (
    <span className="file-wrap">
      <a className="chip file" href={url}><IconFile width={14} /> {f.name}</a>
      {prev && <button className="btn ghost small" onClick={async () => {
        const r = await fetch(`${url}?inline=1`, { credentials: 'same-origin' });
        if (r.ok) openPreview({ code: await r.text(), lang: /svg/.test(f.mime ?? '') || /\.svg$/i.test(f.name) ? 'svg' : 'html' });
      }}>▶ Preview</button>}
    </span>
  );
}

function AssistantMsg({ m, results, live, route, isLast, busy, onRegenerate }: {
  m: Msg; results: Map<string, Msg>; live: Record<string, LiveTool>; route?: string; isLast: boolean; busy: boolean; onRegenerate: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const calls: any[] = (m.content.toolCalls ?? []).filter((c: any) => c.name !== 'update_plan');
  const streaming = m.status === 'streaming';
  const via = route ?? (m.meta?.provider ? `${m.meta.provider} · ${m.meta.model}` : '');
  const text: string = m.content.text ?? '';
  // A step that only updated the plan checklist has nothing else to show.
  if (!text && !calls.length && m.status === 'complete' && (m.content.toolCalls ?? []).length) return null;
  return (
    <div className="msg assistant">
      <div className="avatar"><Crown size={30} /></div>
      <div className="assistant-body">
        {text && <Markdown text={text} />}
        {streaming && !text && !calls.length && <div className="typing"><span /><span /><span /></div>}
        {streaming && text && <span className="caret" />}
        {calls.length > 0 && (
          <div className="steps">
            {calls.map((c) => <ToolStep key={c.id} call={c} result={results.get(`${m.id}:${c.id}`)} live={live[c.id]} awaiting={m.status === 'awaiting_confirmation' && m.meta?.pendingCallId === c.id} />)}
          </div>
        )}
        {m.status === 'stopped' && <div className="meta-line warn">Stopped.</div>}
        {m.status === 'error' && (
          <div className="meta-line err">
            {m.content.error ?? 'Failed.'}
            {/Settings|API key|provider/i.test(m.content.error ?? '') && <> <a href="#/settings/providers">Open AI Providers</a></>}
            {isLast && !busy && <button className="btn ghost small" onClick={onRegenerate}><IconRefresh width={14} /> Retry</button>}
          </div>
        )}
        {!streaming && (m.meta?.switched ?? []).length > 0 && m.status !== 'error' && (
          <div className="switched" title="MAFIA CLAUDE switched AI automatically">
            ⚡ {m.meta.switched.map((x: any) => `${String(x.from).split('/')[0]}: ${x.why}`).filter((v: string, i: number, a: string[]) => a.indexOf(v) === i).join(' · ')} → answered by {m.meta.provider}
          </div>
        )}
        <div className="msg-foot">
          {via && <span className="via" title="Model chosen automatically">{via}{m.meta?.costInr > 0 && <span title="Estimated cost of this reply (Budget mode)"> · ~₹{m.meta.costInr < 0.1 ? m.meta.costInr.toFixed(3) : m.meta.costInr.toFixed(2)}</span>}</span>}
          {!streaming && text && (
            <button className="icon-btn tiny" title="Copy" onClick={() => { navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1200); }}>
              {copied ? <IconCheck width={15} /> : <IconCopy width={15} />}
            </button>
          )}
          {!streaming && text && 'speechSynthesis' in window && <SpeakButton text={text} />}
          {isLast && !busy && <button className="icon-btn tiny" title="Regenerate" onClick={onRegenerate}><IconRefresh width={15} /></button>}
        </div>
      </div>
    </div>
  );
}

const FRIENDLY: Record<string, string> = {
  web_search: 'Web search', browse_page: 'Read web page', call_api: 'API call', run_javascript: 'Run code',
  list_files: 'List files', read_file: 'Read file', search_files: 'Search files', create_file: 'Create file',
  remember: 'Save to memory', generate_image: 'Generate image', text_to_speech: 'Text to speech', delegate_task: 'Specialist agent',
  make_video: 'Make video', edit_video: 'Edit video', generate_video: 'AI video (paid)',
};

function ToolStep({ call, result, live, awaiting }: { call: any; result?: Msg; live?: LiveTool; awaiting: boolean }) {
  const [open, setOpen] = useState(false);
  const r = result?.content;
  const label = call.name === 'delegate_task' ? `${String(call.args?.agent ?? '').replace(/^./, (x: string) => x.toUpperCase())} agent` : (FRIENDLY[call.name] ?? r?.toolName ?? call.name);
  const state = r ? (r.denied ? 'declined' : r.isError ? 'failed' : 'done') : awaiting ? 'waiting' : live ? 'running' : 'pending';
  return (
    <div className={`step ${state}`}>
      <button className="step-head" onClick={() => setOpen(!open)}>
        <span className="step-dot" />
        <span className="step-label">{label}</span>
        <span className="step-state">{state === 'running' ? (live?.notes.at(-1) ?? 'running…') : state === 'waiting' ? 'waiting for approval' : state}</span>
      </button>
      {r?.display?.files?.length > 0 && <div className="att-row">{r.display.files.map((f: any) => <FileChip key={f.id} f={f} />)}</div>}
      {r?.display?.sources?.length > 0 && (
        <div className="sources">{r.display.sources.slice(0, 8).map((s: any, i: number) => <a key={i} href={s.url} target="_blank" rel="noopener noreferrer nofollow">{s.title || s.url}</a>)}</div>
      )}
      {open && (
        <div className="step-body">
          <div className="step-k">Input</div><pre>{JSON.stringify(call.args, null, 2).slice(0, 4000)}</pre>
          {r && <><div className="step-k">Result</div><pre>{String(r.content).replace(/<\/?untrusted_content[^>]*>/g, '').slice(0, 6000)}</pre></>}
        </div>
      )}
    </div>
  );
}

/** Long-task status: live plan checklist while working, and queued/interrupted state with auto-retry time. */
function TaskBar({ task, busy, onResume, onCancel }: { task: any; busy: boolean; onResume: () => void; onCancel: () => void }) {
  if (!task) return null;
  const plan: { title: string; status: string }[] = task.plan ?? [];
  const showPlan = plan.length > 0 && (busy || !['done', 'superseded', 'cancelled'].includes(task.status));
  const waiting = !busy && ['queued', 'interrupted'].includes(task.status);
  const failed = !busy && task.status === 'failed' && task.steps > 0;
  if (!showPlan && !waiting && !failed) return null;
  const at = task.nextRetryAt ? new Date(task.nextRetryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  return (
    <div className="taskbar glass">
      {showPlan && (
        <ol className="plan">{plan.map((p, i) => <li key={i} className={'plan-' + p.status}><span className="plan-dot" />{p.title}</li>)}</ol>
      )}
      {waiting && (
        <div className="task-wait">
          <span>{task.status === 'interrupted' ? 'Task was interrupted (server restart). Resuming from the last saved step…' : `Queued: all AIs are busy or at their limit. Auto retry${at ? ` at ${at}` : ''} (try ${task.attempts + 1} of ${task.maxAttempts}). Progress is saved.`}</span>
          <span className="row-end"><button className="btn ghost small" onClick={onCancel}>Cancel</button><button className="btn primary small" onClick={onResume}>Retry now</button></span>
        </div>
      )}
      {failed && (
        <div className="task-wait">
          <span>Task stopped after {task.steps} saved step{task.steps === 1 ? '' : 's'}.</span>
          <span className="row-end"><button className="btn primary small" onClick={onResume}>Resume from last step</button></span>
        </div>
      )}
    </div>
  );
}
