import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { fitToContext, contextTokensOf, lacksVision } from '../src/providers/context.js';
import { claimDue, markInterrupted } from '../src/brain/tasks.js';
import { resumeTask } from '../src/brain/runs.js';
import { isRunning } from '../src/brain/orchestrator.js';
import type { NormMessage } from '../src/providers/types.js';
import { Client, startApp, textOf } from './helpers.js';
import { startMockLLM } from './mock-llm.js';
import { startMcpServer } from './mock-mcp.js';
import { healthCheckDue } from '../src/mcp/marketplace.js';
import { resolveTools } from '../src/tools/registry.js';

let app: Awaited<ReturnType<typeof startApp>>;
let llm: Awaited<ReturnType<typeof startMockLLM>>;
let u: Client;
let userId: string;

beforeAll(async () => {
  llm = await startMockLLM();
  app = await startApp();
  u = new Client(app.base);
  expect((await u.post('/auth/register', { email: 'ultra@example.com', password: 'ultra-password-1' })).status).toBe(201);
  userId = (await u.get('/auth/me')).body.user.id;
});
afterAll(async () => { await app.close(); await llm.close(); await pool.end(); });

async function addProvider(label: string, path: string, model: string, priority = 1) {
  const pr = (await u.post('/providers', { kind: 'openai_compatible', label, baseUrl: `${llm.base}/${path}/v1`, priority })).body.provider;
  await pool.query(`UPDATE providers SET status='working', models=$2 WHERE id=$1`, [pr.id, JSON.stringify([{ id: model }])]);
  return pr;
}
const waitIdle = async (chatId: string) => { for (let i = 0; i < 200 && isRunning(chatId); i++) await new Promise((r) => setTimeout(r, 25)); };

describe('context window', () => {
  const turn = (n: number, size: number): NormMessage[] => [
    { role: 'user', parts: [{ type: 'text', text: `q${n} ${'x'.repeat(size)}` }] },
    { role: 'assistant', text: '', toolCalls: [{ id: `c${n}`, name: 'list_files', args: {} }] },
    { role: 'tool', toolCallId: `c${n}`, name: 'list_files', content: 'r'.repeat(size), isError: false },
    { role: 'assistant', text: `a${n}`, toolCalls: [] },
  ];
  it('keeps everything when it fits', () => {
    const msgs = [...turn(1, 100), ...turn(2, 100)];
    expect(fitToContext(msgs, 10_000, 1000, 500)).toEqual({ messages: msgs, dropped: 0 });
  });
  it('drops whole old turns, never splits a tool call from its result, always keeps the latest turn', () => {
    const msgs = [...turn(1, 8000), ...turn(2, 8000), ...turn(3, 8000)];
    const r = fitToContext(msgs, 10_000, 2000, 1000);
    expect(r.dropped).toBe(8);
    expect(r.messages[0]).toMatchObject({ role: 'user' });
    expect((r.messages[0] as any).parts[0].text.startsWith('q3')).toBe(true);
    const tiny = fitToContext(msgs, 1000, 200, 100);
    expect(tiny.messages.length).toBe(4); // latest turn kept even if too big
  });
  it('knows small free windows and text-only models', () => {
    expect(contextTokensOf('groq', 'llama-3.3-70b-versatile')).toBeLessThan(16_000);
    expect(contextTokensOf('gemini', 'gemini-2.5-flash')).toBeGreaterThan(100_000);
    expect(contextTokensOf('openai_compatible', 'meta/llama:free')).toBe(32_000);
    expect(lacksVision({ kind: 'groq', models: [] }, 'llama-3.3-70b-versatile')).toBe(true);
    expect(lacksVision({ kind: 'groq', models: [] }, 'meta-llama/llama-4-scout-17b')).toBe(false);
    expect(lacksVision({ kind: 'openai', models: [{ id: 'm', vision: false }] }, 'm')).toBe(true);
    expect(lacksVision({ kind: 'openai', models: [] }, 'gpt-5')).toBe(false);
  });
  it('trims a long chat for a small-window model and tells the model', async () => {
    const pr = await addProvider('Small', 'openai', 'mock-gpt');
    await pool.query(`UPDATE providers SET kind='ollama' WHERE id=$1`, [pr.id]); // 8k window
    const id = (await u.post('/chats', {})).body.chat.id;
    for (let i = 0; i < 4; i++) await pool.query(`INSERT INTO messages(chat_id, user_id, role, content) VALUES ($1,$2,'user',$3), ($1,$2,'assistant',$4)`,
      [id, userId, JSON.stringify({ text: `old ${i} ${'y'.repeat(12000)}` }), JSON.stringify({ text: 'ok', toolCalls: [] })]);
    llm.seen.length = 0;
    const r = await u.stream(`/chats/${id}/messages`, { text: 'newest question' });
    expect(textOf(r.events)).toBe('MOCK REPLY to: newest question');
    const body = llm.seen.find((s) => s.path.includes('/chat/completions'))!.body;
    expect(body.messages.filter((m: any) => m.role === 'user').length).toBeLessThan(5);
    expect(JSON.stringify(body.messages[0])).toMatch(/older messages of this chat were left out/);
    await u.del(`/providers/${pr.id}`);
  });
});

describe('long-running tasks', () => {
  it('shows a plan checklist, saves it on the task and hides the plan step', async () => {
    const pr = await addProvider('Good', 'openai', 'mock-gpt');
    const id = (await u.post('/chats', {})).body.chat.id;
    const r = await u.stream(`/chats/${id}/messages`, { text: 'plan task: write a report' });
    expect(r.events.find((e) => e.type === 'plan').plan).toHaveLength(2);
    const tasks = r.events.filter((e) => e.type === 'task');
    expect(tasks[0].task.status).toBe('running');
    expect(tasks.at(-1).task).toMatchObject({ status: 'done', steps: 2 });
    expect(tasks.at(-1).task.plan[1]).toEqual({ title: 'Write the answer', status: 'in_progress' });
    expect(r.events.at(-1)).toEqual({ type: 'done', status: 'complete' });
    const t = (await u.get(`/chats/${id}/task`)).body.task;
    expect(t.status).toBe('done');
    await u.del(`/providers/${pr.id}`);
  });

  it('stops a model that repeats the same tool call', async () => {
    const pr = await addProvider('Good', 'openai', 'mock-gpt');
    const id = (await u.post('/chats', {})).body.chat.id;
    const r = await u.stream(`/chats/${id}/messages`, { text: 'loop forever please' });
    expect(r.events.at(-1)).toEqual({ type: 'done', status: 'loop_detected' });
    const msgs = (await u.get(`/chats/${id}`)).body.messages;
    expect(msgs.at(-1).content.text).toMatch(/repeating the same step/);
    await u.del(`/providers/${pr.id}`);
  });

  it('queues the task when every AI is at its limit, then resumes it automatically when one is back', async () => {
    const limited = await addProvider('Limited', 'fail429', 'mock-limited');
    const id = (await u.post('/chats', {})).body.chat.id;
    const r = await u.stream(`/chats/${id}/messages`, { text: 'queue me' });
    expect(['all_limited', 'provider_error']).toContain(r.events.find((e) => e.type === 'error').code);
    const queued = r.events.filter((e) => e.type === 'task').at(-1).task;
    expect(queued.status).toBe('queued');
    expect(new Date(queued.nextRetryAt).getTime()).toBeGreaterThan(Date.now() + 30_000);
    // Not due yet: nothing is claimed.
    expect((await claimDue()).some((t) => t.chat_id === id)).toBe(false);
    // The limit is over: the provider answers again and the retry time has come.
    await pool.query(`UPDATE providers SET base_url=$2, models=$3, cooldown_until=NULL WHERE id=$1`, [limited.id, `${llm.base}/openai/v1`, JSON.stringify([{ id: 'mock-gpt' }])]);
    await pool.query(`UPDATE tasks SET next_retry_at=now() WHERE chat_id=$1`, [id]);
    const due = (await claimDue()).filter((t) => t.chat_id === id);
    expect(due).toHaveLength(1);
    expect(due[0].attempts).toBe(1);
    expect(await resumeTask(userId, id, true)).toBeTruthy();
    await waitIdle(id);
    const after = (await u.get(`/chats/${id}`)).body;
    expect(after.task).toMatchObject({ status: 'done', attempts: 1 });
    // The failed reply was replaced by the real answer; no error message left behind.
    expect(after.messages.map((m: any) => [m.role, m.status])).toEqual([['user', 'complete'], ['assistant', 'complete']]);
    expect(after.messages[1].content.text).toBe('MOCK REPLY to: queue me');
    await u.del(`/providers/${limited.id}`);
  });

  it('resumes a task cut off by a server restart from its last saved step, without redoing finished tools', async () => {
    const pr = await addProvider('Good', 'openai', 'mock-gpt');
    const id = (await u.post('/chats', {})).body.chat.id;
    const um = (await pool.query(`INSERT INTO messages(chat_id, user_id, role, content) VALUES ($1,$2,'user',$3) RETURNING id`, [id, userId, JSON.stringify({ text: 'compute something' })])).rows[0];
    // Checkpoint: the model already asked for a tool and it ran; then the server died while streaming the next step.
    await pool.query(`INSERT INTO messages(chat_id, user_id, role, content) VALUES ($1,$2,'assistant',$3)`, [id, userId, JSON.stringify({ text: '', toolCalls: [{ id: 'c1', name: 'run_javascript', args: { code: 'console.log(42)' } }] })]);
    await pool.query(`INSERT INTO messages(chat_id, user_id, role, content) VALUES ($1,$2,'tool',$3)`, [id, userId, JSON.stringify({ toolCallId: 'c1', name: 'run_javascript', content: 'stdout:\n42', isError: false })]);
    await pool.query(`INSERT INTO messages(chat_id, user_id, role, content, status) VALUES ($1,$2,'assistant',$3,'streaming')`, [id, userId, JSON.stringify({ text: 'half a sent', toolCalls: [] })]);
    await pool.query(`INSERT INTO tasks(user_id, chat_id, user_message_id, status, steps) VALUES ($1,$2,$3,'running',1)`, [userId, id, um.id]);
    expect(await markInterrupted()).toBeGreaterThanOrEqual(1);
    const due = (await claimDue()).filter((t) => t.chat_id === id);
    expect(due).toHaveLength(1);
    llm.seen.length = 0;
    await resumeTask(userId, id, true);
    await waitIdle(id);
    const after = (await u.get(`/chats/${id}`)).body;
    expect(after.task.status).toBe('done');
    expect(after.messages.at(-1).content.text).toBe('MOCK final. Tool said: stdout:\n42');
    expect(after.messages.filter((m: any) => m.role === 'tool')).toHaveLength(1); // tool not run again
    expect(after.messages.some((m: any) => m.content.text === 'half a sent')).toBe(false);
    await u.del(`/providers/${pr.id}`);
  });

  it('a newer message supersedes a queued task; Cancel stops automatic retries', async () => {
    const limited = await addProvider('Limited', 'fail429', 'mock-limited');
    const id = (await u.post('/chats', {})).body.chat.id;
    await u.stream(`/chats/${id}/messages`, { text: 'first' });
    expect((await u.get(`/chats/${id}/task`)).body.task.status).toBe('queued');
    const c = await u.post(`/chats/${id}/task/cancel`, {});
    expect(c.body.task.status).toBe('cancelled');
    await u.stream(`/chats/${id}/messages`, { text: 'second' });
    const all = (await pool.query(`SELECT status FROM tasks WHERE chat_id=$1 ORDER BY created_at`, [id])).rows.map((r) => r.status);
    expect(all).toEqual(['cancelled', 'queued']);
    await u.stream(`/chats/${id}/messages`, { text: 'third' });
    const all2 = (await pool.query(`SELECT status FROM tasks WHERE chat_id=$1 ORDER BY created_at`, [id])).rows.map((r) => r.status);
    expect(all2).toEqual(['cancelled', 'superseded', 'queued']);
    await u.del(`/providers/${limited.id}`);
  });

  it('keeps other users out of tasks', async () => {
    const other = new Client(app.base);
    await other.post('/auth/register', { email: 'ultra-other@example.com', password: 'other-password-1' });
    const id = (await u.post('/chats', {})).body.chat.id;
    expect((await other.get(`/chats/${id}/task`)).status).toBe(404);
    expect((await other.post(`/chats/${id}/task/cancel`, {})).status).toBe(404);
  });
});

describe('browse connectors marketplace', () => {
  it('lists every directory connector honestly before anything is connected', async () => {
    const m = (await u.get('/mcp/marketplace')).body;
    expect(m.redirectUrl).toMatch(/\/api\/mcp\/oauth\/callback$/);
    const notion = m.entries.find((e: any) => e.key === 'notion');
    expect(notion).toMatchObject({ status: 'AVAILABLE', labels: ['AVAILABLE', 'NOT CONNECTED', 'FREE TIER'], stages: { inCatalog: true, accountConnected: false, working: false } });
    expect(m.entries.find((e: any) => e.key === 'elevenlabs').labels).toContain('PAID PLAN REQUIRED');
    expect(m.entries.find((e: any) => e.key === 'github').auth).toBe('key');
    const na = m.entries.filter((e: any) => e.status === 'UNAVAILABLE').map((e: any) => e.name);
    expect(na).toEqual(expect.arrayContaining(['Slack', 'ClickUp', 'Salesforce', 'AllTrails']));
    expect(m.counts.connected).toBe(0);
    expect(m.counts.available).toBe(m.entries.filter((e: any) => e.source === 'directory').length);
    expect(m.categories).toContain('productivity');
  });

  it('shows CONNECTED only after a real test passes, TEST FAILED when it breaks, and health checks catch it', async () => {
    const srv = await startMcpServer('tok-1');
    const bad = (await u.post('/mcp', { name: 'Broken', url: srv.url, category: 'productivity', bearerToken: 'wrong' })).body.server;
    const good = (await u.post('/mcp', { name: 'My tools', url: srv.url, category: 'productivity', bearerToken: 'tok-1' })).body.server;
    let m = (await u.get('/mcp/marketplace')).body;
    const g = m.entries.find((e: any) => e.serverId === good.id);
    expect(g).toMatchObject({ source: 'custom', status: 'CONNECTED', stages: { accountConnected: true, working: true } });
    expect(g.tools.map((t: any) => t.name).sort()).toEqual(['delete_item', 'echo_upper']);
    expect(['TEST FAILED', 'AUTHENTICATION REQUIRED']).toContain(m.entries.find((e: any) => e.serverId === bad.id).status);
    expect(m.counts.connected).toBe(1);
    // Schema validation of connector input before anything is sent.
    const echo = (await resolveTools(userId)).tools.find((t) => t.id.endsWith('echo_upper'))!;
    expect(echo.validate({ text: 'hi' }).ok).toBe(true);
    const v = echo.validate({ text: 5 });
    expect(v.ok).toBe(false);
    expect((v as any).error).toMatch(/string/);
    // The brain is told which connectors work and which can be connected.
    const pr = await addProvider('Good', 'openai', 'mock-gpt');
    llm.seen.length = 0;
    const cid = (await u.post('/chats', {})).body.chat.id;
    await u.stream(`/chats/${cid}/messages`, { text: 'hello connectors' });
    const sys = JSON.stringify(llm.seen.find((x) => x.path.includes('/chat/completions'))!.body.messages[0]);
    expect(sys).toMatch(/working now: My tools/);
    expect(sys).toMatch(/Can be connected in Settings → Connectors.*Notion/);
    expect(sys).toMatch(/Not possible \(no public server\):.*Slack/);
    await u.del(`/providers/${pr.id}`);
    // The server goes away: the periodic health check flips it to TEST FAILED.
    await srv.close();
    await pool.query(`UPDATE mcp_servers SET last_tested_at = now() - interval '7 hours' WHERE id=$1`, [good.id]);
    expect(await healthCheckDue()).toBeGreaterThanOrEqual(1);
    m = (await u.get('/mcp/marketplace')).body;
    expect(m.entries.find((e: any) => e.serverId === good.id).status).toBe('TEST FAILED');
    expect(m.counts.connected).toBe(0);
    await u.del(`/mcp/${good.id}`); await u.del(`/mcp/${bad.id}`);
  });

  it('marks an added directory connector AUTHENTICATION REQUIRED until signed in, and keeps users apart', async () => {
    const r = await u.post('/mcp/popular/add', { key: 'notion' });
    expect([200, 400]).toContain(r.status); // sign-in may not start in the sandbox (no internet); the row stays honest either way
    const m = (await u.get('/mcp/marketplace')).body;
    const n = m.entries.find((e: any) => e.key === 'notion');
    if (n.serverId) expect(n.status).toBe('AUTHENTICATION REQUIRED');
    expect(n.stages.working).toBe(false);
    const other = new Client(app.base);
    await other.post('/auth/register', { email: 'ultra-mk@example.com', password: 'other-password-1' });
    const om = (await other.get('/mcp/marketplace')).body;
    expect(om.entries.find((e: any) => e.key === 'notion').serverId).toBeNull();
    expect(om.entries.some((e: any) => e.source === 'custom')).toBe(false);
  });
});
