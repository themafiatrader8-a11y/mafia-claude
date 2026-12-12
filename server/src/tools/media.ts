import { z } from 'zod';
import { connOf, listProviders, type ProviderRow } from '../providers/store.js';
import type { ProviderConn } from '../providers/types.js';
import { saveFile } from '../lib/storage.js';
import { getSettings } from '../lib/settings.js';
import type { ToolDef } from './types.js';
import { MEDIA_PRICES, paidCallBlocked, recordPaidSpend } from '../providers/budget.js';

/** Pollinations: free AI images with a free account key (enter.pollinations.ai). */
const POLLINATIONS_URL = () => (process.env.POLLINATIONS_URL ?? 'https://gen.pollinations.ai').replace(/\/+$/, '');
export async function pollinationsKey(userId: string): Promise<string | null> {
  return (await getSettings(userId)).secrets.pollinations_key || null;
}

/**
 * Pollinations Classic: free, no key, no sign-up (github.com/pollinations/pollinations APIDOCS.md).
 * Limits: one image at a time per IP, at least 45 s apart, at most 768×768 in area, small logo.
 * Beyond the limit it answers 402 with Retry-After. Requests are queued here so this server never
 * sends two at once. Used whenever the user has no Pollinations key (or their key fails).
 */
const CLASSIC_URL = () => (process.env.POLLINATIONS_CLASSIC_URL ?? 'https://image.pollinations.ai').replace(/\/+$/, '');
const CLASSIC_GAP_MS = () => Number(process.env.POLLINATIONS_CLASSIC_GAP_MS ?? 46_000);
let classicChain: Promise<unknown> = Promise.resolve();
let classicLast = 0;
export class FreeImageBusy extends Error { constructor(public retryAfterSec: number) { super(`free image slot busy, next one in about ${retryAfterSec} s`); } }

function classicSize(w: number, h: number): [number, number] {
  const max = 768 * 768;
  const k = w * h > max ? Math.sqrt(max / (w * h)) : 1;
  return [Math.floor(w * k / 8) * 8, Math.floor(h * k / 8) * 8];
}

/** One keyless image; waits for the free slot (max `maxWaitMs`). */
export function classicImage(prompt: string, w: number, h: number, signal?: AbortSignal, maxWaitMs = 120_000): Promise<{ data: Buffer; mime: string }> {
  const run = async () => {
    const wait = classicLast + CLASSIC_GAP_MS() - Date.now();
    if (wait > maxWaitMs) throw new FreeImageBusy(Math.ceil(wait / 1000));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    if (signal?.aborted) throw new Error('cancelled');
    const [cw, ch] = classicSize(w, h);
    const seed = Math.floor(Math.random() * 1e9); // same URL = same cached image for anyone, so make it unique
    try {
      const r = await fetch(`${CLASSIC_URL()}/prompt/${encodeURIComponent(prompt.slice(0, 1500))}?width=${cw}&height=${ch}&seed=${seed}`, { signal });
      const type = r.headers.get('content-type') ?? '';
      if (r.status === 402 || r.status === 429) throw new FreeImageBusy(Number(r.headers.get('retry-after')) || 45);
      if (!r.ok || !type.startsWith('image/')) throw new Error(`HTTP ${r.status}`);
      return { data: Buffer.from(await r.arrayBuffer()), mime: type.split(';')[0] };
    } finally { classicLast = Date.now(); }
  };
  const p = classicChain.then(run, run);
  classicChain = p.catch(() => {});
  return p;
}

/**
 * Media tools run on the user's own provider keys:
 * - Gemini: text-to-speech and speech-to-text work on free keys; image and video (Veo) need billing enabled.
 * - OpenAI: image, speech and transcription are billed by OpenAI.
 * Nothing here is simulated: if no key can do the job, the tool is reported as unavailable.
 */
interface Media { openai: ProviderConn | null; gemini: (ProviderConn & { models: string[] }) | null }

export async function mediaConns(userId: string): Promise<Media> {
  const rows = (await listProviders(userId)).filter((r) => r.enabled && r.status === 'working');
  const o = rows.find((r) => r.kind === 'openai');
  const g = rows.find((r) => r.kind === 'gemini');
  return {
    openai: o ? connOf(o) : null,
    gemini: g ? { ...connOf(g), models: (g as ProviderRow).models?.map((m) => m.id) ?? [] } : null,
  };
}

/** First model id in the provider's own list that matches, newest version first; else the documented default. */
function geminiModel(models: string[], patterns: RegExp[], fallback: string): string {
  for (const re of patterns) {
    const hits = models.filter((m) => re.test(m)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    if (hits.length) return hits[0];
  }
  return fallback;
}

export async function geminiGenerate(g: ProviderConn, model: string, body: unknown, signal?: AbortSignal): Promise<any> {
  const r = await fetch(`${g.baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST', signal, headers: { 'content-type': 'application/json', 'x-goog-api-key': g.apiKey ?? '' }, body: JSON.stringify(body),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new MediaError(r.status, j?.error?.message ?? '');
  return j;
}

class MediaError extends Error {
  constructor(public status: number, detail: string) { super(detail); }
}

/** One plain sentence for the model/user; mentions billing when a free key cannot use a paid model. */
function mediaFail(what: string, provider: string, e: unknown): string {
  if (e instanceof MediaError) {
    if (e.status === 429) return `${what} failed: your ${provider} key has no quota for this (free keys usually can't do it; enable billing for the key or add an OpenAI key). ${e.message.slice(0, 160)}`;
    if (e.status === 401 || e.status === 403) return `${what} failed: ${provider} rejected the API key.`;
    if (e.status === 404) return `${what} failed: the ${provider} model for this is not available to your key.`;
    return `${what} failed: ${provider} HTTP ${e.status} ${e.message.slice(0, 200)}`;
  }
  return `${what} failed: ${(e as Error)?.message ?? e}`;
}

function inlinePart(j: any, prefix: string): { mime: string; data: string } | null {
  for (const part of j?.candidates?.[0]?.content?.parts ?? []) {
    const d = part.inlineData ?? part.inline_data;
    if (d?.data && String(d.mimeType ?? d.mime_type ?? '').startsWith(prefix)) return { mime: d.mimeType ?? d.mime_type, data: d.data };
  }
  return null;
}

/** Wraps raw 16-bit little-endian PCM (what Gemini TTS returns) in a WAV header so phones and browsers can play it. */
export function pcmToWav(pcm: Buffer, sampleRate = 24000, channels = 1): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE(sampleRate * channels * 2, 28); h.writeUInt16LE(channels * 2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

// ---------------------------------------------------------------- image

const ImgIn = z.object({ prompt: z.string().min(3).max(4000), size: z.enum(['1024x1024', '1536x1024', '1024x1536']).optional() });
export const generateImage: ToolDef<typeof ImgIn> = {
  id: 'generate_image', name: 'Generate image', category: 'media',
  description: 'Create an image from a text description. Free: Pollinations with the user\'s free key, else Pollinations without any key (one image per ~45 s); then OpenAI gpt-image-1 or Gemini image (paid) only if the free route failed. Use only when the user asks for an image.',
  input: ImgIn,
  schema: { type: 'object', properties: { prompt: { type: 'string' }, size: { type: 'string', enum: ['1024x1024', '1536x1024', '1024x1536'] } }, required: ['prompt'] },
  auth: 'None (free, no key). Optional free Pollinations key for no wait and no logo.', permission: 'auto', timeoutMs: 180_000,
  async available({ userId }) {
    const m = await mediaConns(userId);
    if (await pollinationsKey(userId)) return { ok: true, note: 'Free: uses your free Pollinations key first.' };
    if (m.openai) return { ok: true, note: 'Free first: Pollinations without a key (one image every ~45 s, small logo), then OpenAI (paid).' };
    return { ok: true, note: 'Free, no key: Pollinations Classic (one image every ~45 s, up to 768×768, small logo). A free Pollinations key (Settings → Free tools) removes the wait and the logo.' };
  },
  async run(args, ctx) {
    const m = await mediaConns(ctx.userId);
    let png: Buffer | null = null;
    let mime = 'image/png';
    const errors: string[] = [];
    const pk = await pollinationsKey(ctx.userId);
    if (pk) {
      const [w, h] = (args.size ?? '1024x1024').split('x');
      ctx.progress?.('Generating with Pollinations (free)');
      try {
        const r = await fetch(`${POLLINATIONS_URL()}/image/${encodeURIComponent(args.prompt)}?width=${w}&height=${h}&nologo=true&private=true`, {
          signal: ctx.signal, headers: { authorization: `Bearer ${pk}` } });
        const type = r.headers.get('content-type') ?? '';
        if (r.ok && type.startsWith('image/')) { png = Buffer.from(await r.arrayBuffer()); mime = type.split(';')[0]; }
        else errors.push(`Pollinations: HTTP ${r.status}${r.status === 401 || r.status === 403 ? ' (key rejected)' : r.status === 402 || r.status === 429 ? ' (free daily allowance used up, try later)' : ''}`);
      } catch (e: any) { errors.push(`Pollinations: ${e.message}`); }
    }
    // No key (or the key failed): Pollinations Classic, free without any key.
    if (!png) {
      const [w, h] = (args.size ?? '1024x1024').split('x').map(Number);
      ctx.progress?.('Generating with free Pollinations (no key)');
      try { const r = await classicImage(args.prompt, w, h, ctx.signal); png = r.data; mime = r.mime; }
      catch (e: any) { errors.push(`Free Pollinations (no key): ${e.message}`); }
    }
    // Paid paths only when the free one did not deliver, and only within the monthly budget.
    let block = !png && m.openai ? await paidCallBlocked(ctx.userId, MEDIA_PRICES.openaiImage, 'OpenAI image') : null;
    if (block) errors.push(block);
    if (!png && m.openai && !block) {
      const r = await fetch(`${m.openai.baseUrl}/images/generations`, { method: 'POST', signal: ctx.signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${m.openai.apiKey}` },
        body: JSON.stringify({ model: 'gpt-image-1', prompt: args.prompt, size: args.size ?? '1024x1024', n: 1 }) });
      const j: any = await r.json().catch(() => ({}));
      if (r.ok && j.data?.[0]?.b64_json) { png = Buffer.from(j.data[0].b64_json, 'base64'); await recordPaidSpend(ctx.userId, 'openai', 'gpt-image-1', MEDIA_PRICES.openaiImage, true); }
      else errors.push(`OpenAI: HTTP ${r.status} ${j?.error?.message ?? ''}`.trim());
    }
    block = !png && m.gemini ? await paidCallBlocked(ctx.userId, MEDIA_PRICES.geminiImage, 'Gemini image') : null;
    if (block) errors.push(block);
    if (!png && m.gemini && !block) {
      const model = geminiModel(m.gemini.models, [/^gemini-[\d.]+-flash-image$/, /^gemini-.*flash.*image(?!.*preview)/, /^gemini-.*image/], 'gemini-2.5-flash-image');
      ctx.progress?.(`Generating with ${model}`);
      try {
        const aspect = args.size === '1536x1024' ? '3:2' : args.size === '1024x1536' ? '2:3' : '1:1';
        const j = await geminiGenerate(m.gemini, model, {
          contents: [{ parts: [{ text: args.prompt }] }],
          generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: aspect } },
        }, ctx.signal);
        const part = inlinePart(j, 'image/');
        if (part) { png = Buffer.from(part.data, 'base64'); mime = part.mime; await recordPaidSpend(ctx.userId, 'gemini', model, MEDIA_PRICES.geminiImage, true); } else errors.push('Gemini returned no image (the prompt may have been blocked).');
      } catch (e) { errors.push(mediaFail('Gemini image', 'Gemini', e)); }
    }
    if (!png) return { content: `Image generation failed. ${errors.join(' | ')}`, isError: true };
    const ext = mime.includes('jpeg') ? 'jpg' : mime.includes('webp') ? 'webp' : 'png';
    const f = await saveFile(ctx.userId, ctx.projectId, `image-${Date.now()}.${ext}`, mime, png, 'generated');
    return { content: `Image created (file id ${f.id}). It is shown to the user.${errors.length ? ` Note: ${errors.join(' | ')}` : ''}`, display: { files: [{ id: f.id, name: f.name, mime: f.mime }] } };
  },
};

// ---------------------------------------------------------------- text to speech

const GEMINI_VOICES = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede', 'Leda', 'Orus', 'Zephyr'];
const TtsIn = z.object({ text: z.string().min(1).max(4000), voice: z.string().max(20).optional() });
export const textToSpeech: ToolDef<typeof TtsIn> = {
  id: 'text_to_speech', name: 'Text to speech', category: 'media',
  description: `Turn text into a voice recording the user can play. Uses Gemini TTS (works on free Gemini keys; voices: ${GEMINI_VOICES.join(', ')}) or OpenAI (voices: alloy, coral, nova, onyx, sage, shimmer). Write the text in the language it should be spoken in.`,
  input: TtsIn,
  schema: { type: 'object', properties: { text: { type: 'string' }, voice: { type: 'string', description: 'Optional voice name' } }, required: ['text'] },
  auth: 'Gemini API key (free tier works) or OpenAI API key.', permission: 'auto', timeoutMs: 180_000,
  async available({ userId }) {
    const m = await mediaConns(userId);
    return m.gemini || m.openai ? { ok: true } : { ok: false, reason: 'Needs a working Gemini or OpenAI provider (Settings → AI Providers).' };
  },
  async run(args, ctx) {
    const m = await mediaConns(ctx.userId);
    const errors: string[] = [];
    if (m.gemini) {
      const model = geminiModel(m.gemini.models, [/^gemini-[\d.]+-flash-tts$/, /flash.*tts/, /tts/], 'gemini-2.5-flash-preview-tts');
      const voice = GEMINI_VOICES.find((v) => v.toLowerCase() === args.voice?.toLowerCase()) ?? 'Kore';
      try {
        const j = await geminiGenerate(m.gemini, model, {
          contents: [{ parts: [{ text: args.text }] }],
          generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
        }, ctx.signal);
        const part = inlinePart(j, 'audio/');
        if (!part) throw new Error('no audio in the response');
        const rate = Number(part.mime.match(/rate=(\d+)/)?.[1] ?? 24000);
        const raw = Buffer.from(part.data, 'base64');
        const wav = /wav/.test(part.mime) ? raw : pcmToWav(raw, rate);
        const f = await saveFile(ctx.userId, ctx.projectId, `speech-${Date.now()}.wav`, 'audio/wav', wav, 'generated');
        return { content: `Audio created with Gemini ${model}, voice ${voice} (file id ${f.id}). The user can play it in the chat.`, display: { files: [{ id: f.id, name: f.name, mime: f.mime }] } };
      } catch (e) { errors.push(mediaFail('Gemini speech', 'Gemini', e)); }
    }
    if (m.openai) {
      const r = await fetch(`${m.openai.baseUrl}/audio/speech`, { method: 'POST', signal: ctx.signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${m.openai.apiKey}` },
        body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: args.voice && !GEMINI_VOICES.includes(args.voice) ? args.voice : 'alloy', input: args.text, response_format: 'mp3' }) });
      if (r.ok) {
        const f = await saveFile(ctx.userId, ctx.projectId, `speech-${Date.now()}.mp3`, 'audio/mpeg', Buffer.from(await r.arrayBuffer()), 'generated');
        return { content: `Audio created with OpenAI (file id ${f.id}). The user can play it in the chat.`, display: { files: [{ id: f.id, name: f.name, mime: f.mime }] } };
      }
      errors.push(`OpenAI speech failed: HTTP ${r.status}`);
    }
    return { content: errors.join(' | ') || 'No speech provider is connected.', isError: true };
  },
};

/** Gemini TTS to a WAV buffer, for the free video maker. Null when no Gemini key is connected. */
export async function geminiSpeakWav(userId: string, text: string, voice: string | undefined, signal: AbortSignal): Promise<Buffer | null> {
  const m = await mediaConns(userId);
  if (!m.gemini) return null;
  const model = geminiModel(m.gemini.models, [/^gemini-[\d.]+-flash-tts$/, /flash.*tts/, /tts/], 'gemini-2.5-flash-preview-tts');
  const v = GEMINI_VOICES.find((x) => x.toLowerCase() === voice?.toLowerCase()) ?? 'Kore';
  const j = await geminiGenerate(m.gemini, model, {
    contents: [{ parts: [{ text }] }],
    generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: v } } } },
  }, signal).catch((e) => { throw new Error(mediaFail('Gemini speech', 'Gemini', e)); });
  const part = inlinePart(j, 'audio/');
  if (!part) throw new Error('Gemini returned no audio');
  const raw = Buffer.from(part.data, 'base64');
  return /wav/.test(part.mime) ? raw : pcmToWav(raw, Number(part.mime.match(/rate=(\d+)/)?.[1] ?? 24000));
}

/** Free image for the video maker: Pollinations with the user's free key. */
export async function pollinationsImage(userId: string, prompt: string, w: number, h: number, signal: AbortSignal, allowKeyless = false): Promise<Buffer | null> {
  const pk = await pollinationsKey(userId);
  if (!pk) return allowKeyless ? (await classicImage(prompt, w, h, signal, 60_000)).data : null;
  const r = await fetch(`${POLLINATIONS_URL()}/image/${encodeURIComponent(prompt)}?width=${w}&height=${h}&nologo=true&private=true`, { signal, headers: { authorization: `Bearer ${pk}` } });
  if (!r.ok || !(r.headers.get('content-type') ?? '').startsWith('image/')) throw new Error(`Pollinations HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

// ---------------------------------------------------------------- video (Veo)

/** How often to check a running video job (tests shorten it). */
const POLL_MS = Number(process.env.VEO_POLL_MS ?? 10_000);
const VEO_MODELS = ['veo-3.1-fast-generate-preview', 'veo-3.1-generate-preview', 'veo-3.0-fast-generate-001'];
const VidIn = z.object({ prompt: z.string().min(3).max(2000), aspect_ratio: z.enum(['16:9', '9:16']).optional() });
export const generateVideo: ToolDef<typeof VidIn> = {
  id: 'generate_video', name: 'Generate video', category: 'media',
  description: 'PAID. Only for photo-real AI footage when the user explicitly asks for it and accepts paying; for any normal "make a video" request use the free make_video tool instead. Creates a short video clip (about 8 seconds, with sound) from a text description using Google Veo through the user\'s Gemini key. Needs a Gemini key with billing; it is charged per second of video, so the user is asked to approve each call. Takes 1-6 minutes.',
  input: VidIn,
  schema: { type: 'object', properties: { prompt: { type: 'string', description: 'Detailed scene description: subject, action, camera, style, sound' }, aspect_ratio: { type: 'string', enum: ['16:9', '9:16'] } }, required: ['prompt'] },
  auth: 'Gemini API key with billing enabled (Veo has no free tier).', permission: 'confirm', timeoutMs: 9 * 60_000,
  async available({ userId }) {
    const m = await mediaConns(userId);
    return m.gemini ? { ok: true, limited: true, note: 'Works only if billing is enabled on your Gemini key (Veo has no free tier). Asks you before every video.' } : { ok: false, reason: 'Needs a Gemini provider with billing enabled (Settings → AI Providers). Veo has no free tier.' };
  },
  async run(args, ctx) {
    const m = await mediaConns(ctx.userId);
    const g = m.gemini;
    if (!g) return { content: 'No Gemini provider is connected.', isError: true };
    const headers = { 'content-type': 'application/json', 'x-goog-api-key': g.apiKey ?? '' };
    let op: any = null;
    let model = '';
    const errors: string[] = [];
    for (const id of VEO_MODELS) {
      const est = MEDIA_PRICES.veoPerSecond(id) * MEDIA_PRICES.veoSeconds;
      const block = await paidCallBlocked(ctx.userId, est, `Veo video (${id})`);
      if (block) { errors.push(block); continue; }
      const r = await fetch(`${g.baseUrl}/v1beta/models/${id}:predictLongRunning`, { method: 'POST', signal: ctx.signal, headers,
        body: JSON.stringify({ instances: [{ prompt: args.prompt }], parameters: { aspectRatio: args.aspect_ratio ?? '16:9' } }) });
      const j: any = await r.json().catch(() => ({}));
      if (r.ok && j.name) { op = j; model = id; break; }
      errors.push(mediaFail(`Veo (${id})`, 'Gemini', new MediaError(r.status, j?.error?.message ?? '')));
      if (r.status !== 404) break; // only a missing model is worth trying the next one
    }
    if (!op) return { content: errors.join(' | '), isError: true };
    ctx.progress?.(`Video started on ${model}; this usually takes 1-6 minutes`);
    const started = Date.now();
    while (!op.done) {
      if (Date.now() - started > 8 * 60_000) return { content: `Video is still rendering after 8 minutes (operation ${op.name}). Try again later.`, isError: true };
      await new Promise((res) => setTimeout(res, POLL_MS));
      if (ctx.signal.aborted) return { content: 'Stopped.', isError: true };
      const r = await fetch(`${g.baseUrl}/v1beta/${op.name}`, { headers, signal: ctx.signal });
      op = await r.json().catch(() => ({}));
      if (!r.ok) return { content: mediaFail('Video status', 'Gemini', new MediaError(r.status, op?.error?.message ?? '')), isError: true };
      ctx.progress?.(`Rendering… ${Math.round((Date.now() - started) / 1000)} s`);
    }
    if (op.error) return { content: `Video generation failed: ${op.error.message ?? JSON.stringify(op.error).slice(0, 200)}`, isError: true };
    const uri = op.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri;
    if (!uri) return { content: 'Video generation finished without a video (the prompt may have been blocked by safety filters).', isError: true };
    if (!String(uri).startsWith(g.baseUrl) && !/^https:\/\/generativelanguage\.googleapis\.com\//.test(uri)) return { content: 'Unexpected video address returned; not downloaded.', isError: true };
    const v = await fetch(uri, { headers: { 'x-goog-api-key': g.apiKey ?? '' }, redirect: 'follow', signal: ctx.signal });
    if (!v.ok) return { content: `Video download failed: HTTP ${v.status}`, isError: true };
    // Veo charges for the generated video once the job succeeds.
    await recordPaidSpend(ctx.userId, 'gemini', model, MEDIA_PRICES.veoPerSecond(model) * MEDIA_PRICES.veoSeconds, true);
    const f = await saveFile(ctx.userId, ctx.projectId, `video-${Date.now()}.mp4`, 'video/mp4', Buffer.from(await v.arrayBuffer()), 'generated');
    return { content: `Video created with ${model} (file id ${f.id}). It is shown to the user.`, display: { files: [{ id: f.id, name: f.name, mime: f.mime }] } };
  },
};

// ---------------------------------------------------------------- speech to text (composer mic)

/** Returns null when no provider can transcribe. OpenAI first (dedicated model), else Gemini (works on free keys). */
export async function transcribe(userId: string, audio: Buffer, mime: string): Promise<string | null> {
  const m = await mediaConns(userId);
  if (m.openai) {
    const form = new FormData();
    const ext = mime.includes('wav') ? 'wav' : mime.includes('mp4') ? 'mp4' : mime.includes('ogg') ? 'ogg' : 'webm';
    form.append('file', new Blob([new Uint8Array(audio)], { type: mime }), `audio.${ext}`);
    form.append('model', 'gpt-4o-mini-transcribe');
    const r = await fetch(`${m.openai.baseUrl}/audio/transcriptions`, { method: 'POST', headers: { authorization: `Bearer ${m.openai.apiKey}` }, body: form });
    if (r.ok) { const j: any = await r.json(); return j.text ?? ''; }
    if (!m.gemini) throw new Error(`Transcription failed: HTTP ${r.status}`);
  }
  if (m.gemini) {
    const model = geminiModel(m.gemini.models, [/^gemini-[\d.]+-flash$/, /^gemini-flash-latest$/, /^gemini-[\d.]+-flash-lite$/], 'gemini-2.5-flash');
    try {
      const j = await geminiGenerate(m.gemini, model, {
        contents: [{ parts: [
          { text: 'Transcribe this voice message exactly as spoken, in the language spoken (keep Hinglish as Hinglish in Latin letters). Reply with only the transcript, nothing else. If there is no speech, reply with an empty string.' },
          { inlineData: { mimeType: mime.split(';')[0] || 'audio/wav', data: audio.toString('base64') } },
        ] }],
        generationConfig: { temperature: 0 },
      });
      return (j?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? '').join('').trim();
    } catch (e) { throw new Error(mediaFail('Transcription', 'Gemini', e)); }
  }
  return null;
}

export async function sttAvailable(userId: string): Promise<boolean> {
  const m = await mediaConns(userId);
  return !!(m.openai || m.gemini);
}
