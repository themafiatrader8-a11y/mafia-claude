import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { q } from '../db/pool.js';
import { HttpError, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { getSettings, saveSettings } from '../lib/settings.js';
import { maskSecret } from '../lib/crypto.js';
import { resolveTools, toolStatuses } from '../tools/registry.js';
import { geminiRefusals, toGeminiDeclarations } from '../providers/gemini-schema.js';
import { sttAvailable, transcribe } from '../tools/media.js';
import { searchAvailable } from '../tools/web.js';
import { freeToolsMap } from '../tools/free-map.js';
import { AGENTS } from '../brain/agents.js';

export const settingsRouter = Router();

settingsRouter.get('/', async (req, res) => {
  const { data, secrets } = await getSettings(req.user!.id);
  res.json({
    settings: data,
    secrets: Object.fromEntries(Object.entries(secrets).map(([k, v]) => [k, maskSecret(v)])),
    search: await searchAvailable(req.user!.id),
    stt: await sttAvailable(req.user!.id),
  });
});

const Put = z.object({
  search: z.object({ provider: z.enum(['free', 'duckduckgo', 'wikipedia', 'tavily', 'brave', 'searxng', 'off']).nullable(), baseUrl: z.string().url().max(300).optional().or(z.literal('')) }).optional(),
  searchKey: z.string().trim().max(300).optional(),
  /** Free-account keys for free services (empty string removes it). */
  pollinationsKey: z.string().trim().max(300).optional(),
  permissions: z.record(z.string().max(80), z.enum(['auto', 'confirm', 'off'])).optional(),
  routing: z.object({ fallback: z.boolean().optional(), preferLocal: z.boolean().optional(), preferFree: z.boolean().optional() }).optional(),
  memoryEnabled: z.boolean().optional(),
  budget: z.object({ enabled: z.boolean().optional(), monthlyInr: z.number().min(0).max(1_000_000).optional(), usdInr: z.number().min(1).max(1000).optional() }).optional(),
});

settingsRouter.put('/', async (req, res) => {
  const b = parse(Put, req.body);
  const { data, secrets } = await getSettings(req.user!.id);
  const next = { ...data };
  if (b.search) next.search = { provider: b.search.provider, baseUrl: b.search.baseUrl || undefined };
  if (b.permissions) next.permissions = { ...(data.permissions ?? {}), ...b.permissions };
  if (b.routing) next.routing = { ...(data.routing ?? {}), ...b.routing };
  if (b.memoryEnabled !== undefined) next.memoryEnabled = b.memoryEnabled;
  if (b.budget) next.budget = { ...(data.budget ?? {}), ...b.budget };
  let newSecrets: Record<string, string> | undefined;
  if (b.searchKey) {
    const prov = next.search?.provider;
    if (prov !== 'tavily' && prov !== 'brave') throw new HttpError(400, 'Choose Tavily or Brave before adding a key');
    newSecrets = { ...secrets, [`${prov}_key`]: b.searchKey };
  }
  if (b.pollinationsKey !== undefined) {
    newSecrets = { ...(newSecrets ?? secrets) };
    if (b.pollinationsKey) newSecrets.pollinations_key = b.pollinationsKey; else delete newSecrets.pollinations_key;
  }
  await saveSettings(req.user!.id, next, newSecrets);
  await audit(req.user!.id, 'settings.update', { fields: Object.keys(b).filter((k) => k !== 'searchKey' && k !== 'pollinationsKey') }, req.ip);
  res.json({ ok: true });
});

settingsRouter.get('/tools', async (req, res) => {
  // Tools whose input format Gemini cannot take as-is: adjusted, left out, or refused by Gemini itself.
  const { tools } = await resolveTools(req.user!.id);
  const { warnings } = toGeminiDeclarations(tools.map((t) => ({ name: t.id, description: t.description, schema: t.schema })));
  const label = new Map(tools.map((t) => [t.id, t.name]));
  const refused = geminiRefusals();
  for (const t of tools) {
    const r = refused.get(t.id);
    if (r && r.sticky && !warnings.some((w) => w.tool === t.id && w.dropped)) warnings.push({ tool: t.id, dropped: true, message: `Gemini refused it (${r.message.slice(0, 160)}); left out of Gemini replies, other AIs still use it` });
  }
  const geminiWarnings = warnings.map((w) => ({ ...w, label: label.get(w.tool) ?? w.tool }));
  res.json({ tools: await toolStatuses(req.user!.id), geminiWarnings, agents: Object.entries(AGENTS).map(([id, a]) => ({ id, brief: a.brief, tools: a.tools })) });
});

settingsRouter.get('/free-tools', async (req, res) => {
  res.json({ rows: await freeToolsMap(req.user!.id) });
});

settingsRouter.get('/audit', async (req, res) => {
  res.json({ events: await q('SELECT action, detail, ip, created_at FROM audit_log WHERE user_id=$1 ORDER BY created_at DESC LIMIT 200', [req.user!.id]) });
});

const audioUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1 } });
settingsRouter.post('/transcribe', audioUpload.single('audio'), async (req, res) => {
  if (!req.file) throw new HttpError(400, 'No audio');
  const text = await transcribe(req.user!.id, req.file.buffer, req.file.mimetype || 'audio/webm');
  if (text === null) throw new HttpError(409, 'Speech-to-text needs a working OpenAI provider', 'stt_unavailable');
  res.json({ text });
});
