/**
 * Starts the TEST-ONLY mock AI provider (scripted, not real AI) on port 9911.
 * Used for local UI checks without API keys. Never use it as a real provider.
 */
import { startMockLLM } from '../server/test/mock-llm.js';
import http from 'node:http';

const m = await startMockLLM();
// Re-expose on a fixed port via a tiny proxy so the URL is predictable.
http.createServer((req, res) => {
  const p = http.request(`${m.base}${req.url}`, { method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode ?? 500, r.headers); r.pipe(res); });
  req.pipe(p);
}).listen(9911, '127.0.0.1', () => console.log('MOCK LLM (test only) on http://127.0.0.1:9911 → /openai/v1, /anthropic, /gemini'));
