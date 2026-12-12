import crypto from 'node:crypto';
import { HttpError } from '../lib/http.js';
import { playCfg, priceInr, type PlayCfg } from './config.js';
import { findSub, firstTimeEvent, insertSub, updateSub, type SubRow, type SubStatus } from './store.js';
import type { WebhookResult } from './razorpay.js';

/**
 * Google Play Billing (only for a build of the app distributed through Google Play). The phone buys the subscription
 * with Play Billing and gives the server the purchase token; the server checks it with the Google Play Developer API
 * (purchases.subscriptionsv2.get), which is the source of truth, and acknowledges new purchases (Play refunds
 * purchases that are not acknowledged within 3 days). Renewals/cancellations arrive as Real-time developer
 * notifications (Pub/Sub push), and each one is re-checked with the API, so a forged notification cannot grant access.
 */

/** Ties a Play purchase to a MAFIA CLAUDE account without sending the raw user id to Google. */
export function playAccountId(userId: string): string {
  return crypto.createHash('sha256').update('mafia-claude:' + userId).digest('hex');
}

export function mapPlayState(state: string): SubStatus {
  switch (state) {
    case 'SUBSCRIPTION_STATE_ACTIVE': return 'active';
    case 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD': case 'SUBSCRIPTION_STATE_ON_HOLD': return 'past_due';
    case 'SUBSCRIPTION_STATE_PAUSED': return 'paused';
    case 'SUBSCRIPTION_STATE_CANCELED': return 'cancelled';
    case 'SUBSCRIPTION_STATE_EXPIRED': case 'SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED': return 'expired';
    default: return 'pending';
  }
}

let cachedToken: { key: string; token: string; exp: number } | null = null;

async function accessToken(cfg: PlayCfg): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const key = cfg.serviceAccount.client_email + cfg.tokenUrl;
  if (cachedToken && cachedToken.key === key && cachedToken.exp - 60 > now) return cachedToken.token;
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: cfg.serviceAccount.client_email, scope: 'https://www.googleapis.com/auth/androidpublisher', aud: cfg.tokenUrl, iat: now, exp: now + 3600,
  })}`;
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(cfg.serviceAccount.private_key).toString('base64url');
  const res = await fetch(cfg.tokenUrl, {
    method: 'POST', signal: AbortSignal.timeout(20_000), headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }),
  }).catch(() => null);
  const json: any = res ? await res.json().catch(() => ({})) : {};
  if (!res?.ok || !json.access_token) throw new HttpError(502, 'Google Play: service account sign-in failed. Check GOOGLE_PLAY_SERVICE_ACCOUNT_JSON.', 'gateway_error');
  cachedToken = { key, token: json.access_token, exp: now + Number(json.expires_in ?? 3600) };
  return json.access_token;
}

async function play(cfg: PlayCfg, method: string, path: string, body?: unknown): Promise<any> {
  const token = await accessToken(cfg);
  const res = await fetch(`${cfg.apiBase}/androidpublisher/v3/applications/${encodeURIComponent(cfg.packageName)}${path}`, {
    method, signal: AbortSignal.timeout(20_000),
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).catch(() => null);
  if (!res) throw new HttpError(502, 'Could not reach Google Play. Try again in a minute.', 'gateway_unreachable');
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(res.status === 404 || res.status === 400 ? 400 : 502, `Google Play: ${json?.error?.message ?? `error ${res.status}`}`, 'gateway_error');
  return json;
}

function fromPurchase(p: any) {
  const item = (p?.lineItems ?? [])[0] ?? {};
  const exp = item.expiryTime ? new Date(item.expiryTime) : null;
  return {
    productId: String(item.productId ?? ''),
    update: {
      status: mapPlayState(String(p?.subscriptionState ?? '')), gatewayStatus: String(p?.subscriptionState ?? ''),
      periodEnd: exp && !Number.isNaN(+exp) ? exp : null,
      cancelAtPeriodEnd: item.autoRenewingPlan ? item.autoRenewingPlan.autoRenewEnabled === false : undefined,
    },
    mode: (p?.testPurchase ? 'test' : 'live') as 'test' | 'live',
    accountId: p?.externalAccountIdentifiers?.obfuscatedExternalAccountId as string | undefined,
    linked: p?.linkedPurchaseToken as string | undefined,
    needsAck: p?.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING',
  };
}

function needCfg(): PlayCfg {
  const cfg = playCfg();
  if (!cfg) throw new HttpError(503, 'Google Play billing is not set up on this server (GOOGLE_PLAY_* env vars missing).', 'billing_not_configured');
  return cfg;
}

async function fetchPurchase(cfg: PlayCfg, token: string) {
  return play(cfg, 'GET', `/purchases/subscriptionsv2/tokens/${encodeURIComponent(token)}`);
}

async function acknowledge(cfg: PlayCfg, productId: string, token: string): Promise<void> {
  await play(cfg, 'POST', `/purchases/subscriptions/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(token)}:acknowledge`, {});
}

/** POST /api/billing/google-play/verify: the app sends the purchase token right after a Play purchase. */
export async function verifyPlayPurchase(userId: string, purchaseToken: string): Promise<SubRow> {
  const cfg = needCfg();
  const p = fromPurchase(await fetchPurchase(cfg, purchaseToken));
  if (p.productId !== cfg.productId) throw new HttpError(400, 'This purchase is not the MAFIA CLAUDE subscription.', 'wrong_product');
  if (p.accountId && p.accountId !== playAccountId(userId)) throw new HttpError(403, 'This purchase belongs to another MAFIA CLAUDE account.', 'wrong_account');
  const existing = await findSub('google_play', purchaseToken);
  if (existing && existing.user_id !== userId) throw new HttpError(403, 'This purchase belongs to another MAFIA CLAUDE account.', 'wrong_account');
  if (p.needsAck && (p.update.status === 'active' || p.update.status === 'past_due')) await acknowledge(cfg, p.productId, purchaseToken);
  await supersede(p.linked);
  if (existing) { await updateSub(existing.id, p.update); return (await findSub('google_play', purchaseToken))!; }
  return insertSub(userId, 'google_play', purchaseToken, p.mode, priceInr(), p.update);
}

/** An upgrade/re-subscribe gives a new token that links the old one: the old row stops counting. */
async function supersede(linked: string | undefined): Promise<SubRow | undefined> {
  if (!linked) return undefined;
  const old = await findSub('google_play', linked);
  if (old) await updateSub(old.id, { status: 'expired', gatewayStatus: 'SUPERSEDED' });
  return old;
}

export async function refreshPlay(sub: SubRow): Promise<void> {
  const cfg = needCfg();
  await updateSub(sub.id, fromPurchase(await fetchPurchase(cfg, sub.external_id)).update);
}

/** Where the user cancels a Play subscription (apps cannot cancel it for them from the phone side). */
export function playManageUrl(): string | null {
  const cfg = playCfg();
  return cfg ? `https://play.google.com/store/account/subscriptions?sku=${encodeURIComponent(cfg.productId)}&package=${encodeURIComponent(cfg.packageName)}` : null;
}

function sameSecret(a: string, b: string): boolean {
  const x = crypto.createHash('sha256').update(a).digest(), y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
}

/** POST /api/billing/webhooks/google-play?token=…: Pub/Sub push of a Real-time developer notification. */
export async function handlePlayRtdn(body: any, token: string | undefined): Promise<WebhookResult> {
  const cfg = playCfg();
  if (!cfg?.rtdnToken) return { status: 503, body: { error: 'Google Play notifications not configured' } };
  if (!token || !sameSecret(token, cfg.rtdnToken)) return { status: 403, body: { error: 'Bad token' } };
  const msg = body?.message;
  let data: any;
  try { data = JSON.parse(Buffer.from(String(msg?.data ?? ''), 'base64').toString('utf8')); } catch { return { status: 204, body: {} }; }
  if (data?.packageName && data.packageName !== cfg.packageName) return { status: 204, body: {} };
  const n = data?.subscriptionNotification;
  if (!n?.purchaseToken) return { status: 204, body: {} }; // test / one-time product notifications
  const id = String(msg?.messageId ?? msg?.message_id ?? '');
  if (id && !(await firstTimeEvent('google_play', id))) return { status: 204, body: {} };
  let sub = await findSub('google_play', n.purchaseToken);
  const p = fromPurchase(await fetchPurchase(cfg, n.purchaseToken)); // re-check: never trust the notification body alone
  if (!sub) {
    const old = await supersede(p.linked);
    if (!old) return { status: 204, body: {} }; // a purchase this server never verified: the app will send it
    sub = await insertSub(old.user_id, 'google_play', n.purchaseToken, p.mode, priceInr(), p.update);
  }
  if (p.needsAck && (p.update.status === 'active' || p.update.status === 'past_due')) await acknowledge(cfg, p.productId, n.purchaseToken).catch(() => {});
  await updateSub(sub.id, p.update); // the API answer is the current state, so ordering of notifications does not matter
  return { status: 204, body: {} };
}
