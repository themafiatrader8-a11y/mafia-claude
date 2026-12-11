import { z } from 'zod';
import { connOf, listProviders } from '../providers/store.js';
import { saveFile } from '../lib/storage.js';
import type { ToolDef } from './types.js';

/** Image generation and speech use the user's own OpenAI key (billed by OpenAI). */
async function openaiConn(userId: string) {
  const p = (await listProviders(userId)).find((r) => r.kind === 'openai' && r.enabled && r.status === 'working');
  return p ? connOf(p) : null;
}
const needOpenAI = async ({ userId }: { userId: string }) =>
  (await openaiConn(userId)) ? { ok: true } : { ok: false, reason: 'Needs a working OpenAI provider (Settings → AI Providers).' };

const ImgIn = z.object({ prompt: z.string().min(3).max(4000), size: z.enum(['1024x1024', '1536x1024', '1024x1536']).optional() });
export const generateImage: ToolDef<typeof ImgIn> = {
  id: 'generate_image', name: 'Generate image', category: 'media',
  description: 'Create an image from a text description using the connected OpenAI image model. Costs the user API credits; use only when they ask for an image.',
  input: ImgIn,
  schema: { type: 'object', properties: { prompt: { type: 'string' }, size: { type: 'string', enum: ['1024x1024', '1536x1024', '1024x1536'] } }, required: ['prompt'] },
  auth: 'OpenAI API key.', permission: 'auto', timeoutMs: 120_000,
  available: needOpenAI,
  async run(args, ctx) {
    const conn = (await openaiConn(ctx.userId))!;
    const r = await fetch(`${conn.baseUrl}/images/generations`, { method: 'POST', signal: ctx.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${conn.apiKey}` },
      body: JSON.stringify({ model: 'gpt-image-1', prompt: args.prompt, size: args.size ?? '1024x1024', n: 1 }) });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) return { content: `Image generation failed: HTTP ${r.status} ${j?.error?.message ?? ''}`, isError: true };
    const b64 = j.data?.[0]?.b64_json;
    if (!b64) return { content: 'Image generation returned no image.', isError: true };
    const f = await saveFile(ctx.userId, ctx.projectId, `image-${Date.now()}.png`, 'image/png', Buffer.from(b64, 'base64'), 'generated');
    return { content: `Image created (file id ${f.id}). It is shown to the user.`, display: { files: [{ id: f.id, name: f.name, mime: f.mime }] } };
  },
};

const TtsIn = z.object({ text: z.string().min(1).max(4000), voice: z.string().max(20).optional() });
export const textToSpeech: ToolDef<typeof TtsIn> = {
  id: 'text_to_speech', name: 'Text to speech', category: 'media',
  description: 'Turn text into an MP3 voice recording using the connected OpenAI speech model.',
  input: TtsIn,
  schema: { type: 'object', properties: { text: { type: 'string' }, voice: { type: 'string', description: 'alloy, ash, coral, echo, fable, nova, onyx, sage, shimmer' } }, required: ['text'] },
  auth: 'OpenAI API key.', permission: 'auto', timeoutMs: 120_000,
  available: needOpenAI,
  async run(args, ctx) {
    const conn = (await openaiConn(ctx.userId))!;
    const r = await fetch(`${conn.baseUrl}/audio/speech`, { method: 'POST', signal: ctx.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${conn.apiKey}` },
      body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: args.voice ?? 'alloy', input: args.text, response_format: 'mp3' }) });
    if (!r.ok) return { content: `Speech generation failed: HTTP ${r.status}`, isError: true };
    const f = await saveFile(ctx.userId, ctx.projectId, `speech-${Date.now()}.mp3`, 'audio/mpeg', Buffer.from(await r.arrayBuffer()), 'generated');
    return { content: `Audio created (file id ${f.id}). The user can play it in the chat.`, display: { files: [{ id: f.id, name: f.name, mime: f.mime }] } };
  },
};

/** Speech-to-text for the composer mic. Returns null when no OpenAI provider is connected. */
export async function transcribe(userId: string, audio: Buffer, mime: string): Promise<string | null> {
  const conn = await openaiConn(userId);
  if (!conn) return null;
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(audio)], { type: mime }), mime.includes('mp4') ? 'audio.mp4' : 'audio.webm');
  form.append('model', 'gpt-4o-mini-transcribe');
  const r = await fetch(`${conn.baseUrl}/audio/transcriptions`, { method: 'POST', headers: { authorization: `Bearer ${conn.apiKey}` }, body: form });
  if (!r.ok) throw new Error(`Transcription failed: HTTP ${r.status}`);
  const j: any = await r.json();
  return j.text ?? '';
}

export async function sttAvailable(userId: string): Promise<boolean> { return !!(await openaiConn(userId)); }
