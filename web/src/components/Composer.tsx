import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { api } from '../api';
import { IconClip, IconFile, IconMic, IconSend, IconStop, IconX } from './Icons';

export interface Attachment { id: string; name: string; mime: string; parse_status?: string }

export function Composer({ busy, onSend, onStop, projectId, autoFocus }: {
  busy: boolean; onSend: (text: string, atts: Attachment[]) => void; onStop: () => void; projectId?: string | null; autoFocus?: boolean;
}) {
  const [text, setText] = useState('');
  const [atts, setAtts] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [err, setErr] = useState('');
  const [rec, setRec] = useState<'idle' | 'listening' | 'transcribing'>('idle');
  const [sttServer, setSttServer] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const fileIn = useRef<HTMLInputElement>(null);
  const mediaRef = useRef<{ stop: () => void } | null>(null);
  const SR: any = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;

  useEffect(() => { api.get('/settings').then((r) => setSttServer(!!r.stt)).catch(() => {}); }, []);
  useEffect(() => {
    const el = ta.current; if (!el) return;
    el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [text]);

  const send = () => {
    if (busy || uploading || (!text.trim() && !atts.length)) return;
    onSend(text.trim(), atts); setText(''); setAtts([]); setErr('');
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !(e.nativeEvent as any).isComposing && window.matchMedia('(pointer: fine)').matches) { e.preventDefault(); send(); }
  };
  const [drag, setDrag] = useState(false);
  const upload = async (files: FileList | File[] | null) => {
    if (!files?.length) return;
    setUploading(true); setErr('');
    try {
      const fd = new FormData();
      for (const f of Array.from(files).slice(0, 10)) fd.append('files', f);
      if (projectId) fd.append('projectId', projectId);
      const r = await api.post('/files', fd);
      setAtts((a) => [...a, ...r.files]);
    } catch (e: any) { setErr(e.message); } finally { setUploading(false); if (fileIn.current) fileIn.current.value = ''; }
  };

  const voice = async () => {
    if (rec !== 'idle') { mediaRef.current?.stop(); return; }
    setErr('');
    if (sttServer && navigator.mediaDevices?.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const mr = new MediaRecorder(stream);
        const chunks: Blob[] = [];
        mr.ondataavailable = (e) => chunks.push(e.data);
        mr.onstop = async () => {
          stream.getTracks().forEach((t) => t.stop());
          setRec('transcribing');
          try {
            const raw = new Blob(chunks, { type: mr.mimeType || 'audio/webm' });
            // WAV works with every speech-to-text provider (Gemini does not accept WebM); fall back to the original if decoding fails.
            const wav = await toWav16k(raw).catch(() => null);
            const fd = new FormData(); fd.append('audio', wav ?? raw, wav ? 'voice.wav' : 'voice.webm');
            const r = await api.post('/settings/transcribe', fd);
            setText((t) => (t ? `${t} ${r.text}` : r.text));
          } catch (e: any) { setErr(e.message); } finally { setRec('idle'); }
        };
        mr.start(); setRec('listening'); mediaRef.current = { stop: () => mr.stop() };
      } catch { setErr('Microphone permission was denied.'); }
      return;
    }
    if (SR) {
      const r = new SR(); r.interimResults = false; r.continuous = false; r.lang = navigator.language || 'en-IN';
      r.onresult = (e: any) => { const t = Array.from(e.results).map((x: any) => x[0].transcript).join(' '); setText((p) => (p ? `${p} ${t}` : t)); };
      r.onerror = (e: any) => setErr(`Voice input error: ${e.error}`);
      r.onend = () => setRec('idle');
      r.start(); setRec('listening'); mediaRef.current = { stop: () => r.stop() };
      return;
    }
    setErr('Voice input is not available: this browser has no speech recognition and no Gemini or OpenAI provider is connected for speech-to-text.');
  };

  return (
    <div className="composer-wrap">
      {err && <div className="composer-err">{err}<button className="icon-btn tiny" onClick={() => setErr('')}><IconX width={14} /></button></div>}
      <div className={`composer glass ${busy ? 'busy' : ''} ${drag ? 'drag' : ''}`}
        onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDrag(true); } }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); setDrag(false); upload(e.dataTransfer.files); } }}>
        {atts.length > 0 && (
          <div className="att-row">
            {atts.map((a) => (
              <span key={a.id} className="chip" title={a.parse_status}>
                {a.mime?.startsWith('image/') && !a.mime.includes('svg') ? <img className="att-thumb" src={`/api/files/${a.id}/download?inline=1`} alt="" /> : <IconFile width={14} />} {a.name}
                <button aria-label={`Remove ${a.name}`} onClick={() => setAtts(atts.filter((x) => x.id !== a.id))}><IconX width={12} /></button>
              </span>
            ))}
          </div>
        )}
        <textarea ref={ta} rows={1} value={text} autoFocus={autoFocus} placeholder={rec === 'listening' ? 'Listening… tap the mic to finish' : 'Ask anything to MAFIA CLAUDE…'}
          onChange={(e) => setText(e.target.value)} onKeyDown={onKey} aria-label="Message"
          onPaste={(e) => {
            // Pasted screenshots/images (and copied files) are attached, like in Claude.
            const files = Array.from(e.clipboardData.files);
            if (files.length) { e.preventDefault(); upload(files.map((f, i) => (f.name && f.name !== 'image.png' ? f : new File([f], `pasted-${Date.now()}-${i}.${(f.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`, { type: f.type })))); }
          }} />
        <div className="composer-bar">
          <input ref={fileIn} type="file" multiple hidden onChange={(e) => upload(e.target.files)} />
          <button className="round-btn" aria-label="Attach files" title="Attach files" onClick={() => fileIn.current?.click()} disabled={uploading}>
            {uploading ? <span className="spin" /> : <IconClip />}
          </button>
          <div className="spacer" />
          <button className={`round-btn ${rec !== 'idle' ? 'rec' : ''}`} aria-label="Voice input" title="Voice input" onClick={voice} disabled={rec === 'transcribing'}>
            {rec === 'transcribing' ? <span className="spin" /> : <IconMic />}
          </button>
          {busy
            ? <button className="send-btn stop" aria-label="Stop generating" title="Stop" onClick={onStop}><IconStop /></button>
            : <button className="send-btn" aria-label="Send" title="Send" onClick={send} disabled={uploading || (!text.trim() && !atts.length)}><IconSend /></button>}
        </div>
      </div>
    </div>
  );
}

/** Decodes any recorded audio and re-encodes it as 16 kHz mono 16-bit WAV (small, and accepted by every STT provider). */
async function toWav16k(blob: Blob): Promise<Blob> {
  const AC: typeof AudioContext = (window as any).AudioContext || (window as any).webkitAudioContext;
  const ctx = new AC();
  try {
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    const rate = 16000;
    const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * rate)), rate);
    const src = off.createBufferSource(); src.buffer = decoded; src.connect(off.destination); src.start();
    const pcm = (await off.startRendering()).getChannelData(0);
    const buf = new ArrayBuffer(44 + pcm.length * 2);
    const v = new DataView(buf);
    const w = (o: number, t: string) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
    w(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
    v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, pcm.length * 2, true);
    for (let i = 0; i < pcm.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i])) * 0x7fff, true);
    return new Blob([buf], { type: 'audio/wav' });
  } finally { ctx.close().catch(() => {}); }
}
