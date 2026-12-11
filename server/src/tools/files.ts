import { z } from 'zod';
import { q } from '../db/pool.js';
import { getFile, saveFile, searchFiles } from '../lib/storage.js';
import { untrusted, type ToolDef } from './types.js';

const ListIn = z.object({ limit: z.number().int().min(1).max(50).optional() });
export const listFiles: ToolDef<typeof ListIn> = {
  id: 'list_files', name: 'List files', category: 'documents',
  description: "List the user's uploaded and generated files (current project first) with ids, names, types and sizes.",
  input: ListIn, schema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } } },
  auth: 'Signed-in user; only their own files.', permission: 'auto',
  available: async () => ({ ok: true }),
  async run(args, ctx) {
    const rows = await q(`SELECT id, name, mime, size, source, parse_status, project_id FROM files WHERE user_id=$1
      ORDER BY (project_id = $2) DESC NULLS LAST, created_at DESC LIMIT $3`, [ctx.userId, ctx.projectId, args.limit ?? 20]);
    if (!rows.length) return { content: 'The user has no files.' };
    return { content: rows.map((r: any) => `${r.id} | ${r.name} | ${r.mime} | ${r.size} bytes | ${r.source} | ${r.parse_status}`).join('\n') };
  },
};

const ReadIn = z.object({ file_id: z.string().uuid(), offset: z.number().int().min(0).optional(), max_chars: z.number().int().min(200).max(80000).optional() });
export const readFileTool: ToolDef<typeof ReadIn> = {
  id: 'read_file', name: 'Read file', category: 'documents',
  description: 'Read the extracted text of one of the user\'s files (PDF, DOCX, text, CSV, code…). Use offset to page through long files.',
  input: ReadIn, schema: { type: 'object', properties: { file_id: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, max_chars: { type: 'integer', minimum: 200, maximum: 80000 } }, required: ['file_id'] },
  auth: 'Signed-in user; only their own files.', permission: 'auto',
  available: async () => ({ ok: true }),
  async run(args, ctx) {
    const f = await getFile(ctx.userId, args.file_id);
    if (!f) return { content: 'File not found.', isError: true };
    if (!f.text_content) return { content: `File "${f.name}" has no extractable text (${f.parse_status}).`, isError: true };
    const off = args.offset ?? 0, max = args.max_chars ?? 30000;
    const part = f.text_content.slice(off, off + max);
    const more = f.text_content.length > off + max ? `\n…[${f.text_content.length - off - max} more chars; continue with offset ${off + max}]` : '';
    return { content: untrusted(`file:${f.name}`, part + more) };
  },
};

const SearchIn = z.object({ query: z.string().min(1).max(200) });
export const searchFilesTool: ToolDef<typeof SearchIn> = {
  id: 'search_files', name: 'Search files', category: 'documents',
  description: "Full-text search across the user's files. Returns matching files with snippets.",
  input: SearchIn, schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  auth: 'Signed-in user; only their own files.', permission: 'auto',
  available: async () => ({ ok: true }),
  async run(args, ctx) {
    const rows = await searchFiles(ctx.userId, args.query, ctx.projectId);
    if (!rows.length) return { content: 'No files matched.' };
    return { content: untrusted('file_search', rows.map((r) => `${r.id} | ${r.name}\n${r.snippet}`).join('\n\n')) };
  },
};

const CreateIn = z.object({
  filename: z.string().min(1).max(120).regex(/^[^\\/]+\.[A-Za-z0-9]{1,8}$/, 'needs a name with an extension'),
  content: z.string().max(2_000_000),
});
const MIME: Record<string, string> = { md: 'text/markdown', txt: 'text/plain', html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript',
  ts: 'text/plain', json: 'application/json', csv: 'text/csv', py: 'text/x-python', svg: 'image/svg+xml', xml: 'application/xml', yml: 'text/yaml', yaml: 'text/yaml', sql: 'text/plain' };
export const createFile: ToolDef<typeof CreateIn> = {
  id: 'create_file', name: 'Create document / file', category: 'documents',
  description: 'Create a downloadable file for the user (Markdown report, HTML page, CSV, JSON, code, SVG…). The user gets a download link in the chat.',
  input: CreateIn, schema: { type: 'object', properties: { filename: { type: 'string', description: 'e.g. report.md, index.html' }, content: { type: 'string' } }, required: ['filename', 'content'] },
  auth: 'Signed-in user.', permission: 'auto',
  available: async () => ({ ok: true }),
  async run(args, ctx) {
    const ext = args.filename.split('.').pop()!.toLowerCase();
    const f = await saveFile(ctx.userId, ctx.projectId, args.filename, MIME[ext] ?? 'text/plain', Buffer.from(args.content, 'utf8'), 'generated');
    return { content: `Created file "${f.name}" (${f.size} bytes, id ${f.id}). The user sees a download link.`, display: { files: [{ id: f.id, name: f.name, mime: f.mime }] } };
  },
};
