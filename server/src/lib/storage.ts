import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { one, q } from '../db/pool.js';

export interface FileRow {
  id: string; user_id: string; project_id: string | null; name: string; mime: string; size: number;
  storage_key: string; source: 'upload' | 'generated'; text_content: string | null; parse_status: string; created_at: string;
}

function keyPath(key: string): string {
  // keys are "<userId>/<random>" and never come from user input
  if (!/^[0-9a-f-]{36}\/[A-Za-z0-9_-]{20,}$/.test(key)) throw new Error('bad storage key');
  return path.resolve(config.storageDir, key);
}

export async function putFile(userId: string, data: Buffer): Promise<string> {
  const key = `${userId}/${crypto.randomBytes(18).toString('base64url')}`;
  const p = keyPath(key);
  await fs.mkdir(path.dirname(p), { recursive: true, mode: 0o700 });
  await fs.writeFile(p, data, { mode: 0o600 });
  return key;
}

export async function readFileData(key: string): Promise<Buffer> { return fs.readFile(keyPath(key)); }
export async function removeFileData(key: string): Promise<void> { await fs.rm(keyPath(key), { force: true }); }

const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|xml|html?|css|js|jsx|ts|tsx|py|java|go|rs|rb|php|c|h|cpp|cs|sh|ya?ml|toml|ini|sql|log|env\.example)$/i;

export function safeName(name: string): string {
  return name.replace(/[\\/\0\r\n]/g, '_').replace(/^\.+/, '').slice(0, 180) || 'file';
}

/** Extracts searchable text from supported documents. */
export async function extractText(name: string, mime: string, data: Buffer): Promise<{ text: string | null; status: string }> {
  try {
    if (mime === 'application/pdf' || /\.pdf$/i.test(name)) {
      const { extractText: pdfText, getDocumentProxy } = await import('unpdf');
      const pdf = await getDocumentProxy(new Uint8Array(data));
      const { text, totalPages } = await pdfText(pdf, { mergePages: false });
      const pages = (text as string[]).map((t, i) => `--- page ${i + 1} ---\n${t}`).join('\n');
      return { text: pages.slice(0, 2_000_000), status: `parsed (${totalPages} pages)` };
    }
    if (/\.docx$/i.test(name) || mime.includes('officedocument.wordprocessingml')) {
      const mammoth = await import('mammoth');
      const r = await mammoth.extractRawText({ buffer: data });
      return { text: r.value.slice(0, 2_000_000), status: 'parsed' };
    }
    if (mime.startsWith('text/') || mime === 'application/json' || TEXT_EXT.test(name)) {
      return { text: data.toString('utf8').slice(0, 2_000_000), status: 'parsed' };
    }
    if (mime.startsWith('image/')) return { text: null, status: 'image' };
    return { text: null, status: 'unsupported' };
  } catch (e: any) {
    return { text: null, status: `parse_failed: ${String(e?.message ?? e).slice(0, 120)}` };
  }
}

export async function saveFile(userId: string, projectId: string | null, name: string, mime: string, data: Buffer, source: 'upload' | 'generated'): Promise<FileRow> {
  const key = await putFile(userId, data);
  const { text, status } = await extractText(name, mime, data);
  const row = await one<FileRow>(`INSERT INTO files(user_id, project_id, name, mime, size, storage_key, source, text_content, parse_status)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`, [userId, projectId, safeName(name), mime, data.length, key, source, text, status]);
  return row!;
}

export async function getFile(userId: string, id: string): Promise<FileRow | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
  return one<FileRow>('SELECT * FROM files WHERE user_id=$1 AND id=$2', [userId, id]);
}

export async function searchFiles(userId: string, query: string, projectId: string | null, limit = 10) {
  return q<{ id: string; name: string; mime: string; snippet: string }>(
    `SELECT id, name, mime,
       ts_headline('simple', coalesce(text_content,''), plainto_tsquery('simple', $2), 'MaxWords=40, MinWords=15') AS snippet
     FROM files WHERE user_id=$1
       AND ($3::uuid IS NULL OR project_id=$3 OR project_id IS NULL)
       AND (to_tsvector('simple', coalesce(name,'') || ' ' || coalesce(text_content,'')) @@ plainto_tsquery('simple', $2) OR name ILIKE '%' || $2 || '%')
     ORDER BY created_at DESC LIMIT $4`, [userId, query, projectId, limit]);
}
