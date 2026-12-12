import { memo, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import { IconCheck, IconCopy } from './Icons';
import { openPreview, PREVIEWABLE } from './Preview';

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node && typeof node === 'object' && 'props' in (node as any)) return textOf((node as any).props.children);
  return '';
}

function Pre({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const child: any = Array.isArray(children) ? children[0] : children;
  const lang = /language-(\w+)/.exec(child?.props?.className ?? '')?.[1] ?? 'code';
  return (
    <div className="codeblock">
      <div className="code-head"><span>{lang}</span>
        <span className="spacer" />
        {PREVIEWABLE.has(lang.toLowerCase()) && <button onClick={() => openPreview({ code: textOf(child?.props?.children), lang: lang.toLowerCase() })}>▶ Preview</button>}
        <button onClick={() => { navigator.clipboard.writeText(textOf(child?.props?.children)); setCopied(true); setTimeout(() => setCopied(false), 1200); }}>
          {copied ? <><IconCheck width={14} /> Copied</> : <><IconCopy width={14} /> Copy</>}
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[[rehypeHighlight, { detect: true, ignoreMissing: true }]]}
        components={{
          pre: Pre as any,
          a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer nofollow">{children}</a>,
          table: ({ children }) => <div className="table-wrap"><table>{children}</table></div>,
        }}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
