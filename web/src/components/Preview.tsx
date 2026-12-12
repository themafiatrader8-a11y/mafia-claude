import { useEffect, useRef, useState } from 'react';
import { IconCheck, IconCopy, IconX } from './Icons';

/** Languages whose code blocks can be shown live, like Claude artifacts. */
export const PREVIEWABLE = new Set(['html', 'htm', 'svg', 'xml']);

export interface PreviewItem { code: string; lang: string }

/** Opens the preview panel from anywhere (e.g. a code block inside a message). */
export function openPreview(item: PreviewItem) { window.dispatchEvent(new CustomEvent<PreviewItem>('mc-preview', { detail: item })); }

export function asDocument({ code, lang }: PreviewItem): string {
  const isSvg = lang === 'svg' || (lang === 'xml' && /^\s*<svg[\s>]/i.test(code));
  if (isSvg) return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0;display:grid;place-items:center;min-height:100vh;background:#fff">${code}</body>`;
  return code;
}

/** Side panel (full screen on phones) that renders HTML/SVG in an isolated sandbox frame. */
export function PreviewPanel() {
  const [item, setItem] = useState<PreviewItem | null>(null);
  const [tab, setTab] = useState<'preview' | 'code'>('preview');
  const [copied, setCopied] = useState(false);
  const [n, setN] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const on = (e: Event) => { setItem((e as CustomEvent<PreviewItem>).detail); setTab('preview'); setN((x) => x + 1); };
    window.addEventListener('mc-preview', on);
    return () => window.removeEventListener('mc-preview', on);
  }, []);
  useEffect(() => {
    if (!item) return;
    const on = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow || e.data?.type !== 'mc-sandbox-ready') return;
      frame.current!.contentWindow!.postMessage({ type: 'mc-render', html: asDocument(item) }, '*');
    };
    window.addEventListener('message', on);
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setItem(null); };
    window.addEventListener('keydown', esc);
    return () => { window.removeEventListener('message', on); window.removeEventListener('keydown', esc); };
  }, [item]);

  if (!item) return null;
  const isSvg = asDocument(item) !== item.code;
  const download = () => {
    const blob = new Blob([item.code], { type: isSvg ? 'image/svg+xml' : 'text/html' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = isSvg ? 'mafia-claude.svg' : 'mafia-claude.html';
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
  return (
    <aside className="preview-panel" role="dialog" aria-label="Preview">
      <div className="preview-head">
        <div className="seg">
          <button className={tab === 'preview' ? 'on' : ''} onClick={() => setTab('preview')}>Preview</button>
          <button className={tab === 'code' ? 'on' : ''} onClick={() => setTab('code')}>Code</button>
        </div>
        <div className="spacer" />
        <button className="btn ghost small" onClick={() => { navigator.clipboard.writeText(item.code); setCopied(true); setTimeout(() => setCopied(false), 1200); }}>
          {copied ? <IconCheck width={14} /> : <IconCopy width={14} />} Copy
        </button>
        <button className="btn ghost small" onClick={download}>Download</button>
        <button className="icon-btn" aria-label="Close preview" onClick={() => setItem(null)}><IconX width={18} /></button>
      </div>
      {tab === 'preview'
        ? <iframe key={n} ref={frame} className="preview-frame" title="Preview" src="/sandbox.html" sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads" />
        : <pre className="preview-code">{item.code}</pre>}
    </aside>
  );
}
