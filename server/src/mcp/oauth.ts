/**
 * MCP OAuth sign-in (OAuth 2.1 + PKCE), the way Claude's connector directory does it.
 *
 * The official MCP SDK does the protocol work (protected-resource discovery, authorization
 * server metadata, dynamic client registration, PKCE, token exchange and refresh). This file
 * supplies the storage: everything (client registration, tokens, PKCE verifier, discovery
 * state) is kept per connector, encrypted with the server's MASTER_KEY.
 *
 * Flow:
 *   1. startSignIn() → URL of the service's own sign-in page (state is random, single use, 15 min).
 *   2. The service redirects to GET /api/mcp/oauth/callback?code&state.
 *      - same browser as the app (session cookie present and it is the owner) → finished at once;
 *      - another browser (the Android app opens sign-in in Chrome, which has no app cookie)
 *        → the code is parked encrypted and the app finishes it with the owner's session.
 *   3. finishSignIn() exchanges the code; the SDK refreshes tokens on its own when they expire.
 */
import type { Request } from 'express';
import { auth, type OAuthClientProvider, type OAuthDiscoveryState } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { config } from '../config.js';
import { one, q } from '../db/pool.js';
import { decryptSecret, encryptSecret, randomToken, sha256 } from '../lib/crypto.js';
import { assertPublicUrl } from '../lib/netguard.js';

export const CALLBACK_PATH = '/api/mcp/oauth/callback';
const STATE_TTL_MIN = 15;

export interface OAuthBlob {
  redirectUrl?: string;
  /** Pre-registered client (services without dynamic registration, e.g. Google, Asana, Box). */
  staticClient?: { client_id: string; client_secret?: string };
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens & { obtained_at?: number };
  codeVerifier?: string;
  discovery?: OAuthDiscoveryState;
  pendingCode?: string;
}

export interface OAuthRow { id: string; user_id: string; url: string; auth_type?: string; oauth_enc?: string | null }

export function readBlob(row: OAuthRow): OAuthBlob {
  try { return row.oauth_enc ? JSON.parse(decryptSecret(row.oauth_enc) ?? '{}') : {}; } catch { return {}; }
}
async function writeBlob(id: string, blob: OAuthBlob): Promise<void> {
  await q('UPDATE mcp_servers SET oauth_enc=$2 WHERE id=$1', [id, encryptSecret(JSON.stringify(blob))]);
}

/** The public address of this server, for the OAuth redirect. */
export function publicBase(req?: Request): string {
  const env = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
  if (env) return env.replace(/\/+$/, '');
  if (req) return `${req.protocol}://${req.get('host')}`;
  return `http://localhost:${config.port}`;
}
export function redirectUrlFor(req?: Request): string { return publicBase(req) + CALLBACK_PATH; }

/** fetch for every OAuth / MCP request: blocks private addresses (SSRF) on each redirect hop. */
export const guardedFetch = async (input: string | URL | Request | globalThis.Request, init?: RequestInit): Promise<Response> => {
  let url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as globalThis.Request).url;
  for (let hop = 0; hop < 5; hop++) {
    await assertPublicUrl(url);
    const res = await fetch(url, { ...init, redirect: 'manual' });
    const loc = res.headers.get('location');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (res.status >= 300 && res.status < 400 && loc && (method === 'GET' || method === 'HEAD')) { url = new URL(loc, url).toString(); continue; }
    return res;
  }
  throw new Error('Too many redirects');
};

const isGoogle = (u: URL) => /(^|\.)google\.com$/i.test(u.hostname);

/** OAuthClientProvider backed by the encrypted per-connector blob. */
export class DbOAuthProvider implements OAuthClientProvider {
  authorizationUrl?: URL;
  constructor(private row: OAuthRow, public blob: OAuthBlob, private stateValue?: string) {}

  get redirectUrl() { return this.blob.redirectUrl; }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'MAFIA CLAUDE',
      redirect_uris: this.blob.redirectUrl ? [this.blob.redirectUrl] : [],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: this.blob.staticClient?.client_secret ? 'client_secret_post' : 'none',
    };
  }
  state() { return this.stateValue ?? randomToken(24); }
  private save() { return writeBlob(this.row.id, this.blob); }

  clientInformation() {
    if (this.blob.staticClient) return this.blob.staticClient;
    return this.blob.client;
  }
  async saveClientInformation(info: OAuthClientInformationMixed) { this.blob.client = info; await this.save(); }
  tokens() { return this.blob.tokens; }
  async saveTokens(tokens: OAuthTokens) { this.blob.tokens = { ...tokens, obtained_at: Date.now() }; await this.save(); }
  redirectToAuthorization(url: URL) {
    // Google only issues a refresh token (no hourly re-login) with these two parameters.
    if (isGoogle(url)) { url.searchParams.set('access_type', 'offline'); url.searchParams.set('prompt', 'consent'); }
    this.authorizationUrl = url;
  }
  async saveCodeVerifier(v: string) { this.blob.codeVerifier = v; await this.save(); }
  codeVerifier() {
    if (!this.blob.codeVerifier) throw new Error('Sign-in expired. Tap Connect again.');
    return this.blob.codeVerifier;
  }
  async saveDiscoveryState(s: OAuthDiscoveryState) { this.blob.discovery = s; await this.save(); }
  discoveryState() { return this.blob.discovery; }
  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    if (scope === 'all' || scope === 'client') delete this.blob.client;
    if (scope === 'all' || scope === 'tokens') delete this.blob.tokens;
    if (scope === 'all' || scope === 'verifier') delete this.blob.codeVerifier;
    if (scope === 'all' || scope === 'discovery') delete this.blob.discovery;
    await this.save();
  }
}

export function hasTokens(row: OAuthRow): boolean { return !!readBlob(row).tokens?.access_token; }
export function hasPendingCode(row: OAuthRow): boolean { return !!readBlob(row).pendingCode; }
export function hasStaticClient(row: OAuthRow): boolean { return !!readBlob(row).staticClient; }

/** Saves a pre-registered client ID / secret (null clears it and goes back to dynamic registration). */
export async function setStaticClient(row: OAuthRow, client: { client_id: string; client_secret?: string } | null): Promise<void> {
  const blob = readBlob(row);
  if (client) blob.staticClient = client; else delete blob.staticClient;
  delete blob.client; delete blob.tokens; delete blob.codeVerifier;
  await writeBlob(row.id, blob);
}

/**
 * Step 1. Returns { url } to send the user to, or { authorized: true } when no sign-in was needed
 * (e.g. a refresh token still works).
 */
export async function startSignIn(row: OAuthRow, redirectUrl: string): Promise<{ url?: string; authorized?: boolean }> {
  const blob = readBlob(row);
  // A new redirect address (other domain) makes an old dynamic registration useless.
  if (blob.redirectUrl !== redirectUrl) delete blob.client;
  blob.redirectUrl = redirectUrl;
  delete blob.tokens; delete blob.codeVerifier; delete blob.pendingCode;
  await writeBlob(row.id, blob);
  const state = randomToken(32);
  await q(`UPDATE mcp_servers SET oauth_state_hash=$2, oauth_state_expires=now() + interval '${STATE_TTL_MIN} minutes' WHERE id=$1`, [row.id, sha256(state)]);
  const provider = new DbOAuthProvider(row, blob, state);
  const r = await auth(provider, { serverUrl: row.url, fetchFn: guardedFetch });
  if (r === 'AUTHORIZED') return { authorized: true };
  if (!provider.authorizationUrl) throw new Error('The service did not return a sign-in page');
  return { url: provider.authorizationUrl.toString() };
}

/** Finds the connector a callback belongs to; the state is single use. */
export async function rowForState<T extends OAuthRow>(state: string): Promise<T | null> {
  if (!state || state.length > 200) return null;
  return (await one<T>(`UPDATE mcp_servers SET oauth_state_hash=NULL WHERE oauth_state_hash=$1 AND oauth_state_expires > now() RETURNING *`, [sha256(state)])) ?? null;
}

/** Keeps the code (encrypted) until the owner finishes from the app. */
export async function parkCode(row: OAuthRow, code: string): Promise<void> {
  const blob = readBlob(row);
  blob.pendingCode = code;
  await writeBlob(row.id, blob);
}

/** Step 3: exchange the code (given, or parked) for tokens. */
export async function finishSignIn(row: OAuthRow, code?: string): Promise<void> {
  const blob = readBlob(row);
  const authorizationCode = code ?? blob.pendingCode;
  if (!authorizationCode) throw new Error('No sign-in is waiting. Tap Connect to sign in.');
  delete blob.pendingCode;
  await writeBlob(row.id, blob);
  const provider = new DbOAuthProvider(row, blob);
  const r = await auth(provider, { serverUrl: row.url, authorizationCode, fetchFn: guardedFetch });
  if (r !== 'AUTHORIZED') throw new Error('The service did not accept the sign-in');
}

export async function signOut(row: OAuthRow): Promise<void> {
  const blob = readBlob(row);
  delete blob.tokens; delete blob.codeVerifier; delete blob.pendingCode;
  await writeBlob(row.id, blob);
}
