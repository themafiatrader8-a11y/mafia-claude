import { one, q } from '../db/pool.js';

export type SubStatus = 'created' | 'pending' | 'active' | 'past_due' | 'paused' | 'cancelled' | 'expired';
export type Provider = 'razorpay' | 'google_play';

export interface SubRow {
  id: string; user_id: string; provider: Provider; external_id: string; status: SubStatus; gateway_status: string | null;
  mode: 'test' | 'live'; amount_inr: number; current_period_end: Date | null; cancel_at_period_end: boolean; pay_url: string | null;
  last_event_at: Date | null; created_at: Date; updated_at: Date;
}

/**
 * Does this subscription give access right now? Active, or already paid up to a period end that is still ahead
 * (cancelled at cycle end, or a renewal that is being retried).
 */
export function entitled(s: Pick<SubRow, 'status' | 'current_period_end'> | null | undefined, now = new Date()): boolean {
  if (!s) return false;
  if (s.status === 'active') return true;
  if ((s.status === 'cancelled' || s.status === 'past_due') && s.current_period_end && s.current_period_end > now) return true;
  return false;
}

/** The user's most relevant subscription: an entitled one first, otherwise the newest. */
export async function currentSubscription(userId: string): Promise<SubRow | undefined> {
  const rows = await q<SubRow>('SELECT * FROM subscriptions WHERE user_id=$1 ORDER BY updated_at DESC LIMIT 20', [userId]);
  return rows.find((r) => entitled(r)) ?? rows[0];
}

export async function findSub(provider: Provider, externalId: string): Promise<SubRow | undefined> {
  return one<SubRow>('SELECT * FROM subscriptions WHERE provider=$1 AND external_id=$2', [provider, externalId]);
}

export interface SubUpdate {
  status: SubStatus; gatewayStatus?: string | null; periodEnd?: Date | null; cancelAtPeriodEnd?: boolean; payUrl?: string | null; eventAt?: Date | null;
}

export async function insertSub(userId: string, provider: Provider, externalId: string, mode: 'test' | 'live', amountInr: number, u: SubUpdate): Promise<SubRow> {
  return (await one<SubRow>(`INSERT INTO subscriptions(user_id, provider, external_id, mode, amount_inr, status, gateway_status, current_period_end, cancel_at_period_end, pay_url, last_event_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [userId, provider, externalId, mode, amountInr, u.status, u.gatewayStatus ?? null, u.periodEnd ?? null, u.cancelAtPeriodEnd ?? false, u.payUrl ?? null, u.eventAt ?? null]))!;
}

/**
 * Apply a status update. With eventAt, an older event than one already applied is ignored (webhooks can arrive out of order).
 * Returns false when it was ignored.
 */
export async function updateSub(id: string, u: SubUpdate): Promise<boolean> {
  const r = await q(`UPDATE subscriptions SET status=$2, gateway_status=COALESCE($3, gateway_status), current_period_end=COALESCE($4, current_period_end),
      cancel_at_period_end=COALESCE($5, cancel_at_period_end), pay_url=COALESCE($6, pay_url),
      last_event_at=CASE WHEN $7::timestamptz IS NULL THEN last_event_at ELSE GREATEST(COALESCE(last_event_at, $7::timestamptz), $7::timestamptz) END, updated_at=now()
    WHERE id=$1 AND ($7::timestamptz IS NULL OR last_event_at IS NULL OR last_event_at <= $7::timestamptz) RETURNING id`,
    [id, u.status, u.gatewayStatus ?? null, u.periodEnd ?? null, u.cancelAtPeriodEnd ?? null, u.payUrl ?? null, u.eventAt ?? null]);
  return r.length > 0;
}

/** Records a webhook event id. Returns false if it was already seen (a duplicate delivery). */
export async function firstTimeEvent(provider: Provider, eventId: string): Promise<boolean> {
  const r = await q('INSERT INTO billing_events(provider, event_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING event_id', [provider, eventId]);
  return r.length > 0;
}

export async function kvGet(key: string): Promise<string | undefined> {
  return (await one<{ value: string }>('SELECT value FROM billing_kv WHERE key=$1', [key]))?.value;
}
export async function kvSet(key: string, value: string): Promise<void> {
  await q('INSERT INTO billing_kv(key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [key, value]);
}

export function publicSub(s: SubRow | undefined) {
  if (!s) return null;
  return {
    id: s.id, provider: s.provider, status: s.status, gatewayStatus: s.gateway_status, mode: s.mode, amountInr: s.amount_inr,
    currentPeriodEnd: s.current_period_end, cancelAtPeriodEnd: s.cancel_at_period_end, payUrl: s.status === 'created' || s.status === 'pending' ? s.pay_url : null,
    entitled: entitled(s), updatedAt: s.updated_at,
  };
}
