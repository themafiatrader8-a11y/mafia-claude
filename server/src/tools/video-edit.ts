import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { getFile, readFileData, saveFile } from '../lib/storage.js';
import type { ToolDef } from './types.js';

/**
 * Free video editing on the server with FFmpeg (open source, no key, no account).
 * The binary comes from the `ffmpeg-static` package; FFMPEG_PATH overrides it.
 * Only the user's own files are used; arguments are passed as an array (no shell).
 */
export function ffmpegPath(): string | null {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  try { return (createRequire(import.meta.url)('ffmpeg-static') as string | null) ?? null; } catch { return null; }
}

async function ffmpegReady(): Promise<boolean> {
  const p = ffmpegPath();
  if (!p) return false;
  try { await fs.access(p); return true; } catch { return false; }
}

export function runFfmpeg(args: string[], signal: AbortSignal, timeoutMs = 5 * 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(ffmpegPath()!, ['-hide_banner', '-nostdin', ...args], { signal, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, _out, stderr) => {
      if (err && !(args.length === 2 && args[0] === '-i')) return reject(new Error(String(stderr).trim().split('\n').slice(-3).join(' ').slice(0, 400) || err.message));
      resolve(String(stderr));
    });
  });
}

/** `ffmpeg -i file` exits non-zero (no output given) but prints the stream info we need. */
export async function probe(file: string, signal: AbortSignal): Promise<{ audio: boolean; video: boolean; duration: number }> {
  const info = await runFfmpeg(['-i', file], signal, 30_000);
  const d = info.match(/Duration: (\d+):(\d+):([\d.]+)/);
  return { audio: /Stream #.*Audio:/.test(info), video: /Stream #.*Video:/.test(info), duration: d ? +d[1] * 3600 + +d[2] * 60 + +d[3] : 0 };
}

const SIZES = { '16:9': [1280, 720], '9:16': [720, 1280], '1:1': [1080, 1080] } as const;
const fit = (w: number, h: number) => `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=30`;
const fill = (w: number, h: number) => `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1`;
const MP4 = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'];
const AAC = ['-c:a', 'aac', '-b:a', '128k'];

/** atempo accepts 0.5..2 per stage, so chain stages for other speeds. */
export function atempoChain(speed: number): string {
  const parts: string[] = [];
  let s = speed;
  while (s > 2) { parts.push('atempo=2'); s /= 2; }
  while (s < 0.5) { parts.push('atempo=0.5'); s /= 0.5; }
  parts.push(`atempo=${+s.toFixed(4)}`);
  return parts.join(',');
}

const OPS = ['trim', 'join', 'speed', 'resize', 'mute', 'add_audio', 'extract_audio', 'to_gif', 'slideshow'] as const;
const EditIn = z.object({
  operation: z.enum(OPS),
  file_ids: z.array(z.string().uuid()).min(1).max(20),
  start: z.number().min(0).max(36000).optional(),
  end: z.number().min(0).max(36000).optional(),
  speed: z.number().min(0.25).max(4).optional(),
  aspect: z.enum(['16:9', '9:16', '1:1']).optional(),
  audio_file_id: z.string().uuid().optional(),
  seconds_per_image: z.number().min(0.5).max(30).optional(),
});

const MAX_IN = 300 * 1024 * 1024;

export const editVideo: ToolDef<typeof EditIn> = {
  id: 'edit_video', name: 'Edit video (free)', category: 'media',
  description: 'Free video editing with FFmpeg on the user\'s own files (find ids with list_files). Operations: trim (start/end seconds), join (2+ videos in order), speed (0.25-4x), resize (aspect 16:9, 9:16 or 1:1, crops to fill), mute, add_audio (audio_file_id replaces the sound), extract_audio (MP3), to_gif, slideshow (images → video; seconds_per_image, optional audio_file_id, aspect). Saves a new file; originals are kept.',
  input: EditIn,
  schema: { type: 'object', properties: {
    operation: { type: 'string', enum: [...OPS] },
    file_ids: { type: 'array', items: { type: 'string' }, description: 'Input file ids in order' },
    start: { type: 'number', description: 'trim: start second' }, end: { type: 'number', description: 'trim: end second' },
    speed: { type: 'number', description: 'speed: 0.25-4' }, aspect: { type: 'string', enum: ['16:9', '9:16', '1:1'] },
    audio_file_id: { type: 'string' }, seconds_per_image: { type: 'number' },
  }, required: ['operation', 'file_ids'] },
  auth: 'None. Free, runs on the MAFIA CLAUDE server with open-source FFmpeg.', permission: 'auto', timeoutMs: 6 * 60_000,
  async available() {
    return (await ffmpegReady()) ? { ok: true, note: 'Free, no key.' } : { ok: false, reason: 'FFmpeg is not installed on the server (reinstall packages, or set FFMPEG_PATH).' };
  },
  async run(args, ctx) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-video-'));
    try {
      const load = async (id: string, i: number) => {
        const f = await getFile(ctx.userId, id);
        if (!f) throw new Error(`File ${id} not found`);
        const p = path.join(dir, `in${i}${path.extname(f.name).replace(/[^.\w]/g, '').slice(0, 6)}`);
        await fs.writeFile(p, await readFileData(f.storage_key));
        return { p, f };
      };
      const ins = [];
      let total = 0;
      for (const [i, id] of args.file_ids.entries()) {
        const x = await load(id, i);
        total += Number(x.f.size);
        if (total > MAX_IN) return { content: 'Input files are too big (over 300 MB together).', isError: true };
        ins.push(x);
      }
      const audio = args.audio_file_id ? await load(args.audio_file_id, 99) : null;
      const first = ins[0];
      const base = first.f.name.replace(/\.[^.]+$/, '').slice(0, 60) || 'video';
      let out = path.join(dir, 'out.mp4');
      let mime = 'video/mp4';
      let a: string[];
      const [W, H] = SIZES[args.aspect ?? '16:9'];

      switch (args.operation) {
        case 'trim': {
          if (args.start === undefined && args.end === undefined) return { content: 'trim needs start and/or end (seconds).', isError: true };
          if (args.end !== undefined && args.end <= (args.start ?? 0)) return { content: 'end must be after start.', isError: true };
          a = ['-ss', String(args.start ?? 0), ...(args.end !== undefined ? ['-to', String(args.end)] : []), '-i', first.p, ...MP4, ...AAC, out];
          break;
        }
        case 'join': {
          if (ins.length < 2) return { content: 'join needs at least 2 videos.', isError: true };
          const probes = await Promise.all(ins.map((x) => probe(x.p, ctx.signal)));
          const withAudio = probes.every((p) => p.audio);
          const filters = ins.map((_, i) => `[${i}:v]${fit(W, H)}[v${i}]${withAudio ? `;[${i}:a]aresample=44100[a${i}]` : ''}`);
          const chain = ins.map((_, i) => `[v${i}]${withAudio ? `[a${i}]` : ''}`).join('');
          a = [...ins.flatMap((x) => ['-i', x.p]), '-filter_complex', `${filters.join(';')};${chain}concat=n=${ins.length}:v=1:a=${withAudio ? 1 : 0}[v]${withAudio ? '[a]' : ''}`,
            '-map', '[v]', ...(withAudio ? ['-map', '[a]', ...AAC] : []), ...MP4, out];
          break;
        }
        case 'speed': {
          const sp = args.speed ?? 2;
          const pr = await probe(first.p, ctx.signal);
          a = ['-i', first.p, '-filter:v', `setpts=PTS/${sp}`, ...(pr.audio ? ['-filter:a', atempoChain(sp), ...AAC] : ['-an']), ...MP4, out];
          break;
        }
        case 'resize':
          a = ['-i', first.p, '-vf', fill(W, H), ...MP4, ...AAC, out];
          break;
        case 'mute':
          a = ['-i', first.p, '-an', '-c:v', 'copy', '-movflags', '+faststart', out];
          break;
        case 'add_audio':
          if (!audio) return { content: 'add_audio needs audio_file_id.', isError: true };
          a = ['-i', first.p, '-i', audio.p, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', ...AAC, '-shortest', '-movflags', '+faststart', out];
          break;
        case 'extract_audio':
          out = path.join(dir, 'out.mp3'); mime = 'audio/mpeg';
          a = ['-i', first.p, '-vn', '-c:a', 'libmp3lame', '-q:a', '3', out];
          break;
        case 'to_gif':
          out = path.join(dir, 'out.gif'); mime = 'image/gif';
          a = ['-ss', String(args.start ?? 0), '-t', String(Math.min((args.end ?? (args.start ?? 0) + 6) - (args.start ?? 0), 15)), '-i', first.p,
            '-vf', 'fps=12,scale=480:-2:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse', '-loop', '0', out];
          break;
        case 'slideshow': {
          const sec = args.seconds_per_image ?? 3;
          const list = ins.map((x) => `file '${x.p.replace(/'/g, "'\\''")}'\nduration ${sec}`).join('\n') + `\nfile '${ins[ins.length - 1].p.replace(/'/g, "'\\''")}'\n`;
          const lp = path.join(dir, 'list.txt');
          await fs.writeFile(lp, list);
          a = ['-f', 'concat', '-safe', '0', '-i', lp, ...(audio ? ['-i', audio.p, '-map', '0:v', '-map', '1:a', ...AAC, '-shortest'] : []), '-vf', fit(W, H), ...MP4, out];
          break;
        }
      }
      ctx.progress?.(`Editing video (${args.operation}) with FFmpeg`);
      await runFfmpeg(['-y', ...a!], ctx.signal);
      const data = await fs.readFile(out);
      if (!data.length) return { content: 'FFmpeg produced an empty file.', isError: true };
      const ext = path.extname(out);
      const saved = await saveFile(ctx.userId, ctx.projectId, `${base}-${args.operation}${ext}`, mime, data, 'generated');
      return { content: `Done: ${args.operation} → ${saved.name} (file id ${saved.id}, ${(data.length / 1048576).toFixed(1)} MB). It is shown to the user.`, display: { files: [{ id: saved.id, name: saved.name, mime }] } };
    } catch (e: any) {
      return { content: `Video edit failed: ${e.message}`, isError: true };
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  },
};
