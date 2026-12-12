import { getSettings } from '../lib/settings.js';
import { listProviders } from '../providers/store.js';
import { searchAvailable } from './web.js';
import { pollinationsKey } from './media.js';
import { editVideo } from './video-edit.js';
import { makeVideo } from './video-maker.js';

/**
 * Honest map: paid tools people know from Claude (and its paid connectors) → the free route in MAFIA CLAUDE.
 * status: free = no key, no account · free_key = free account/key, no payment · not_possible = no genuinely free route.
 * `ready` is checked live for this user (never assumed).
 */
export type FreeStatus = 'free' | 'free_key' | 'not_possible';
export interface FreeRow { id: string; capability: string; paidInClaude: string; freeRoute: string; status: FreeStatus; ready: boolean; howTo?: string; why?: string }

export async function freeToolsMap(userId: string): Promise<FreeRow[]> {
  const { data } = await getSettings(userId);
  const providers = (await listProviders(userId)).filter((p) => p.enabled && p.status === 'working');
  const gemini = providers.some((p) => p.kind === 'gemini');
  const search = await searchAvailable(userId);
  const freeSearch = search.ok && !['tavily', 'brave'].includes(String(data.search?.provider));
  const ffmpeg = (await editVideo.available({ userId })).ok;
  const pk = !!(await pollinationsKey(userId));
  const maker = (await makeVideo.available({ userId })).ok;

  return [
    { id: 'chat', capability: 'AI chat', paidInClaude: 'Claude Pro / API', freeRoute: 'Gemini free API key (Flash models), or any OpenAI-compatible free model', status: 'free_key', ready: providers.length > 0,
      howTo: 'Get a free key at aistudio.google.com, paste it in Settings → AI Providers. No card needed.' },
    { id: 'web_search', capability: 'Web search', paidInClaude: 'Web search tool', freeRoute: 'DuckDuckGo, then Google Search via your free Gemini key, then Wikipedia (built in, on by default)', status: 'free', ready: freeSearch,
      howTo: freeSearch ? undefined : 'Settings → Web search → choose "Free (DuckDuckGo + Wikipedia)".', why: 'DuckDuckGo often blocks cloud servers like Render; then Google Search through your free Gemini key (500 a day) is used, then Wikipedia.' },
    { id: 'browse', capability: 'Open / read web pages', paidInClaude: 'Web fetch', freeRoute: 'Built-in browse_page', status: 'free', ready: true },
    { id: 'image', capability: 'AI image generation', paidInClaude: 'Image connectors (Picsart, ElevenLabs…)', freeRoute: pk ? 'Pollinations with your free key' : 'Pollinations without a key (built in): one image every ~45 s, up to 768×768, small logo', status: 'free', ready: true,
      howTo: pk ? undefined : 'Optional: a free key from enter.pollinations.ai (Settings → Free tools) removes the wait and the logo.' },
    { id: 'tts', capability: 'Text to speech', paidInClaude: 'ElevenLabs / Speko', freeRoute: 'Read-aloud button on every reply (your phone/browser voice, offline). Gemini TTS on a free Gemini key for audio files.', status: 'free', ready: true },
    { id: 'stt', capability: 'Voice typing / transcription', paidInClaude: 'ElevenLabs / VideoDB / Picsart transcribe', freeRoute: 'Mic button (browser speech recognition). Audio files: Gemini free key.', status: 'free', ready: true,
      why: gemini ? undefined : 'File transcription needs a free Gemini key.' },
    { id: 'make_video', capability: 'Make a video from chat ("video banao")', paidInClaude: 'Cardboard / ElevenLabs / Picsart', freeRoute: 'make_video: AI storyboard, scenes, title card, captions (Hindi + English), voiceover, background music, fades, 9:16 / 16:9 / 1:1 MP4. Edit by chatting.', status: 'free', ready: maker,
      why: [pk ? '' : 'Without a Pollinations key only the first 4 scenes get free AI pictures (one per ~45 s); the rest use colour backgrounds.', gemini ? '' : 'Voiceover needs a free Gemini key.'].filter(Boolean).join(' ') || undefined },
    { id: 'video_edit', capability: 'Video editing (trim, join, speed, 9:16, add music, GIF, slideshow)', paidInClaude: 'Cardboard / VideoDB / Picsart', freeRoute: 'FFmpeg on your MAFIA CLAUDE server (edit_video tool)', status: 'free', ready: ffmpeg },
    { id: 'code', capability: 'Run code / calculations', paidInClaude: 'Code execution', freeRoute: 'Built-in sandboxed JavaScript', status: 'free', ready: true },
    { id: 'files', capability: 'Read PDFs, DOCX, files', paidInClaude: 'File analysis', freeRoute: 'Built in', status: 'free', ready: true },
    { id: 'mcp', capability: 'Extra tools (MCP connectors)', paidInClaude: 'Claude connectors', freeRoute: 'Add any MCP server URL in Settings → Connectors; many need no key', status: 'free', ready: true },
    { id: 'ai_video', capability: 'Photo-real AI video generation', paidInClaude: 'ElevenLabs / Veo', freeRoute: 'None', status: 'not_possible', ready: false,
      why: 'Every real text-to-video model (Veo, Sora, Kling…) is paid; none has a free API. Free alternative: slideshow video from AI images with edit_video.' },
    { id: 'voice_clone', capability: 'Voice cloning / premium voices', paidInClaude: 'ElevenLabs', freeRoute: 'None', status: 'not_possible', ready: false, why: 'No free voice-cloning API exists.' },
    { id: 'phone', capability: 'Real phone calls / SMS', paidInClaude: 'Speko', freeRoute: 'None', status: 'not_possible', ready: false, why: 'Phone networks charge per minute and per message.' },
    { id: 'social', capability: 'Social media analytics', paidInClaude: 'Windsor.ai', freeRoute: 'None built in', status: 'not_possible', ready: false, why: 'Needs your own accounts and paid data services.' },
  ];
}
