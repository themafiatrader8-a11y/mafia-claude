import crypto from 'node:crypto';
import { HttpError } from '../lib/http.js';
import { priceInr, razorpayCfg, type RazorpayCfg } from './config.js';
import { findSub, firstTimeEvent, insertSub, kvGet, kvSet, updateSub, type SubRow, type SubStatus } from './store.js';

/**
 * Razorpay Subscriptions (UPI AutoPay, also cards/netbanking mandates). The customer approves the mandate on
 * Razorpay's own hosted page (short_url), so this app never sees or stores any UPI/card details.
 */

export function mapStatus(s: string): SubStatus {
  switch (s) {
    case 'created': return 'created';
    case 'authenticated': return 'pending'; // mandate approved, first charge not yet done
    case 'active': return 'active';
    case 'pending': case 'halted': return 'past_due'; // renewal charge failed / retries exhausted
    case 'paused': return 'paused';
    case 'cancelled': return 'cancelled';
    case 'completed': case 'expired': return 'expired';
    default: return 'pending';
  }
}

/** Constant-time check of X-Razorpay-Signature: HMAC-SHA256 of the raw request body with the webhook secret. */
export function verifyWebhookSignature(rawBody: Buffer | string, signature: string | undefined, secret: string): boolean {
  if (!signature || !secret) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'utf8'), b = Buffer.from(signature.trim(), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function rzp(cfg: RazorpayCfg, method: string, path: string, body?: unknown): Promise<any> {
  let res: Response;
  try {
    res = await fetch(cfg.apiBase + path, {
      method, signal: AbortSignal.timeout(20_000),
      headers: { authorization: 'Basic ' + Buffer.from(`${cfg.keyId}:${cfg.keySecret}`).toString('base64'), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch { throw new HttpError(502, 'Could not reach Razorpay. Try again in a minute.', 'gateway_unreachable'); }
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = json?.error?.description ?? `Razorpay error ${res.status}`;
    throw new HttpError(res.status === 401 ? 502 : 400, `Razorpay: ${msg}`, 'gateway_error');
  }
  return json;
}

/** The ₹159/month plan: RAZORPAY_PLAN_ID if set, otherwise created once per mode+price and remembered. */
export async function ensurePlan(cfg: RazorpayCfg): Promise<string> {
  if (cfg.planId) return cfg.planId;
  const price = priceInr();
  const key = `razorpay_plan:${cfg.mode}:${cfg.keyId}:${price}`;
  const saved = await kvGet(key);
  if (saved) return saved;
  const plan = await rzp(cfg, 'POST', '/plans', {
    period: 'monthly', interval: 1,
    item: { name: 'MAFIA CLAUDE monthly', amount: price * 100, currency: 'INR', description: `MAFIA CLAUDE subscription, ₹${price} per month` },
    notes: { app: 'mafia-claude' },
  });
  await kvSet(key, plan.id);
  return plan.id;
}

function fromEntity(e: any) {
  const end = e?.current_end ?? e?.charge_at ?? e?.end_at;
  return {
    status: mapStatus(String(e?.status ?? '')), gatewayStatus: String(e?.status ?? ''),
    periodEnd: typeof end === 'number' && end > 0 ? new Date(end * 1000) : null,
    payUrl: e?.short_url ?? null,
  };
}

function needCfg(): RazorpayCfg {
  const cfg = razorpayCfg();
  if (!cfg) throw new HttpError(503, 'UPI payments are not set up on this server yet (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET missing).', 'billing_not_configured');
  return cfg;
}

/** Starts (or resumes) checkout: returns the Razorpay page where the user approves UPI AutoPay for ₹159/month. */
export async function startRazorpay(userId: string, existing: SubRow | undefined): Promise<SubRow> {
  const cfg = needCfg();
  if (existing && existing.provider === 'razorpay' && existing.mode === cfg.mode && existing.status === 'created' && existing.pay_url) return existing;
  const planId = await ensurePlan(cfg);
  const s = await rzp(cfg, 'POST', '/subscriptions', {
    plan_id: planId, total_count: 120, quantity: 1, customer_notify: true,
    notes: { user_id: userId, app: 'mafia-claude' },
  });
  return insertSub(userId, 'razorpay', s.id, cfg.mode, priceInr(), fromEntity(s));
}

/** Pulls the latest status from Razorpay (used by "Refresh status" and after returning from the payment page). */
export async function refreshRazorpay(sub: SubRow): Promise<void> {
  const cfg = needCfg();
  const s = await rzp(cfg, 'GET', `/subscriptions/${encodeURIComponent(sub.external_id)}`);
  await updateSub(sub.id, fromEntity(s));
}

export async function cancelRazorpay(sub: SubRow, atCycleEnd: boolean): Promise<void> {
  const cfg = needCfg();
  const s = await rzp(cfg, 'POST', `/subscriptions/${encodeURIComponent(sub.external_id)}/cancel`, { cancel_at_cycle_end: atCycleEnd ? 1 : 0 });
  const u = fromEntity(s);
  // With cancel at cycle end Razorpay keeps the subscription "active" until the period is over.
  await updateSub(sub.id, { ...u, cancelAtPeriodEnd: atCycleEnd && u.status === 'active' ? true : atCycleEnd ? undefined : false });
}

export type WebhookResult = { status: number; body: Record<string, unknown> };

/** Handles POST /api/billing/webhooks/razorpay. Only signed events are trusted; unknown subscriptions are ignored. */
export async function handleRazorpayWebhook(rawBody: Buffer | undefined, signature: string | undefined, eventId: string | undefined): Promise<WebhookResult> {
  const cfg = razorpayCfg();
  if (!cfg?.webhookSecret) return { status: 503, body: { error: 'Webhook secret not configured' } };
  if (!rawBody || !verifyWebhookSignature(rawBody, signature, cfg.webhookSecret)) return { status: 400, body: { error: 'Invalid signature' } };
  let ev: any;
  try { ev = JSON.parse(rawBody.toString('utf8')); } catch { return { status: 400, body: { error: 'Bad JSON' } }; }
  const event = String(ev?.event ?? '');
  if (!event.startsWith('subscription.')) return { status: 200, body: { ok: true, ignored: event || 'unknown' } };
  if (eventId && !(await firstTimeEvent('razorpay', eventId))) return { status: 200, body: { ok: true, duplicate: true } };
  const ent = ev?.payload?.subscription?.entity;
  if (!ent?.id) return { status: 200, body: { ok: true, ignored: 'no subscription' } };
  const sub = await findSub('razorpay', String(ent.id));
  // Only subscriptions this server created (and so already tied to a user) are updated.
  if (!sub) return { status: 200, body: { ok: true, ignored: 'unknown subscription' } };
  const eventAt = typeof ev.created_at === 'number' ? new Date(ev.created_at * 1000) : null;
  const u = fromEntity(ent);
  const applied = await updateSub(sub.id, { ...u, cancelAtPeriodEnd: event === 'subscription.cancelled' ? false : undefined, eventAt });
  return { status: 200, body: { ok: true, applied } };
}
