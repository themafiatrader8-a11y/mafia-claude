import { useEffect, useState } from 'react';
import { api, type ChatSummary } from '../api';
import { go } from '../router';
import { IconChat, IconEdit, IconSearch, IconTrash } from './Icons';

export function ChatsPage({ chats, onChanged }: { chats: ChatSummary[]; onChanged: () => void }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<ChatSummary[] | null>(null);
  useEffect(() => {
    if (!q.trim()) { setResults(null); return; }
    const t = setTimeout(() => api.get(`/chats?search=${encodeURIComponent(q.trim())}`).then((r) => setResults(r.chats)).catch(() => {}), 250);
    return () => clearTimeout(t);
  }, [q]);
  const list = results ?? chats;
  const rename = async (c: ChatSummary) => { const t = prompt('Rename chat', c.title); if (t?.trim()) { await api.patch(`/chats/${c.id}`, { title: t.trim() }); onChanged(); if (results) setResults(results.map((x) => x.id === c.id ? { ...x, title: t.trim() } : x)); } };
  const remove = async (c: ChatSummary) => { if (confirm(`Delete "${c.title}"?`)) { await api.del(`/chats/${c.id}`); onChanged(); if (results) setResults(results.filter((x) => x.id !== c.id)); } };
  return (
    <div className="page">
      <div className="page-inner">
        <h2>Chats</h2>
        <div className="search glass"><IconSearch width={18} /><input placeholder="Search titles and messages…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search chats" /></div>
        <div className="list">
          {list.length === 0 && <div className="muted pad">{q ? 'No chats match.' : 'No chats yet. Start one with New Chat.'}</div>}
          {list.map((c) => (
            <div className="list-row glass" key={c.id}>
              <button className="list-main" onClick={() => go(`/chat/${c.id}`)}><IconChat width={18} /><span className="list-title">{c.title}</span><span className="muted small">{new Date(c.updated_at).toLocaleString()}</span></button>
              <button className="icon-btn tiny" title="Rename" onClick={() => rename(c)}><IconEdit width={15} /></button>
              <button className="icon-btn tiny danger" title="Delete" onClick={() => remove(c)}><IconTrash width={15} /></button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
