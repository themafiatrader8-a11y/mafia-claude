import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { getFile, readFileData, saveFile } from '../lib/storage.js';
import { geminiSpeakWav, pollinationsImage, pollinationsKey } from './media.js';
import { ffmpegPath, probe, runFfmpeg } from './video-edit.js';
import type { ToolDef } from './types.js';

/**
 * Free "make me a video" pipeline, all on the user's own server:
 * storyboard (written by the AI) → a picture per scene (free Pollinations key, the user's own image, or an animated
 * gradient) → voiceover (Gemini TTS on a free key, optional) → captions (Hindi + English font) → synthesized
 * background music (no copyright) → fades → one MP4. Photo-real text-to-video is NOT this; that is paid (Veo).
 */

function fontsDir(): string | null {
  try {
    const p = createRequire(import.meta.url).resolve('@expo-google-fonts/noto-sans-devanagari/700Bold/NotoSansDevanagari_700Bold.ttf');
    return path.dirname(p);
  } catch { return null; }
}

const SIZES = { '9:16': [720, 1280], '16:9': [1280, 720], '1:1': [720, 720] } as const;
const PALETTES = [['0x1e3a8a', '0x9333ea'], ['0x0f766e', '0x1d4ed8'], ['0x9a3412', '0xbe185d'], ['0x111827', '0x4338ca'], ['0x166534', '0x0e7490'], ['0x7c2d12', '0xa16207']];
const CAPTION_PX = { small: 0.045, medium: 0.06, large: 0.08 } as const;

const SceneIn = z.object({
  caption: z.string().max(300),
  narration: z.string().max(800).optional(),
  image_prompt: z.string().max(600).optional(),
  image_file_id: z.string().uuid().optional(),
  seconds: z.number().min(1.5).max(20).optional(),
});
const MakeIn = z.object({
  title: z.string().max(120).optional(),
  aspect: z.enum(['9:16', '16:9', '1:1']).optional(),
  scenes: z.array(SceneIn).min(1).max(20),
  voice: z.boolean().optional(),
  voice_name: z.string().max(20).optional(),
  music: z.enum(['calm', 'upbeat', 'dramatic', 'none']).optional(),
  music_file_id: z.string().uuid().optional(),
  caption_size: z.enum(['small', 'medium', 'large']).optional(),
  caption_position: z.enum(['bottom', 'middle', 'top']).optional(),
  transition: z.enum(['fade', 'none']).optional(),
});
type MakeArgs = z.infer<typeof MakeIn>;

/** Text for one ASS subtitle line (no override tags from user text). */
export function assText(s: string): string {
  return s.replace(/[{}]/g, '').replace(/\\/g, '/').replace(/\r?\n/g, '\\N').trim();
}

export function assFile(W: number, H: number, text: string, dur: number, size: number, align: number, marginV: number): string {
  const t = (x: number) => { const h = Math.floor(x / 3600), m = Math.floor((x % 3600) / 60), s = (x % 60).toFixed(2).padStart(5, '0'); return `${h}:${String(m).padStart(2, '0')}:${s}`; };
  return `[Script Info]\nScriptType: v4.00+\nPlayResX: ${W}\nPlayResY: ${H}\nWrapStyle: 0\n\n[V4+ Styles]\n` +
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n' +
    `Style: Cap,Noto Sans Devanagari,${size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H90000000,-1,0,0,0,100,100,0,0,1,${Math.max(2, Math.round(size / 14))},2,${align},${Math.round(W * 0.07)},${Math.round(W * 0.07)},${marginV},1\n\n` +
    `[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,${t(0)},${t(dur)},Cap,,0,0,0,,${assText(text)}\n`;
}

/** Royalty-free background music synthesized by FFmpeg (simple chord pads). */
export function musicFilter(kind: 'calm' | 'upbeat' | 'dramatic', dur: number): string {
  const chords: Record<string, number[]> = { calm: [220, 277.18, 329.63, 440], upbeat: [261.63, 329.63, 392, 523.25], dramatic: [110, 130.81, 164.81, 220] };
  const n = chords[kind].length;
  const tones = chords[kind].map((f, i) => `sine=f=${f}:d=${dur.toFixed(2)}[t${i}]`).join(';');
  const mix = `${chords[kind].map((_, i) => `[t${i}]`).join('')}amix=inputs=${n}:normalize=1,lowpass=f=${kind === 'dramatic' ? 600 : 1500}`;
  const shape = kind === 'upbeat' ? `,volume='0.55+0.45*lt(mod(t,0.5),0.14)':eval=frame` : kind === 'dramatic' ? ',tremolo=f=0.5:d=0.6' : ',tremolo=f=2:d=0.25,aecho=0.8:0.7:120:0.3';
  return `${tones};${mix}${shape},aformat=sample_rates=44100:channel_layouts=stereo`;
}

async function fileBuf(userId: string, id: string): Promise<{ data: Buffer; name: string; mime: string }> {
  const f = await getFile(userId, id);
  if (!f) throw new Error(`File ${id} not found`);
  return { data: await readFileData(f.storage_key), name: f.name, mime: f.mime };
}

const ENC = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-r', '30'];
const AENC = ['-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2'];

export const makeVideo: ToolDef<typeof MakeIn> = {
  id: 'make_video', name: 'Make video (free)', category: 'media',
  description: 'FREE video maker. Use this for any request to make a video ("video banao", reel, short, explainer, ad, story). You write the storyboard: a title and 3-10 scenes, each with an on-screen caption, optional narration (spoken voiceover, same language as the user), an image_prompt (English, detailed, no text in image) or an image_file_id from the user\'s files, and seconds. Renders a real MP4 on the server: pictures with slow zoom (free Pollinations images if the user has a free key, else animated colour backgrounds), captions (Hindi and English), voiceover (free Gemini key), synthesized background music, fade transitions, 9:16 / 16:9 / 1:1. The result includes the full spec with image ids: to change the video (bigger captions, no music, other aspect, edit a scene) call make_video again with that spec changed; images are reused. This is NOT photo-real AI video (that is paid Veo via generate_video).',
  input: MakeIn,
  schema: { type: 'object', properties: {
    title: { type: 'string', description: 'Shown as an opening title card' },
    aspect: { type: 'string', enum: ['9:16', '16:9', '1:1'], description: 'Default 9:16 (reels/shorts)' },
    scenes: { type: 'array', items: { type: 'object', properties: {
      caption: { type: 'string', description: 'Short on-screen text' }, narration: { type: 'string', description: 'Spoken voiceover for this scene' },
      image_prompt: { type: 'string' }, image_file_id: { type: 'string' }, seconds: { type: 'number' } }, required: ['caption'] } },
    voice: { type: 'boolean', description: 'Speak narration (default true when narration is given)' }, voice_name: { type: 'string' },
    music: { type: 'string', enum: ['calm', 'upbeat', 'dramatic', 'none'] }, music_file_id: { type: 'string', description: 'User\'s own music file instead of synthesized music' },
    caption_size: { type: 'string', enum: ['small', 'medium', 'large'] }, caption_position: { type: 'string', enum: ['bottom', 'middle', 'top'] },
    transition: { type: 'string', enum: ['fade', 'none'] },
  }, required: ['scenes'] },
  auth: 'None. Free. Optional free keys: Pollinations (AI pictures), Gemini (voiceover).', permission: 'auto', timeoutMs: 12 * 60_000,
  async available() {
    const p = ffmpegPath();
    if (!p || !(await fs.access(p).then(() => true, () => false))) return { ok: false, reason: 'FFmpeg is not installed on the server.' };
    if (!fontsDir()) return { ok: false, reason: 'Caption font package is missing on the server.' };
    return { ok: true, note: 'Free. AI pictures: free Pollinations without a key for the first 4 scenes (one per ~45 s), every scene with a free key. Voiceover needs a free Gemini key.' };
  },
  async run(args, ctx) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-make-'));
    const notes: string[] = [];
    try {
      const aspect = args.aspect ?? '9:16';
      const [W, H] = SIZES[aspect];
      const fonts = fontsDir()!;
      const capPx = Math.round(Math.min(W, H) * CAPTION_PX[args.caption_size ?? 'medium'] * (aspect === '9:16' ? 1.2 : 1));
      const pos = args.caption_position ?? 'bottom';
      const align = pos === 'top' ? 8 : pos === 'middle' ? 5 : 2;
      const marginV = pos === 'middle' ? 0 : Math.round(H * (aspect === '9:16' ? 0.14 : 0.08));
      const fade = (args.transition ?? 'fade') === 'fade';
      const wantVoice = args.voice !== false;
      const spec: MakeArgs = JSON.parse(JSON.stringify({ ...args, aspect }));
      type S = { caption: string; narration?: string; image?: Buffer | null; seconds?: number; title?: boolean };
      const scenes: S[] = [];
      if (args.title) scenes.push({ caption: args.title, seconds: 2.5, title: true });

      let imgFails = 0;
      // Without a key, free keyless Pollinations gives one picture per ~45 s: use it for the first few scenes only.
      const hasKey = !!(await pollinationsKey(ctx.userId));
      const KEYLESS_MAX = Number(process.env.VIDEO_KEYLESS_IMAGES ?? 4);
      let keylessUsed = 0;
      for (const [i, sc] of args.scenes.entries()) {
        ctx.progress?.(`Scene ${i + 1}/${args.scenes.length}: picture`);
        let image: Buffer | null = null;
        if (sc.image_file_id) image = (await fileBuf(ctx.userId, sc.image_file_id)).data;
        else if (sc.image_prompt) {
          try {
            const keyless = !hasKey && keylessUsed < KEYLESS_MAX;
            if (keyless) { keylessUsed++; ctx.progress?.(`Scene ${i + 1}/${args.scenes.length}: free picture (no key, ~45 s each)`); }
            image = await pollinationsImage(ctx.userId, sc.image_prompt, W, H, ctx.signal, keyless);
            if (image) {
              const f = await saveFile(ctx.userId, ctx.projectId, `scene-${i + 1}-${Date.now()}.jpg`, 'image/jpeg', image, 'generated');
              spec.scenes[i].image_file_id = f.id;
            }
          } catch (e: any) { imgFails++; notes.push(`Scene ${i + 1} picture: ${e.message}`); }
        }
        scenes.push({ caption: sc.caption, narration: sc.narration, image, seconds: sc.seconds });
      }
      if (!hasKey && args.scenes.filter((s) => s.image_prompt && !s.image_file_id).length > keylessUsed) notes.push(`Without a Pollinations key only ${KEYLESS_MAX} free AI pictures fit in one video (one per ~45 s); the other scenes use colour backgrounds. A free key (Settings → Free tools) gives a picture for every scene.`);

      const clips: string[] = [];
      let voiceUsed = false;
      for (const [i, sc] of scenes.entries()) {
        ctx.progress?.(`Rendering scene ${i + 1}/${scenes.length}`);
        let voicePath: string | null = null;
        let voiceDur = 0;
        if (wantVoice && sc.narration?.trim()) {
          try {
            const wav = await geminiSpeakWav(ctx.userId, sc.narration, args.voice_name, ctx.signal);
            if (wav) { voicePath = path.join(dir, `v${i}.wav`); await fs.writeFile(voicePath, wav); voiceDur = (await probe(voicePath, ctx.signal)).duration; voiceUsed = true; }
          } catch (e: any) { notes.push(`Voiceover scene ${i}: ${e.message}`); }
        }
        const dur = Math.min(30, Math.max(sc.seconds ?? 3.5, voiceDur + 0.6));
        const ass = path.join(dir, `c${i}.ass`);
        await fs.writeFile(ass, sc.title
          ? assFile(W, H, sc.caption, dur, Math.round(capPx * 1.6), 5, 0)
          : assFile(W, H, sc.caption, dur, capPx, align, marginV));
        const frames = Math.round(dur * 30);
        const out = path.join(dir, `s${i}.mp4`);
        const render = async (image: Buffer | null) => {
        const inputs: string[] = [];
        let v: string;
        if (image) {
          const ip = path.join(dir, `i${i}.img`);
          await fs.writeFile(ip, image);
          inputs.push('-i', ip);
          const zw = Math.round(W * 1.25), zh = Math.round(H * 1.25);
          const zoom = i % 2 ? `if(eq(on,0),1.12,max(zoom-0.0009,1))` : `min(zoom+0.0009,1.12)`;
          v = `[0:v]scale=${zw}:${zh}:force_original_aspect_ratio=increase,crop=${zw}:${zh},zoompan=z='${zoom}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${W}x${H}:fps=30,setsar=1`;
        } else {
          const [c0, c1] = PALETTES[i % PALETTES.length];
          inputs.push('-f', 'lavfi', '-i', `gradients=s=${W}x${H}:c0=${c0}:c1=${c1}:d=${dur.toFixed(2)}:speed=0.015:r=30`);
          v = '[0:v]setsar=1';
        }
        v += `,subtitles=${ass}:fontsdir=${fonts}`;
        if (fade) v += `,fade=t=in:st=0:d=0.35,fade=t=out:st=${(dur - 0.35).toFixed(2)}:d=0.35`;
        v += '[v]';
        if (voicePath) inputs.push('-i', voicePath); else inputs.push('-f', 'lavfi', '-i', `anullsrc=r=44100:cl=stereo`);
        const a = `[1:a]aformat=sample_rates=44100:channel_layouts=stereo,apad,atrim=0:${dur.toFixed(2)}[a]`;
        await runFfmpeg(['-y', ...inputs, '-filter_complex', `${v};${a}`, '-map', '[v]', '-map', '[a]', '-t', dur.toFixed(2), ...ENC, ...AENC, out], ctx.signal);
        };
        try { await render(sc.image ?? null); } catch (e) {
          if (!sc.image) throw e;
          notes.push(`Scene ${i} picture could not be read, used a colour background`);
          await render(null);
        }
        clips.push(out);
      }

      ctx.progress?.('Joining scenes and adding music');
      const list = path.join(dir, 'list.txt');
      await fs.writeFile(list, clips.map((c) => `file '${c}'`).join('\n'));
      const body = path.join(dir, 'body.mp4');
      await runFfmpeg(['-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', body], ctx.signal);
      const total = (await probe(body, ctx.signal)).duration;
      const final = path.join(dir, 'final.mp4');
      const music = args.music ?? 'calm';
      const musicVol = voiceUsed ? 0.12 : 0.3;
      if (args.music_file_id || music !== 'none') {
        const mIn = args.music_file_id
          ? (async () => { const m = await fileBuf(ctx.userId, args.music_file_id!); const p = path.join(dir, 'music.in'); await fs.writeFile(p, m.data); return ['-stream_loop', '-1', '-i', p]; })()
          : Promise.resolve([] as string[]);
        const mArgs = await mIn;
        const src = args.music_file_id ? '[1:a]aformat=sample_rates=44100:channel_layouts=stereo' : `${musicFilter(music as 'calm', total)}`;
        const fo = Math.max(0, total - 1.5).toFixed(2);
        const graph = `${src},atrim=0:${total.toFixed(2)},volume=${musicVol},afade=t=in:d=1,afade=t=out:st=${fo}:d=1.5[m];[0:a][m]amix=inputs=2:duration=first:normalize=0[a]`;
        await runFfmpeg(['-y', '-i', body, ...mArgs, '-filter_complex', graph, '-map', '0:v', '-map', '[a]', '-c:v', 'copy', ...AENC, '-movflags', '+faststart', '-t', total.toFixed(2), final], ctx.signal);
      } else {
        await runFfmpeg(['-y', '-i', body, '-c', 'copy', '-movflags', '+faststart', final], ctx.signal);
      }
      const data = await fs.readFile(final);
      const name = `${(args.title ?? 'video').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 50) || 'video'}-${aspect.replace(':', 'x')}.mp4`;
      const saved = await saveFile(ctx.userId, ctx.projectId, name, 'video/mp4', data, 'generated');
      if (wantVoice && args.scenes.some((s) => s.narration) && !voiceUsed && !notes.some((n) => n.startsWith('Voiceover'))) notes.push('No voiceover: add a free Gemini key (Settings → AI Providers) for a spoken voice.');
      return {
        content: `Video ready: ${saved.name} (file id ${saved.id}, ${total.toFixed(1)} s, ${W}x${H}, ${(data.length / 1048576).toFixed(1)} MB). It is shown to the user with a download button.` +
          `${notes.length ? `\nNotes: ${notes.join(' | ')}` : ''}\nSpec used (to change the video, call make_video again with this spec edited):\n${JSON.stringify(spec)}`,
        display: { files: [{ id: saved.id, name: saved.name, mime: 'video/mp4' }], note: notes.join(' ') || undefined },
      };
    } catch (e: any) {
      return { content: `Video making failed: ${e.message}${notes.length ? ` (${notes.join(' | ')})` : ''}`, isError: true };
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  },
};
