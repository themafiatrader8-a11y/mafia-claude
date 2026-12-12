/**
 * "Sign in with ChatGPT" (OpenAI's official token-sharing preview for open-source apps).
 * The person signs in on OpenAI's own page; this server never sees their password.
 * Docs: https://developers.openai.com/siwc/token-sharing-open-source/sign-in
 *
 * The redirect has to be a 127.0.0.1 loopback address. When this server runs elsewhere (Render, a phone),
 * the browser cannot load that address, so the person copies the final address from the browser bar and
 * pastes it into Settings. The authorization code in it is exchanged here with the PKCE verifier.
 */
import crypto from 'node:crypto';
import { config } from '../config.js';
import { q } from '../db/pool.js';
import { encryptSecret } from '../lib/crypto.js';
import { httpFail, readSSE, safeJson } from './sse.js';
import { ProviderError, type ChatRequest, type NormMessage, type ProviderAdapter, type ProviderConn, type StreamEvent } from './types.js';

export const CHATGPT_REDIRECT = 'http://127.0.0.1:1455/auth/callback';
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const RESOURCE = 'https://api.openai.com/v1';

export interface ChatgptCreds {
  clientId: string;
  hostId: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt: number; // ms epoch
  email?: string;
}

const b64url = (b: Buffer) => b.toString('base64url');

/** Stable per-user host id (urn:uuid), distinct for each person on this server. */
export function hostIdFor(userId: string): string {
  const h = crypto.createHmac('sha256', config.masterKey).update(`chatgpt-host:${userId}`).digest('hex');
  return `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

interface Pending { userId: string; verifier: string; nonce: string; clientId: string; hostId: string; expires: number }
const pending = new Map<string, Pending>();

/** Builds the OpenAI sign-in link. Reuses the client id OpenAI issued on an earlier sign-in, if any. */
export function startSignIn(userId: string, existingClientId?: string): { url: string; state: string } {
  for (const [k, v] of pending) if (v.expires < Date.now()) pending.delete(k);
  const verifier = b64url(crypto.randomBytes(48));
  const state = b64url(crypto.randomBytes(24));
  const nonce = b64url(crypto.randomBytes(24));
  const hostId = hostIdFor(userId);
  const clientId = existingClientId || 'dynamic_agent_client';
  pending.set(state, { userId, verifier, nonce, clientId, hostId, expires: Date.now() + 20 * 60_000 });
  const p = new URLSearchParams({
    client_id: clientId,
    ext_agent_host_id: hostId,
    response_type: 'code',
    redirect_uri: CHATGPT_REDIRECT,
    scope: SCOPES,
    resource: RESOURCE,
    state,
    nonce,
    code_challenge_method: 'S256',
    code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()),
  });
  if (!existingClientId) p.set('agent_name_hint', 'MAFIA CLAUDE');
  return { url: `${config.chatgptAuthBase}/api/accounts/authorize?${p}`, state };
}

function decodeJwt(t?: string): any {
  if (!t) return undefined;
  try { return JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString('utf8')); } catch { return undefined; }
}

async function tokenRequest(form: Record<string, string>): Promise<any> {
  const res = await fetch(`${config.chatgptAuthBase}/api/accounts/oauth/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(form),
    signal: AbortSignal.timeout(30_000),
  });
  const j: any = safeJson(await res.text()) ?? {};
  if (!res.ok) {
    const code = j.error?.code ?? j.error ?? `HTTP ${res.status}`;
    throw new ProviderError(`ChatGPT sign-in: ${typeof code === 'string' ? code : JSON.stringify(code)}${j.error_description ? ` – ${j.error_description}` : ''}`, res.status === 400 ? 401 : res.status);
  }
  return j;
}

/** Finishes sign-in from the pasted callback address (or just its query string). */
export async function finishSignIn(userId: string, pasted: string): Promise<ChatgptCreds> {
  const raw = pasted.trim();
  const query = raw.includes('?') ? raw.slice(raw.indexOf('?') + 1) : raw;
  const params = new URLSearchParams(query.split('#')[0]);
  if (params.get('error')) throw new Error(`OpenAI said: ${params.get('error_description') || params.get('error')}`);
  const code = params.get('code');
  const state = params.get('state');
  if (!code || !state) throw new Error('That address has no sign-in code. Copy the full address from the browser bar after signing in (it starts with http://127.0.0.1:1455/auth/callback?code=…).');
  const p = pending.get(state);
  if (!p || p.userId !== userId || p.expires < Date.now()) throw new Error('This sign-in link expired or belongs to another session. Press “Continue with ChatGPT” again.');
  pending.delete(state);
  const clientId = params.get('client_id') || p.clientId;
  const tok = await tokenRequest({ grant_type: 'authorization_code', client_id: clientId, code, code_verifier: p.verifier, redirect_uri: CHATGPT_REDIRECT, resource: RESOURCE });
  if (!tok.access_token) throw new Error('OpenAI did not return an access token.');
  const scope = String(tok.scope ?? '');
  if (scope && !scope.split(/\s+/).includes('chatgpt.tokens.use.direct')) {
    throw new Error('Signed in, but OpenAI did not allow ChatGPT plan usage for this account (needs ChatGPT Plus or Pro).');
  }
  const id = decodeJwt(tok.id_token);
  // The ID token comes straight from OpenAI's token endpoint over TLS; check that it is meant for this sign-in.
  if (id) {
    if (id.nonce && id.nonce !== p.nonce) throw new Error('Sign-in check failed (nonce mismatch). Please try again.');
    const aud = Array.isArray(id.aud) ? id.aud : [id.aud];
    if (id.aud && !aud.includes(clientId)) throw new Error('Sign-in check failed (wrong audience). Please try again.');
    if (id.exp && id.exp * 1000 < Date.now() - 60_000) throw new Error('Sign-in check failed (expired token). Please try again.');
  }
  return { clientId, hostId: p.hostId, accessToken: tok.access_token, refreshToken: tok.refresh_token, expiresAt: Date.now() + Number(tok.expires_in ?? 3600) * 1000, email: id?.email };
}

export function parseCreds(apiKey: string | null): ChatgptCreds {
  const c = apiKey ? safeJson(apiKey) : undefined;
  if (!c?.accessToken) throw new ProviderError('ChatGPT: not signed in. Press “Continue with ChatGPT” in Settings → AI Providers.', 401);
  return c;
}

async function saveCreds(providerId: string | undefined, c: ChatgptCreds) {
  if (providerId) await q('UPDATE providers SET api_key_enc=$2 WHERE id=$1', [providerId, encryptSecret(JSON.stringify(c))]);
}

/** Refresh tokens rotate, so concurrent refreshes for one provider share a single request. */
const refreshing = new Map<string, Promise<ChatgptCreds>>();
const latest = new Map<string, ChatgptCreds>();

async function freshCreds(conn: ProviderConn): Promise<ChatgptCreds> {
  let c = parseCreds(conn.apiKey);
  const k = conn.providerId ?? c.clientId;
  const mem = latest.get(k);
  if (mem && mem.expiresAt > c.expiresAt) c = mem;
  if (c.expiresAt - Date.now() > 120_000) return c;
  if (!c.refreshToken) throw new ProviderError('ChatGPT: sign-in expired. Press “Continue with ChatGPT” again.', 401);
  let job = refreshing.get(k);
  if (!job) {
    const cur = c;
    job = (async () => {
      const tok = await tokenRequest({ grant_type: 'refresh_token', client_id: cur.clientId, refresh_token: cur.refreshToken!, resource: RESOURCE });
      const next: ChatgptCreds = { ...cur, accessToken: tok.access_token, refreshToken: tok.refresh_token ?? cur.refreshToken, expiresAt: Date.now() + Number(tok.expires_in ?? 3600) * 1000 };
      latest.set(k, next);
      await saveCreds(conn.providerId, next);
      return next;
    })().finally(() => refreshing.delete(k));
    refreshing.set(k, job);
  }
  return job;
}

/** History as Responses API input. Tool calls from other providers are kept as plain text notes. */
export function toResponsesInput(msgs: NormMessage[]): any[] {
  const out: any[] = [];
  for (const m of msgs) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.parts.map((p) => p.type === 'text' ? { type: 'input_text', text: p.text } : { type: 'input_image', image_url: `data:${p.mime};base64,${p.data}` }) });
    } else if (m.role === 'assistant') {
      const text = [m.text, ...m.toolCalls.map((c) => `[used tool ${c.name}]`)].filter(Boolean).join('\n');
      if (text) out.push({ role: 'assistant', content: [{ type: 'output_text', text }] });
    } else {
      out.push({ role: 'user', content: [{ type: 'input_text', text: `[result of tool ${m.name}]\n${m.content.slice(0, 20_000)}` }] });
    }
  }
  return out;
}

const USAGE_CODES: Record<string, number> = {
  subscription_sharing_usage_limit_exceeded: 429,
  subscription_sharing_usage_unavailable: 429,
  subscription_sharing_invalid_user: 401,
  subscription_sharing_user_not_eligible: 403,
};

function failure(err: any): ProviderError {
  const code = err?.code ?? err?.type ?? 'error';
  const status = USAGE_CODES[code] ?? (/rate|limit/i.test(code) ? 429 : 400);
  const human = code === 'subscription_sharing_user_not_eligible' ? 'this ChatGPT account cannot share its plan (needs Plus or Pro)'
    : code === 'subscription_sharing_usage_limit_exceeded' ? 'ChatGPT plan limit reached for now (or the weekly cap you set for this app)'
    : err?.message ?? code;
  return new ProviderError(`ChatGPT: HTTP ${status} ${human}`, status, status === 429);
}

/**
 * Plain chat through the person's ChatGPT plan. The preview only accepts function tools in a special
 * grouped format and has no hosted tools, so this route sends no tools: web search, files and agents use
 * the other providers.
 */
export const chatgptAdapter: ProviderAdapter = {
  kind: 'chatgpt',
  async listModels(conn, signal) {
    const c = await freshCreds(conn);
    const res = await fetch(`${config.chatgptApiBase}/models`, { headers: { authorization: `Bearer ${c.accessToken}` }, signal });
    if (!res.ok) throw await httpFail(res, 'ChatGPT');
    const j: any = await res.json();
    const rows: any[] = j.data ?? j.models ?? [];
    return rows.filter((m) => !m.visibility || m.visibility === 'list').map((m) => ({ id: String(m.slug ?? m.id), label: m.display_name, vision: true }));
  },
  async *stream(conn, req: ChatRequest): AsyncGenerator<StreamEvent> {
    const c = await freshCreds(conn);
    const body: any = { model: req.model, input: toResponsesInput(req.messages), store: false, stream: true };
    if (req.system) body.instructions = req.system;
    const res = await fetch(`${config.chatgptApiBase}/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${c.accessToken}` }, body: JSON.stringify(body), signal: req.signal,
    });
    if (!res.ok) {
      const t = await res.text();
      const j = safeJson(t);
      if (j?.error?.code) throw failure(j.error);
      throw new ProviderError(`ChatGPT: HTTP ${res.status} ${(j?.error?.message ?? t).slice(0, 300)}`, res.status, res.status === 429 || res.status >= 500);
    }
    let input = 0, output = 0, completed = false;
    for await (const ev of readSSE(res)) {
      const d = safeJson(ev.data);
      if (!d) continue;
      const type = d.type ?? ev.event;
      if (type === 'response.output_text.delta' && d.delta) yield { type: 'text', delta: d.delta };
      else if (type === 'response.completed') {
        completed = true;
        input = d.response?.usage?.input_tokens ?? 0; output = d.response?.usage?.output_tokens ?? 0;
      } else if (type === 'response.failed') throw failure(d.response?.error);
      else if (type === 'response.incomplete') { completed = true; }
      else if (type === 'error') throw failure(d.error ?? d);
    }
    if (!completed) throw new ProviderError('ChatGPT: the reply stopped before it finished', 502, true);
    yield { type: 'usage', input, output };
    yield { type: 'done', stopReason: 'stop' };
  },
};
