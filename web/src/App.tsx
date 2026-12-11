import { useCallback, useEffect, useState } from 'react';
import { api, type ChatSummary, type User } from './api';
import { go, useRoute } from './router';
import { AuthScreen } from './components/AuthScreen';
import { Sidebar } from './components/Sidebar';
import { ChatView } from './components/ChatView';
import { ChatsPage } from './components/ChatsPage';
import { ProjectsPage, ProjectPage } from './components/Projects';
import { SettingsPage } from './components/Settings';
import { ProfileMenu } from './components/ProfileMenu';
import { IconMenu } from './components/Icons';
import { Crown } from './components/Brand';

export function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [drawer, setDrawer] = useState(false);
  const route = useRoute();

  useEffect(() => { api.get('/auth/me').then((r) => setUser(r.user)).catch(() => setUser(null)); }, []);
  const refreshChats = useCallback(() => { if (user) api.get('/chats').then((r) => setChats(r.chats)).catch(() => {}); }, [user]);
  useEffect(refreshChats, [refreshChats]);
  useEffect(() => setDrawer(false), [route.join('/')]);

  if (user === undefined) return <div className="boot"><Crown size={64} glow /></div>;
  if (!user) return <AuthScreen onAuth={setUser} />;

  const [section, id] = route;
  let view;
  if (section === 'chat' && id) view = <ChatView key={id} chatId={id} onChanged={refreshChats} />;
  else if (section === 'chats') view = <ChatsPage chats={chats} onChanged={refreshChats} />;
  else if (section === 'projects' && id) view = <ProjectPage key={id} projectId={id} onChanged={refreshChats} />;
  else if (section === 'projects') view = <ProjectsPage />;
  else if (section === 'settings') view = <SettingsPage tab={id ?? 'providers'} user={user} />;
  else view = <ChatView key={`new-${route[1] ?? ''}`} chatId={null} projectId={section === 'new' ? route[1] : undefined} onChanged={refreshChats} />;

  const logout = async () => { await api.post('/auth/logout'); setUser(null); go('/'); };

  return (
    <div className={`shell ${drawer ? 'drawer-open' : ''}`}>
      <Sidebar chats={chats} active={route} onChanged={refreshChats} onClose={() => setDrawer(false)} />
      <div className="scrim" onClick={() => setDrawer(false)} />
      <main className="main">
        <header className="topbar">
          <button className="icon-btn only-mobile" aria-label="Open menu" onClick={() => setDrawer(true)}><IconMenu /></button>
          <div className="topbar-brand only-mobile"><Crown size={26} /><span>MAFIA <b>CLAUDE</b></span></div>
          <div className="spacer" />
          <ProfileMenu user={user} onLogout={logout} />
        </header>
        {view}
      </main>
    </div>
  );
}
