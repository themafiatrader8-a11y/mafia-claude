import { useEffect, useRef, useState } from 'react';
import type { User } from '../api';
import { go } from '../router';
import { IconLogout, IconSettings, IconUser } from './Icons';

export function ProfileMenu({ user, onLogout }: { user: User; onLogout: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const f = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', f); return () => document.removeEventListener('mousedown', f);
  }, []);
  return (
    <div className="profile" ref={ref}>
      <button className="avatar-btn" aria-label="Account" onClick={() => setOpen(!open)}><IconUser /></button>
      {open && (
        <div className="menu">
          <div className="menu-head"><div className="menu-name">{user.name || 'Account'}</div><div className="menu-sub">{user.email}</div></div>
          <button onClick={() => { setOpen(false); go('/settings/account'); }}><IconSettings width={16} /> Account & settings</button>
          <button onClick={onLogout}><IconLogout width={16} /> Sign out</button>
        </div>
      )}
    </div>
  );
}
