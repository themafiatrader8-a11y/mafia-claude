import { useState } from 'react';
import { api, type ChatSummary } from '../api';
import { go } from '../router';
import { Crown } from './Brand';
import { IconChat, IconChevron, IconDots, IconFolder, IconHistory, IconPlusChat, IconSettings, IconTool, IconX } from './Icons';

export function Sidebar({ chats, active, onChanged, onClose }: { chats: ChatSummary[]; active: string[]; onChanged: () => void; onClose: () => void }) {
  const [histOpen, setHistOpen] = useState(true);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const isNew = active.length === 0 || active[0] === 'new';
  const rename = async (c: ChatSummary) => {
    setMenuFor(null);
    const t = prompt('Rename chat', c.title);
    if (t && t.trim()) { await api.patch(`/chats/${c.id}`, { title: t.trim() }); onChanged(); }
  };
  const remove = async (c: ChatSummary) => {
    setMenuFor(null);
    if (!confirm(`Delete "${c.title}"? This cannot be undone.`)) return;
    await api.del(`/chats/${c.id}`); onChanged();
    if (active[1] === c.id) go('/');
  };
  return (
    <aside className="sidebar glass">
      <div className="side-brand">
        <Crown size={58} glow />
        <div>
          <div className="side-name"><span className="wm-mafia">MAFIA</span><br /><span className="wm-claude">CLAUDE</span></div>
          <div className="side-sub">— AI Assistant —</div>
        </div>
        <button className="icon-btn only-mobile close-drawer" aria-label="Close menu" onClick={onClose}><IconX /></button>
      </div>
      <nav className="side-nav">
        <button className={`nav-item primary ${isNew ? 'active' : ''}`} onClick={() => go('/')}><IconPlusChat /> New Chat</button>
        <button className={`nav-item ${active[0] === 'chats' ? 'active' : ''}`} onClick={() => go('/chats')}><IconChat /> Chats</button>
        <button className={`nav-item ${active[0] === 'projects' ? 'active' : ''}`} onClick={() => go('/projects')}><IconFolder /> Projects</button>
        <button className={`nav-item ${active[0] === 'settings' && active[1] === 'connectors' ? 'active' : ''}`} onClick={() => go('/settings/connectors')}><IconTool /> Connectors</button>
        <button className={`nav-item ${active[0] === 'settings' && active[1] !== 'connectors' ? 'active' : ''}`} onClick={() => go('/settings/providers')}><IconSettings /> Settings</button>
      </nav>
      <div className="side-divider" />
      <button className="hist-head" onClick={() => setHistOpen(!histOpen)} aria-expanded={histOpen}>
        <IconHistory width={18} /> Chat History <IconChevron width={16} className={histOpen ? 'chev open' : 'chev'} />
      </button>
      {histOpen && (
        <div className="hist-list">
          {chats.length === 0 && <div className="hist-empty">No chats yet.</div>}
          {chats.slice(0, 50).map((c) => (
            <div key={c.id} className={`hist-item ${active[1] === c.id ? 'active' : ''}`}>
              <button className="hist-link" onClick={() => go(`/chat/${c.id}`)} title={c.title}><IconChat width={17} /><span>{c.title}</span></button>
              <button className="icon-btn tiny" aria-label="Chat options" onClick={() => setMenuFor(menuFor === c.id ? null : c.id)}><IconDots width={16} /></button>
              {menuFor === c.id && (
                <div className="menu small">
                  <button onClick={() => rename(c)}>Rename</button>
                  <button className="danger" onClick={() => remove(c)}>Delete</button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </aside>
  );
}
