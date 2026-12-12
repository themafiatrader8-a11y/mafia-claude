/**
 * MOCK AI PROVIDER — FOR AUTOMATED TESTS ONLY.
 * A local HTTP server that speaks the OpenAI, Anthropic and Gemini streaming wire formats
 * with scripted (non-AI) behaviour, so the real adapters, router, tool loop and agents
 * can be tested without paid API keys. It is never used by the running app.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

interface Decision { text?: string; tool?: { name: string; args: any }; chunks?: number; delayMs?: number }

export interface Seen { path: string; body: any }

function decide(system: string, lastUser: string, lastToolResult: string | null, toolNames: string[]): Decision {
  if (system.includes('You are the coding agent')) {
    if (lastToolResult === null) return { tool: { name: 'run_javascript', args: { code: 'console.log(6*7)' } } };
    return { text: `agent report: sandbox printed ${lastToolResult.match(/stdout:\n(.*)/)?.[1] ?? '?'}` };
  }
  if (lastToolResult !== null && lastUser.toLowerCase().includes('loop forever')) return { tool: { name: 'list_files', args: {} } };
  if (lastToolResult !== null) return { text: `MOCK final. Tool said: ${lastToolResult.slice(0, 300)}` };
  const t = lastUser.toLowerCase();
  if (t.includes('connection test') || t.includes('single word ok')) return { text: 'OK' };
  if (t.includes('plan task')) return { tool: { name: 'update_plan', args: { steps: [{ title: 'Read the brief', status: 'done' }, { title: 'Write the answer', status: 'in_progress' }] } } };
  if (t.includes('loop forever')) return { tool: { name: 'list_files', args: {} } };
  if (t.includes('compute')) return { tool: { name: 'run_javascript', args: { code: 'console.log(21*2)' } } };
  if (t.includes('remember')) return { tool: { name: 'remember', args: { fact: 'User likes purple' } } };
  if (t.includes('use mcp')) return { tool: { name: toolNames.find((n) => n.endsWith('echo_upper'))!, args: { text: 'hello mcp' } } };
  if (t.includes('delete via mcp')) return { tool: { name: toolNames.find((n) => n.endsWith('delete_item'))!, args: { id: '7' } } };
  if (t.includes('delegate')) return { tool: { name: 'delegate_task', args: { agent: 'coding', task: 'compute 6*7 and report' } } };
  const rf = t.match(/readfile ([0-9a-f-]{36})/);
  if (rf) return { tool: { name: 'read_file', args: { file_id: rf[1] } } };
  if (t.includes('make file')) return { tool: { name: 'create_file', args: { filename: 'notes.md', content: '# Notes\nhello' } } };
  if (t.includes('speak this')) return { tool: { name: 'text_to_speech', args: { text: 'Namaste bhai', voice: 'Puck' } } };
  if (t.includes('draw a crown')) return { tool: { name: 'generate_image', args: { prompt: 'a golden crown on purple' } } };
  if (t.includes('make a video')) return { tool: { name: 'generate_video', args: { prompt: 'a golden crown spinning', aspect_ratio: '9:16' } } };
  if (t.includes('html page')) return { text: 'Here is your page:\n\n```html\n<!doctype html><h1 id="t">Hello MAFIA</h1><script>document.getElementById("t").textContent += " (script ran)"; try { document.cookie; parent.document.title; document.body.dataset.leak = "yes"; } catch (e) { document.body.dataset.leak = "blocked"; }</script>\n```\n' };
  if (t.includes('empty reply')) return { text: '' };
  if (t.includes('slow')) return { text: 'slow-chunk ', chunks: 40, delayMs: 100 };
  const flags = [system.includes('PROJECT-SECRET-WORD') ? 'project-instructions-seen' : '', system.includes('User likes purple') ? 'memory-seen' : ''].filter(Boolean).join(',');
  return { text: `MOCK REPLY to: ${lastUser.slice(0, 100)}${flags ? ` [${flags}]` : ''}` };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function startMockLLM() {
  const seen: Seen[] = [];
  let chatgptRefreshes = 0;
  let chatgptNonce = '';
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    let body: any = {};
    if (raw) { try { body = JSON.parse(raw); } catch { body = Object.fromEntries(new URLSearchParams(raw)); } }
    let url = req.url ?? '';
    // Gemini key with free-tier quotas: Pro models answer 429 "limit: 0"; in /gemini-dead every model does.
    const quota = url.match(/^\/(gemini-quota|gemini-dead)(\/.*)$/);
    if (quota) {
      if (quota[2].startsWith('/v1beta/models?')) {
        const names = ['gemini-pro-latest', 'gemini-2.5-pro', 'gemini-2.0-flash', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'text-embedding-004'];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: names.map((n) => ({ name: `models/${n}`, supportedGenerationMethods: ['generateContent'] })) }));
        return;
      }
      if (quota[1] === 'gemini-dead' || /-pro/.test(quota[2])) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota, please check your plan and billing details. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0' } }));
        return;
      }
      url = `/gemini${quota[2]}`;
    }
    seen.push({ path: url, body });

    if (url.startsWith('/bad-key/')) { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":{"message":"invalid api key"}}'); return; }
    if (url.startsWith('/fail500/')) {
      if (url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"mock-broken"}]}'); return; }
      res.writeHead(500); res.end('{"error":{"message":"mock outage"}}'); return;
    }
    if (url.startsWith('/fail429/')) {
      if (url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"mock-limited"}]}'); return; }
      res.writeHead(429, { 'retry-after': '120', 'x-ratelimit-remaining-requests': '0' }); res.end('{"error":{"message":"rate limited"}}'); return;
    }

    // ---------------- OpenAI style
    if (url.startsWith('/openai/')) {
      if (url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'mock-gpt' }] })); return; }
      const msgs = body.messages as any[];
      const system = msgs.find((m) => m.role === 'system')?.content ?? '';
      const lastUserMsg = [...msgs].reverse().find((m) => m.role === 'user');
      const lastUser = typeof lastUserMsg?.content === 'string' ? lastUserMsg.content : (lastUserMsg?.content ?? []).map((p: any) => p.text ?? '').join(' ');
      const last = msgs[msgs.length - 1];
      const d = decide(system, lastUser, last.role === 'tool' ? last.content : null, (body.tools ?? []).map((t: any) => t.function.name));
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-ratelimit-remaining-requests': '99' });
      const send = (o: any) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      if (d.tool) {
        const args = JSON.stringify(d.tool.args);
        send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: d.tool.name, arguments: args.slice(0, 5) } }] } }] });
        send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(5) } }] } }] });
        send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
      } else {
        const n = d.chunks ?? 1;
        for (let i = 0; i < n; i++) {
          if (res.destroyed) return;
          const piece = n === 1 ? d.text! : d.text!;
          send({ choices: [{ index: 0, delta: { content: n === 1 ? piece.slice(0, Math.ceil(piece.length / 2)) : piece } }] });
          if (n === 1) send({ choices: [{ index: 0, delta: { content: piece.slice(Math.ceil(piece.length / 2)) } }] });
          if (d.delayMs) await sleep(d.delayMs);
        }
        send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      }
      send({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 7 } });
      res.end('data: [DONE]\n\n');
      return;
    }

    // ---------------- Anthropic style
    if (url.startsWith('/anthropic/')) {
      if (req.headers['x-api-key'] !== 'sk-ant-mock') { res.writeHead(401); res.end('{"error":{"message":"bad key"}}'); return; }
      if (url.startsWith('/anthropic/v1/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'claude-mock-haiku', display_name: 'Mock' }] })); return; }
      const msgs = body.messages as any[];
      const last = msgs[msgs.length - 1];
      const toolRes = Array.isArray(last.content) ? last.content.find((b: any) => b.type === 'tool_result') : null;
      // Like the real API with thinking on: the assistant turn before a tool_result must start with its signed thinking block.
      if (toolRes) {
        const prev = msgs[msgs.length - 2];
        if (!(prev?.content?.[0]?.type === 'thinking' && prev.content[0].signature === 'sig-abc')) {
          res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":{"message":"thinking block missing before tool_use"}}'); return;
        }
      }
      const lastUser = [...msgs].reverse().find((m) => m.role === 'user' && (typeof m.content === 'string' || m.content.some((b: any) => b.type === 'text')));
      const userText = typeof lastUser?.content === 'string' ? lastUser.content : (lastUser?.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join(' ');
      const d = decide(body.system ?? '', userText, toolRes ? String(toolRes.content) : null, (body.tools ?? []).map((t: any) => t.name));
      res.writeHead(200, { 'content-type': 'text/event-stream', 'anthropic-ratelimit-requests-remaining': '49' });
      const send = (event: string, o: any) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...o })}\n\n`);
      send('message_start', { message: { usage: { input_tokens: 20, output_tokens: 1 } } });
      if (d.tool) {
        send('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
        send('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'sig-abc' } });
        send('content_block_stop', { index: 0 });
        send('content_block_start', { index: 1, content_block: { type: 'tool_use', id: `toolu_${Date.now()}`, name: d.tool.name, input: {} } });
        const args = JSON.stringify(d.tool.args);
        send('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: args.slice(0, 4) } });
        send('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: args.slice(4) } });
        send('content_block_stop', { index: 1 });
        send('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } });
      } else {
        send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: d.text! } });
        send('content_block_stop', { index: 0 });
        send('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } });
      }
      send('message_stop', {});
      res.end();
      return;
    }

    // ---------------- Gemini media (TEST-ONLY): TTS, image, transcription, Veo video
    if (url.startsWith('/gemini/') && url.includes(':generateContent')) {
      const model = decodeURIComponent(url.split('/models/')[1].split(':')[0]);
      const ok = (parts: any[]) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ candidates: [{ content: { role: 'model', parts } }] })); };
      if (/tts/.test(model)) {
        if (body.generationConfig?.responseModalities?.[0] !== 'AUDIO') { res.writeHead(400); res.end('{"error":{"message":"bad tts request"}}'); return; }
        ok([{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: Buffer.alloc(4800).toString('base64') } }]); return;
      }
      if (/image/.test(model)) {
        const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
        ok([{ text: 'Here is the image' }, { inlineData: { mimeType: 'image/png', data: png } }]); return;
      }
      const audio = body.contents?.[0]?.parts?.find((p: any) => p.inlineData);
      ok([{ text: audio ? `MOCK TRANSCRIPT (${audio.inlineData.mimeType}, ${Buffer.from(audio.inlineData.data, 'base64').length} bytes)` : 'no audio' }]);
      return;
    }
    if (url.startsWith('/gemini/') && url.includes(':predictLongRunning')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      const prompt = body.instances?.[0]?.prompt ?? '';
      res.end(JSON.stringify({ name: 'operations/vid-op-1', done: false, metadata: { prompt } }));
      return;
    }
    if (url === '/gemini/v1beta/operations/vid-op-1') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: 'operations/vid-op-1', done: true, response: { generateVideoResponse: { generatedSamples: [{ video: { uri: `http://${req.headers.host}/gemini/v1beta/files/vid1:download?alt=media` } }] } } }));
      return;
    }
    if (url.startsWith('/gemini/v1beta/files/vid1:download')) {
      if (req.headers['x-goog-api-key'] !== 'g-key') { res.writeHead(403); res.end(); return; }
      res.writeHead(200, { 'content-type': 'video/mp4' }); res.end(Buffer.from('MOCK-MP4-BYTES')); return;
    }

    // ---------------- Gemini style
    if (url.startsWith('/gemini/')) {
      if (url.startsWith('/gemini/v1beta/models?')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ models: [{ name: 'models/gemini-mock-flash', supportedGenerationMethods: ['generateContent'] }] })); return; }
      const contents = body.contents as any[];
      const last = contents[contents.length - 1];
      const fr = last.parts.find((p: any) => p.functionResponse);
      if (fr) {
        const prev = contents[contents.length - 2];
        if (!prev?.parts?.some((p: any) => p.functionCall && p.thoughtSignature === 'gem-sig')) {
          res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":{"message":"Function call is missing a thought_signature"}}'); return;
        }
      }
      const userText = [...contents].reverse().find((c) => c.role === 'user' && c.parts.some((p: any) => p.text))?.parts.map((p: any) => p.text ?? '').join(' ') ?? '';
      const d = decide(body.systemInstruction?.parts?.[0]?.text ?? '', userText, fr ? fr.functionResponse.response.content : null, (body.tools?.[0]?.functionDeclarations ?? []).map((f: any) => f.name));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const part = d.tool ? { functionCall: { name: d.tool.name, args: d.tool.args }, thoughtSignature: 'gem-sig' } : { text: d.text };
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 } })}\n\n`);
      res.end();
      return;
    }
    // ---------------- Sign in with ChatGPT (TEST-ONLY mock of auth.openai.com + api.openai.com/v1 token sharing)
    if (url === '/chatgpt-auth/api/accounts/oauth/token') {
      const json = (code: number, o: any) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      const idToken = (aud: string) => `x.${Buffer.from(JSON.stringify({ aud, email: 'plus@example.com', nonce: chatgptNonce, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.sig`;
      if (body.grant_type === 'authorization_code') {
        if (body.code !== 'good-code' || !body.code_verifier || body.redirect_uri !== 'http://127.0.0.1:1455/auth/callback' || body.client_id !== 'oaiapp_mock') return json(400, { error: 'invalid_grant' });
        return json(200, { access_token: 'cg-access-1', refresh_token: 'cg-refresh-1', expires_in: 1, scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct', id_token: idToken(body.client_id) });
      }
      if (body.grant_type === 'refresh_token') {
        chatgptRefreshes++;
        if (body.refresh_token !== `cg-refresh-${chatgptRefreshes}`) return json(400, { error: 'refresh_token_reused' });
        return json(200, { access_token: `cg-access-${chatgptRefreshes + 1}`, refresh_token: `cg-refresh-${chatgptRefreshes + 1}`, expires_in: 3600 });
      }
      return json(400, { error: 'unsupported_grant_type' });
    }
    if (url.startsWith('/chatgpt-api/')) {
      if (!/^Bearer cg-access-\d+$/.test(String(req.headers.authorization)) || req.headers.authorization === 'Bearer cg-access-1') { res.writeHead(401); res.end('{"error":{"message":"token expired"}}'); return; }
      if (url === '/chatgpt-api/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ slug: 'gpt-mock-sol', display_name: 'Mock Sol', visibility: 'list' }, { slug: 'gpt-hidden', visibility: 'hide' }] })); return; }
      if (url === '/chatgpt-api/responses') {
        if (body.store !== false || body.stream !== true || body.tools || body.max_output_tokens) { res.writeHead(400); res.end('{"error":{"message":"unsupported field"}}'); return; }
        const lastUser = [...body.input].reverse().find((m: any) => m.role === 'user')?.content?.map((c: any) => c.text ?? '').join(' ') ?? '';
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (o: any) => res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
        if (lastUser.includes('over limit')) { send({ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } } }); res.end(); return; }
        const d = decide(body.instructions ?? '', lastUser, null, []);
        send({ type: 'response.output_text.delta', delta: d.text!.slice(0, 3) });
        send({ type: 'response.output_text.delta', delta: d.text!.slice(3) });
        send({ type: 'response.completed', response: { usage: { input_tokens: 9, output_tokens: 4 } } });
        res.end(); return;
      }
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}`, seen, setChatgptNonce: (n: string) => { chatgptNonce = n; }, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}
