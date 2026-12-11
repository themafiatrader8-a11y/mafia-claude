import { useEffect, useRef, useState } from 'react';
import { api, type Project } from '../api';
import { go } from '../router';
import { IconChat, IconFile, IconFolder, IconPlusChat, IconTrash } from './Icons';

export function ProjectsPage() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [name, setName] = useState('');
  const [err, setErr] = useState('');
  const load = () => api.get('/projects').then((r) => setProjects(r.projects)).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, []);
  const create = async () => {
    if (!name.trim()) return;
    try { const r = await api.post('/projects', { name: name.trim() }); setName(''); go(`/projects/${r.project.id}`); } catch (e: any) { setErr(e.message); }
  };
  return (
    <div className="page"><div className="page-inner">
      <h2>Projects</h2>
      <p className="muted">A project keeps related chats, files, instructions and memory together. MAFIA CLAUDE uses them as context in every chat inside the project.</p>
      <div className="inline-form">
        <input placeholder="New project name" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && create()} />
        <button className="btn primary" onClick={create}>Create</button>
      </div>
      {err && <div className="form-err">{err}</div>}
      <div className="cards">
        {projects.length === 0 && <div className="muted pad">No projects yet.</div>}
        {projects.map((p) => (
          <button key={p.id} className="card glass" onClick={() => go(`/projects/${p.id}`)}>
            <IconFolder /><div className="card-title">{p.name}</div>
            <div className="muted small">{p.chat_count} chats · {p.file_count} files</div>
          </button>
        ))}
      </div>
    </div></div>
  );
}

export function ProjectPage({ projectId, onChanged }: { projectId: string; onChanged: () => void }) {
  const [data, setData] = useState<any>(null);
  const [name, setName] = useState('');
  const [instr, setInstr] = useState('');
  const [saved, setSaved] = useState('');
  const [mem, setMem] = useState('');
  const [err, setErr] = useState('');
  const fileIn = useRef<HTMLInputElement>(null);
  const load = () => api.get(`/projects/${projectId}`).then((r) => { setData(r); setName(r.project.name); setInstr(r.project.instructions); }).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, [projectId]);
  if (err) return <div className="page"><div className="page-inner"><div className="form-err">{err}</div></div></div>;
  if (!data) return <div className="page"><div className="page-inner muted">Loading…</div></div>;
  const save = async () => { await api.patch(`/projects/${projectId}`, { name, instructions: instr }); setSaved('Saved'); setTimeout(() => setSaved(''), 1500); onChanged(); };
  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    const fd = new FormData(); for (const f of Array.from(files)) fd.append('files', f); fd.append('projectId', projectId);
    try { await api.post('/files', fd); load(); } catch (e: any) { alert(e.message); }
  };
  const addMem = async () => { if (mem.trim().length < 2) return; await api.post('/memory', { content: mem.trim(), projectId }); setMem(''); load(); };
  const remove = async () => {
    if (!confirm(`Delete project "${data.project.name}"? Its chats and files are kept (moved out of the project); project memory is deleted.`)) return;
    await api.del(`/projects/${projectId}`); onChanged(); go('/projects');
  };
  return (
    <div className="page"><div className="page-inner">
      <div className="row-between">
        <input className="title-input" value={name} onChange={(e) => setName(e.target.value)} aria-label="Project name" />
        <button className="btn primary" onClick={() => go(`/new/${projectId}`)}><IconPlusChat width={18} /> New chat in project</button>
      </div>
      <section className="panel glass">
        <h3>Project instructions</h3>
        <p className="muted small">MAFIA CLAUDE follows these in every chat of this project.</p>
        <textarea rows={5} value={instr} onChange={(e) => setInstr(e.target.value)} placeholder="e.g. This is my bakery's website. Use a friendly tone, prices are in INR." />
        <div className="row-end">{saved && <span className="ok-text">{saved}</span>}<button className="btn primary" onClick={save}>Save</button></div>
      </section>
      <section className="panel glass">
        <h3>Chats</h3>
        {data.chats.length === 0 && <div className="muted small">No chats yet.</div>}
        {data.chats.map((c: any) => <button key={c.id} className="row-link" onClick={() => go(`/chat/${c.id}`)}><IconChat width={16} /> {c.title}</button>)}
      </section>
      <section className="panel glass">
        <div className="row-between"><h3>Files</h3><button className="btn ghost" onClick={() => fileIn.current?.click()}>Upload</button></div>
        <input ref={fileIn} type="file" multiple hidden onChange={(e) => upload(e.target.files)} />
        {data.files.length === 0 && <div className="muted small">No files yet. The assistant can read, search and summarise files you add here.</div>}
        {data.files.map((f: any) => (
          <div key={f.id} className="row-link static">
            <IconFile width={16} /><a href={`/api/files/${f.id}/download`}>{f.name}</a>
            <span className="muted small">{(f.size / 1024).toFixed(1)} KB · {f.parse_status}</span>
            <button className="icon-btn tiny danger" title="Delete file" onClick={async () => { if (confirm(`Delete ${f.name}?`)) { await api.del(`/files/${f.id}`); load(); } }}><IconTrash width={14} /></button>
          </div>
        ))}
      </section>
      <section className="panel glass">
        <h3>Project memory</h3>
        {data.memories.map((m: any) => (
          <div key={m.id} className="row-link static"><span>{m.content}</span>
            <button className="icon-btn tiny danger" title="Delete" onClick={async () => { await api.del(`/memory/${m.id}`); load(); }}><IconTrash width={14} /></button></div>
        ))}
        <div className="inline-form"><input placeholder="Add something the assistant should remember in this project" value={mem} onChange={(e) => setMem(e.target.value)} /><button className="btn ghost" onClick={addMem}>Add</button></div>
      </section>
      <button className="btn danger-outline" onClick={remove}><IconTrash width={16} /> Delete project</button>
    </div></div>
  );
}
