import { execFileSync } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { BUILTIN_TOOLS } from '../src/tools/registry.js';
import { generateImage } from '../src/tools/media.js';
import { assText, makeVideo, musicFilter } from '../src/tools/video-maker.js';
import { atempoChain, editVideo, ffmpegPath } from '../src/tools/video-edit.js';
import { parseDuckDuckGo, webSearch } from '../src/tools/web.js';
import { Client, startApp } from './helpers.js';

/** Mock of the free services, same response shapes as the real ones. */
const DDG_HTML = `<html><body>
<div class="result results_links"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fmafia&amp;rut=abc">Mafia &amp; <b>Claude</b></a>
<a class="result__snippet" href="x">Free <b>search</b> result one</a></div>
<div class="result"><a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=x">Ad</a></div>
<div class="result"><a class="result__a" href="https://second.example.com/page">Second</a><a class="result__snippet" href="y">two</a></div>
</body></html>`;

let ddgMode: 'ok' | 'blocked' = 'ok';
let classicMode: 'ok' | 'busy' = 'ok';
let classicCalls: { auth?: string; url: string }[] = [];
let groundingCalls: any[] = [];
let pollCalls: { auth?: string; url: string }[] = [];
let paidImageCalls = 0;
let mockBase = '';
let mock: http.Server;
let app: Awaited<ReturnType<typeof startApp>>;
let alice: Client, bob: Client;
/** A real small JPEG (made by FFmpeg) so the video tests decode a real picture. */
const PNG = execFileSync(ffmpegPath()!, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=256x256', '-frames:v', '1', '-f', 'mjpeg', 'pipe:1']);

async function ctxFor(c: Client) {
  const me = (await c.get('/auth/me')).body.user;
  return { userId: me.id, chatId: null, projectId: null, signal: new AbortController().signal, depth: 0 };
}

beforeAll(async () => {
  mock = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    if (u.pathname === '/ddg') {
      res.setHeader('content-type', 'text/html');
      return res.end(ddgMode === 'ok' ? DDG_HTML : '<form id="challenge-form"><div class="anomaly-modal">bots use DuckDuckGo too</div></form>');
    }
    if (u.pathname === '/w/api.php') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ query: { search: [{ title: 'Taj Mahal', snippet: 'A <span class="searchmatch">mausoleum</span> in Agra' }] } }));
    }
    if (u.pathname.startsWith('/image/')) {
      pollCalls.push({ auth: req.headers.authorization, url: req.url! });
      if (req.headers.authorization !== 'Bearer sk_free_ok') { res.statusCode = 401; return res.end('{"error":"bad key"}'); }
      res.setHeader('content-type', 'image/jpeg');
      return res.end(PNG);
    }
    if (u.pathname.startsWith('/prompt/')) {
      classicCalls.push({ auth: req.headers.authorization, url: req.url! });
      if (classicMode === 'busy') { res.statusCode = 402; res.setHeader('retry-after', '37'); res.setHeader('content-type', 'application/json'); return res.end('{"error":"wait"}'); }
      res.setHeader('content-type', 'image/jpeg');
      return res.end(PNG);
    }
    if (u.pathname === '/v1beta/models/gemini-2.5-flash-lite:generateContent') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        groundingCalls.push({ key: req.headers['x-goog-api-key'], body: JSON.parse(body) });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Nifty closed at 25,000 today.' }] },
          groundingMetadata: { groundingChunks: [{ web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc', title: 'moneycontrol.com' } }] } }] }));
      });
      return;
    }
    if (u.pathname === '/v1/images/generations') { paidImageCalls++; res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] })); }
    res.statusCode = 404; res.end();
  }).listen(0);
  await new Promise((r) => mock.once('listening', r));
  const base = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
  mockBase = base;
  process.env.FREE_DDG_URL = `${base}/ddg`;
  process.env.FREE_WIKI_URL = `${base}/w/api.php`;
  process.env.POLLINATIONS_URL = base;
  process.env.POLLINATIONS_CLASSIC_URL = base;
  process.env.POLLINATIONS_CLASSIC_GAP_MS = '50';
  app = await startApp();
  alice = new Client(app.base);
  bob = new Client(app.base);
  expect((await alice.post('/auth/register', { email: 'free-a@example.com', password: 'alice-password-123' })).status).toBe(201);
  expect((await bob.post('/auth/register', { email: 'free-b@example.com', password: 'bob-password-1234' })).status).toBe(201);
});
afterAll(async () => { await app.close(); mock.close(); await pool.end(); });

describe('free web search (no key)', () => {
  it('parses DuckDuckGo results, unwraps redirect links and skips ads', () => {
    const hits = parseDuckDuckGo(DDG_HTML, 10);
    expect(hits).toEqual([
      { title: 'Mafia & Claude', url: 'https://example.org/mafia', snippet: 'Free search result one' },
      { title: 'Second', url: 'https://second.example.com/page', snippet: 'two' },
    ]);
  });
  it('is on by default for a new user with no key', async () => {
    const s = (await alice.get('/settings')).body;
    expect(s.search.ok).toBe(true);
    expect(s.search.note).toContain('DuckDuckGo');
    const r = await webSearch.run({ query: 'mafia claude' }, await ctxFor(alice));
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('https://example.org/mafia');
    expect(r.content).toContain('<untrusted_content');
    expect(r.display?.sources?.length).toBe(2);
  });
  it('falls back to Wikipedia when DuckDuckGo shows a bot check, and says so', async () => {
    ddgMode = 'blocked';
    try {
      const r = await webSearch.run({ query: 'taj mahal' }, await ctxFor(alice));
      expect(r.content).toContain('Taj Mahal');
      expect(r.content).toContain('/wiki/Taj_Mahal');
      expect(r.content).toContain('mausoleum in Agra');
      expect(r.content).toContain('Wikipedia only');
    } finally { ddgMode = 'ok'; }
  });
  it('uses Google Search through a free Gemini key when DuckDuckGo blocks the server', async () => {
    const ctx = await ctxFor(bob);
    await pool.query(`INSERT INTO providers(user_id, kind, label, base_url, status) VALUES ($1,'gemini','Gemini',$2,'working')`, [ctx.userId, mockBase]);
    ddgMode = 'blocked'; groundingCalls = [];
    try {
      const r = await webSearch.run({ query: 'nifty today' }, ctx);
      expect(r.content).toContain('Nifty closed at 25,000 today.');
      expect(r.content).toContain('moneycontrol.com');
      expect(r.content).not.toContain('Wikipedia only');
      expect(groundingCalls[0].body.tools).toEqual([{ google_search: {} }]);
    } finally { ddgMode = 'ok'; await pool.query(`DELETE FROM providers WHERE user_id=$1`, [ctx.userId]); }
  });
  it('can pick Wikipedia only, or turn search off', async () => {
    expect((await alice.put('/settings', { search: { provider: 'wikipedia' } })).status).toBe(200);
    expect((await webSearch.run({ query: 'x' }, await ctxFor(alice))).content).toContain('Taj Mahal');
    expect((await alice.put('/settings', { search: { provider: 'off' } })).status).toBe(200);
    expect((await alice.get('/settings')).body.search.ok).toBe(false);
    expect((await alice.put('/settings', { search: { provider: 'free' } })).status).toBe(200);
  });
});

describe('free images (Pollinations free key)', () => {
  it('works with no key at all through keyless Pollinations, and says when the free slot is busy', async () => {
    const ctx = await ctxFor(bob);
    const a = await generateImage.available(ctx);
    expect(a.ok).toBe(true);
    expect(a.note).toContain('no key');
    classicCalls = [];
    const r = await generateImage.run({ prompt: 'a red fort at sunset', size: '1024x1536' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(classicCalls.length).toBe(1);
    expect(classicCalls[0].auth).toBeUndefined();
    expect(classicCalls[0].url).toMatch(/width=624&height=936&seed=\d+/); // kept under 768x768 in area
    expect(r.display!.files![0].mime).toBe('image/jpeg');
    classicMode = 'busy';
    try {
      const b = await generateImage.run({ prompt: 'another one' }, ctx);
      expect(b.isError).toBe(true);
      expect(b.content).toContain('about 37 s');
    } finally { classicMode = 'ok'; }
  });
  it('uses the free key, saves the image, never exposes the key', async () => {
    expect((await alice.put('/settings', { pollinationsKey: 'sk_free_ok' })).status).toBe(200);
    const s = (await alice.get('/settings')).body;
    expect(JSON.stringify(s)).not.toContain('sk_free_ok');
    expect(s.secrets.pollinations_key).toBeTruthy();
    const ctx = await ctxFor(alice);
    expect((await generateImage.available(ctx)).note).toContain('Free');
    pollCalls = [];
    const r = await generateImage.run({ prompt: 'a red fort at sunset', size: '1024x1536' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(pollCalls[0].auth).toBe('Bearer sk_free_ok');
    expect(pollCalls[0].url).toContain('width=1024&height=1536');
    expect(pollCalls[0].url).toContain(encodeURIComponent('a red fort at sunset'));
    const f = r.display!.files![0];
    expect(f.mime).toBe('image/jpeg');
    const dl = await alice.req('GET', `/files/${f.id}/download`, undefined, { raw: true });
    expect(Buffer.from(await dl.arrayBuffer()).equals(PNG)).toBe(true);
    expect((await bob.req('GET', `/files/${f.id}/download`, undefined, { raw: true })).status).toBe(404);
  });
  it('never pays for OpenAI when the free image already worked; paid images count in the budget and stop at the cap', async () => {
    const ctx = await ctxFor(alice);
    await alice.put('/settings', { pollinationsKey: 'sk_free_ok' });
    await pool.query(`INSERT INTO providers(user_id, kind, label, base_url, status) VALUES ($1,'openai','OpenAI',$2,'working')`, [ctx.userId, `${mockBase}/v1`]);
    paidImageCalls = 0;
    expect((await generateImage.run({ prompt: 'free one' }, ctx)).isError).toBeFalsy();
    expect(paidImageCalls).toBe(0);
    // Free key rejected and the keyless slot busy: the paid OpenAI image is used and recorded in the ledger.
    await alice.put('/settings', { pollinationsKey: 'sk_wrong' });
    classicMode = 'busy';
    expect((await generateImage.run({ prompt: 'paid one' }, ctx)).isError).toBeFalsy();
    expect(paidImageCalls).toBe(1);
    const led = (await alice.get('/providers/budget/ledger')).body.rows;
    expect(led[0]).toMatchObject({ provider: 'openai', model: 'gpt-image-1' });
    expect(led[0].costUsd).toBeGreaterThan(0);
    // Budget nearly used: the paid image is skipped, with an honest reason, and nothing is called.
    await alice.put('/settings', { budget: { monthlyInr: 1 } });
    const r = await generateImage.run({ prompt: 'too expensive' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/OpenAI image skipped: .*budget/);
    expect(paidImageCalls).toBe(1);
    await alice.put('/settings', { budget: { monthlyInr: 159 } });
    classicMode = 'ok';
    await pool.query(`DELETE FROM providers WHERE user_id=$1 AND kind='openai'`, [ctx.userId]);
  });
  it('reports a rejected key plainly', async () => {
    expect((await alice.put('/settings', { pollinationsKey: 'sk_wrong' })).status).toBe(200);
    const r = await generateImage.run({ prompt: 'test image' }, await ctxFor(alice));
    expect(r.isError).toBeFalsy(); // keyless fallback still made the picture
    expect(r.content).toContain('key rejected');
    expect((await alice.put('/settings', { pollinationsKey: '' })).status).toBe(200);
    expect((await alice.get('/settings')).body.secrets.pollinations_key).toBeUndefined();
  });
});

describe('free video editing (FFmpeg)', () => {
  let clipA: string, clipB: string, tone: string, img: string;
  const make = async (name: string, mime: string, args: string[]) => {
    const out = `/tmp/mc-test-${name}`;
    execFileSync(ffmpegPath()!, ['-y', '-hide_banner', '-loglevel', 'error', ...args, out]);
    const fd = new FormData();
    fd.append('files', new Blob([new Uint8Array(require('node:fs').readFileSync(out))], { type: mime }), name);
    const r = await alice.post('/files', fd);
    expect(r.status).toBe(201);
    return r.body.files[0].id as string;
  };
  const dur = (id: string) => pool.query('SELECT storage_key FROM files WHERE id=$1', [id]).then(({ rows }) => {
    const info = (() => { try { execFileSync(ffmpegPath()!, ['-hide_banner', '-i', `/tmp/mafia-claude-test-storage/${rows[0].storage_key}`], { stdio: 'pipe' }); return ''; } catch (e: any) { return String(e.stderr); } })();
    const m = info.match(/Duration: (\d+):(\d+):([\d.]+)/)!;
    return { seconds: +m[1] * 3600 + +m[2] * 60 + +m[3], info };
  });

  beforeAll(async () => {
    clipA = await make('a.mp4', 'video/mp4', ['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac']);
    clipB = await make('b.mp4', 'video/mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=2', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac']);
    tone = await make('tone.mp3', 'audio/mpeg', ['-f', 'lavfi', '-i', 'sine=frequency=300:duration=10']);
    img = await make('pic.png', 'image/png', ['-f', 'lavfi', '-i', 'color=c=red:size=200x100', '-frames:v', '1']);
  }, 60_000);

  it('is listed as a built-in tool and available', async () => {
    expect(BUILTIN_TOOLS.map((t) => t.id)).toContain('edit_video');
    const t = (await alice.get('/settings/tools')).body.tools.find((x: any) => x.id === 'edit_video');
    expect(t.available).toBe(true);
  });
  it('trims', async () => {
    const r = await editVideo.run({ operation: 'trim', file_ids: [clipA], start: 1, end: 3 }, await ctxFor(alice));
    expect(r.isError).toBeFalsy();
    const d = await dur(r.display!.files![0].id);
    expect(d.seconds).toBeGreaterThan(1.8);
    expect(d.seconds).toBeLessThan(2.3);
  });
  it('joins clips of different sizes into one 9:16 video with sound', async () => {
    const r = await editVideo.run({ operation: 'join', file_ids: [clipA, clipB], aspect: '9:16' }, await ctxFor(alice));
    expect(r.isError).toBeFalsy();
    const d = await dur(r.display!.files![0].id);
    expect(d.seconds).toBeGreaterThan(5.7);
    expect(d.info).toContain('720x1280');
    expect(d.info).toMatch(/Audio:/);
  });
  it('speeds up 2x, adds music, extracts audio, makes a GIF and a slideshow', async () => {
    const ctx = await ctxFor(alice);
    const fast = await editVideo.run({ operation: 'speed', file_ids: [clipA], speed: 2 }, ctx);
    expect((await dur(fast.display!.files![0].id)).seconds).toBeLessThan(2.3);
    const music = await editVideo.run({ operation: 'add_audio', file_ids: [clipA], audio_file_id: tone }, ctx);
    expect((await dur(music.display!.files![0].id)).seconds).toBeLessThan(4.3);
    const mp3 = await editVideo.run({ operation: 'extract_audio', file_ids: [clipA] }, ctx);
    expect(mp3.display!.files![0].mime).toBe('audio/mpeg');
    const gif = await editVideo.run({ operation: 'to_gif', file_ids: [clipA], start: 0, end: 2 }, ctx);
    expect(gif.display!.files![0].mime).toBe('image/gif');
    const show = await editVideo.run({ operation: 'slideshow', file_ids: [img, img], seconds_per_image: 1.5, aspect: '1:1', audio_file_id: tone }, ctx);
    expect(show.isError).toBeFalsy();
    const d = await dur(show.display!.files![0].id);
    expect(d.info).toContain('1080x1080');
    expect(d.seconds).toBeGreaterThan(2.5);
  }, 60_000);
  it('refuses other users\' files and bad input', async () => {
    const r = await editVideo.run({ operation: 'trim', file_ids: [clipA], start: 0, end: 1 }, await ctxFor(bob));
    expect(r.isError).toBe(true);
    expect(r.content).toContain('not found');
    expect((await editVideo.run({ operation: 'trim', file_ids: [clipA], start: 3, end: 1 }, await ctxFor(alice))).isError).toBe(true);
    expect((await editVideo.run({ operation: 'join', file_ids: [clipA] }, await ctxFor(alice))).content).toContain('at least 2');
  });
  it('chains atempo for speeds outside 0.5-2', () => {
    expect(atempoChain(4)).toBe('atempo=2,atempo=2');
    expect(atempoChain(0.25)).toBe('atempo=0.5,atempo=0.5');
    expect(atempoChain(1.5)).toBe('atempo=1.5');
  });
});

describe('free video maker ("video banao")', () => {
  const probeFile = async (id: string) => {
    const { rows } = await pool.query('SELECT storage_key FROM files WHERE id=$1', [id]);
    try { execFileSync(ffmpegPath()!, ['-hide_banner', '-i', `/tmp/mafia-claude-test-storage/${rows[0].storage_key}`], { stdio: 'pipe' }); return ''; } catch (e: any) { return String(e.stderr); }
  };
  const secs = (info: string) => { const m = info.match(/Duration: (\d+):(\d+):([\d.]+)/)!; return +m[1] * 3600 + +m[2] * 60 + +m[3]; };

  it('makes a 9:16 MP4 with title card, captions and music, with no keys at all', async () => {
    const ctx = await ctxFor(bob);
    classicCalls = [];
    expect((await makeVideo.available(ctx)).ok).toBe(true);
    const r = await makeVideo.run({ title: 'Trading ke 3 rules', scenes: [
      { caption: 'Rule 1: stop loss हमेशा लगाओ', narration: 'Pehla rule', image_prompt: 'candlestick chart', seconds: 2 },
      { caption: 'Rule 2: risk sirf 1%', seconds: 2 },
    ] }, ctx);
    expect(r.isError).toBeFalsy();
    const f = r.display!.files![0];
    expect(f.mime).toBe('video/mp4');
    const info = await probeFile(f.id);
    expect(info).toContain('720x1280');
    expect(info).toMatch(/Audio: aac/);
    expect(secs(info)).toBeGreaterThan(6.2); // 2.5 title + 2 + 2
    expect(secs(info)).toBeLessThan(7.2);
    // No key: the scene picture came from keyless Pollinations. Honest note: no voice key.
    expect(classicCalls.length).toBeGreaterThan(0);
    expect(r.content).toContain('Gemini');
    expect(r.content).toContain('Spec used');
  }, 120_000);

  afterAll(async () => { await alice.put('/settings', { pollinationsKey: '' }); });
  it('uses free AI pictures, returns their ids, and re-renders an edit without regenerating', async () => {
    expect((await alice.put('/settings', { pollinationsKey: 'sk_free_ok' })).status).toBe(200);
    const ctx = await ctxFor(alice);
    pollCalls = [];
    const r = await makeVideo.run({ aspect: '16:9', music: 'upbeat', scenes: [
      { caption: 'Mumbai at night', image_prompt: 'mumbai skyline at night', seconds: 2 },
      { caption: 'Delhi morning', image_prompt: 'delhi india gate morning', seconds: 2 },
    ] }, ctx);
    expect(r.isError).toBeFalsy();
    expect(pollCalls.length).toBe(2);
    expect(pollCalls[0].url).toContain('width=1280&height=720');
    const spec = JSON.parse(r.content.split('Spec used (to change the video, call make_video again with this spec edited):\n')[1]);
    expect(spec.scenes.every((s: any) => /^[0-9a-f-]{36}$/.test(s.image_file_id))).toBe(true);
    expect(await probeFile(r.display!.files![0].id)).toContain('1280x720');

    // "caption bada karo, music hatao, 9:16 me" → same spec, edited
    pollCalls = [];
    const r2 = await makeVideo.run({ ...spec, aspect: '9:16', caption_size: 'large', music: 'none' }, ctx);
    expect(r2.isError).toBeFalsy();
    expect(pollCalls.length).toBe(0);
    const info = await probeFile(r2.display!.files![0].id);
    expect(info).toContain('720x1280');
    expect(secs(info)).toBeGreaterThan(3.8);
    expect((await makeVideo.run({ scenes: [{ caption: 'x', image_file_id: spec.scenes[0].image_file_id }] }, await ctxFor(bob))).isError).toBe(true);
    expect((await alice.put('/settings', { pollinationsKey: '' })).status).toBe(200);
  }, 180_000);

  it('keeps caption text from injecting subtitle styling and builds music graphs', () => {
    expect(assText('{\\fs200}big\nline')).toBe('/fs200big\\Nline');
    for (const k of ['calm', 'upbeat', 'dramatic'] as const) expect(musicFilter(k, 5)).toContain('amix=inputs=4');
  });
});

describe('free tools map', () => {
  it('marks every row honestly and checks readiness live', async () => {
    const rows = (await alice.get('/settings/free-tools')).body.rows;
    const by = Object.fromEntries(rows.map((r: any) => [r.id, r]));
    expect(by.web_search).toMatchObject({ status: 'free', ready: true });
    expect(by.video_edit).toMatchObject({ status: 'free', ready: true });
    expect(by.make_video).toMatchObject({ status: 'free', ready: true });
    expect(by.image).toMatchObject({ status: 'free', ready: true });
    expect(by.ai_video.status).toBe('not_possible');
    expect(by.phone.status).toBe('not_possible');
    expect(by.voice_clone.status).toBe('not_possible');
    for (const r of rows) {
      expect(['free', 'free_key', 'not_possible']).toContain(r.status);
      if (r.status === 'not_possible') { expect(r.ready).toBe(false); expect(r.why).toBeTruthy(); }
    }
    expect((await new Client(app.base).get('/settings/free-tools')).status).toBe(401);
  });
});
