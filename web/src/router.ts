import { useEffect, useState } from 'react';

/** Hash routes: #/ , #/chat/:id , #/chats , #/projects , #/projects/:id , #/settings/:tab */
export function useRoute(): string[] {
  const get = () => (window.location.hash.replace(/^#\/?/, '') || '').split('/').filter(Boolean);
  const [r, setR] = useState(get);
  useEffect(() => { const f = () => setR(get()); window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f); }, []);
  return r;
}
export function go(path: string) { window.location.hash = path.startsWith('/') ? path : `/${path}`; }
