import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { pool } from '../src/db/pool.js';
import { Client, startApp } from './helpers.js';
import { mapStatus, verifyWebhookSignature } from '../src/billing/razorpay.js';
import { entitled } from '../src/billing/store.js';
import { mapPlayState, playAccountId } from '../src/billing/googleplay.js';

/** A fake Razorpay API (test mode) and a fake Google OAuth + Play Developer API, both on localhost. */
function startMockGateways() {
  const subs = new Map<string, any>();
  const plays = new Map<string, any>();
  const calls: { method: string; path: string; body: any; auth?: string }[] = [];
  let n = 0;
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    let body: any = raw; try { body = JSON.parse(raw); } catch { /* form */ }
    const path = req.url!.split('?')[0];
    calls.push({ method: req.method!, path, body, auth: req.headers.authorization });
    const send = (code: number, j: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
    if (path.startsWith('/rzp/')) {
      if (req.headers.authorization !== 'Basic ' + Buffer.from('rzp_test_abc:secret_xyz').toString('base64')) return send(401, { error: { description: 'Authentication failed' } });
      if (req.method === 'POST' && path === '/rzp/plans') return send(200, { id: 'plan_TEST1', item: body.item, period: body.period, interval: body.interval });
      if (req.method === 'POST' && path === '/rzp/subscriptions') {
        const id = `sub_T${++n}`;
        const s = { id, status: 'created', plan_id: body.plan_id, notes: body.notes, short_url: `https://rzp.io/i/${id}`, current_end: null, charge_at: null };
        subs.set(id, s); return send(200, s);
      }
      const m = path.match(/^\/rzp\/subscriptions\/([^/]+)(\/cancel)?$/);
      if (m && subs.has(m[1])) {
        const s = subs.get(m[1]);
        if (m[2]) { if (!body.cancel_at_cycle_end) s.status = 'cancelled'; return send(200, s); }
        return send(200, s);
      }
      return send(404, { error: { description: 'not found' } });
    }
    if (path === '/google/token') {
      const p = new URLSearchParams(raw);
      const [h, c, sig] = String(p.get('assertion')).split('.');
      const ok = crypto.createVerify('RSA-SHA256').update(`${h}.${c}`).verify(keys.publicKey, Buffer.from(sig, 'base64url'));
      return ok ? send(200, { access_token: 'ya29.test', expires_in: 3600 }) : send(401, { error: 'invalid_grant' });
    }
    if (path.startsWith('/androidpublisher/')) {
      if (req.headers.authorization !== 'Bearer ya29.test') return send(401, { error: { message: 'unauthorized' } });
      const g = path.match(/subscriptionsv2\/tokens\/([^/]+)$/);
      if (g) { const p = plays.get(decodeURIComponent(g[1])); return p ? send(200, p) : send(404, { error: { message: 'Purchase not found' } }); }
      const a = path.match(/subscriptions\/[^/]+\/tokens\/([^/:]+):acknowledge$/);
      if (a) { const p = plays.get(decodeURIComponent(a[1])); if (p) p.acknowledgementState = 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED'; return send(200, {}); }
    }
    send(404, {});
  });
  return new Promise<{ base: string; subs: typeof subs; plays: typeof plays; calls: typeof calls; close: () => Promise<void> }>((resolve) => {
    server.listen(0, () => resolve({ base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, subs, plays, calls, close: () => new Promise((r) => server.close(() => r())) }));
  });
}

const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const WEBHOOK_SECRET = 'whsec_test_123';
const sign = (raw: string, secret = WEBHOOK_SECRET) => crypto.createHmac('sha256', secret).update(raw).digest('hex');

let app: Awaited<ReturnType<typeof startApp>>;
let gw: Awaited<ReturnType<typeof startMockGateways>>;
let alice: Client, bob: Client;

async function hook(raw: string, sig: string | null, eventId?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (sig !== null) headers['x-razorpay-signature'] = sig;
  if (eventId) headers['x-razorpay-event-id'] = eventId;
  const r = await fetch(app.base + '/billing/webhooks/razorpay', { method: 'POST', headers, body: raw });
  return { status: r.status, body: await r.json() };
}
function event(sub: any, ev: string, createdAt: number) {
  return JSON.stringify({ entity: 'event', account_id: 'acc_x', event: ev, contains: ['subscription'], payload: { subscription: { entity: sub } }, created_at: createdAt });
}

beforeAll(async () => {
  gw = await startMockGateways();
  app = await startApp();
  await pool.query('TRUNCATE billing_events, billing_kv');
  alice = new Client(app.base); bob = new Client(app.base);
  expect((await alice.post('/auth/register', { email: 'pay-a@example.com', password: 'alice-password-123' })).status).toBe(201);
  expect((await bob.post('/auth/register', { email: 'pay-b@example.com', password: 'bob-password-1234' })).status).toBe(201);
});
afterAll(async () => {
  for (const k of Object.keys(process.env)) if (/^(RAZORPAY|GOOGLE_PLAY|GOOGLE_OAUTH)_/.test(k)) delete process.env[k];
  await app.close(); await gw.close(); await pool.end();
});

describe('billing helpers', () => {
  it('verifies Razorpay webhook signatures in constant time', () => {
    const raw = '{"a":1}';
    expect(verifyWebhookSignature(raw, sign(raw), WEBHOOK_SECRET)).toBe(true);
    expect(verifyWebhookSignature(raw, sign(raw, 'other'), WEBHOOK_SECRET)).toBe(false);
    expect(verifyWebhookSignature('{"a":2}', sign(raw), WEBHOOK_SECRET)).toBe(false);
    expect(verifyWebhookSignature(raw, 'short', WEBHOOK_SECRET)).toBe(false);
    expect(verifyWebhookSignature(raw, undefined, WEBHOOK_SECRET)).toBe(false);
    expect(verifyWebhookSignature(raw, sign(raw, ''), '')).toBe(false);
  });
  it('maps gateway states', () => {
    expect(mapStatus('authenticated')).toBe('pending');
    expect(mapStatus('halted')).toBe('past_due');
    expect(mapStatus('completed')).toBe('expired');
    expect(mapPlayState('SUBSCRIPTION_STATE_IN_GRACE_PERIOD')).toBe('past_due');
    expect(mapPlayState('SUBSCRIPTION_STATE_CANCELED')).toBe('cancelled');
  });
  it('entitlement: active, or paid-up period still ahead', () => {
    const later = new Date(Date.now() + 86400_000), before = new Date(Date.now() - 1000);
    expect(entitled({ status: 'active', current_period_end: null })).toBe(true);
    expect(entitled({ status: 'cancelled', current_period_end: later })).toBe(true);
    expect(entitled({ status: 'cancelled', current_period_end: before })).toBe(false);
    expect(entitled({ status: 'pending', current_period_end: later })).toBe(false);
    expect(entitled({ status: 'expired', current_period_end: later })).toBe(false);
  });
});

describe('UPI subscription (Razorpay, test mode)', () => {
  it('reports "not set up" without keys', async () => {
    const r = await alice.get('/billing');
    expect(r.body).toMatchObject({ priceInr: 159, methods: { upi: { available: false }, googlePlay: { available: false } }, subscription: null });
    expect((await alice.post('/billing/upi/subscribe')).status).toBe(503);
    expect((await hook('{}', sign('{}'))).status).toBe(503);
  });

  it('creates a ₹159/month plan once and a subscription with a UPI payment link', async () => {
    Object.assign(process.env, { RAZORPAY_KEY_ID: 'rzp_test_abc', RAZORPAY_KEY_SECRET: 'secret_xyz', RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET, RAZORPAY_API_BASE: gw.base + '/rzp' });
    const info = await alice.get('/billing');
    expect(info.body.methods.upi).toEqual({ available: true, mode: 'test', webhook: true });
    const r = await alice.post('/billing/upi/subscribe');
    expect(r.status).toBe(200);
    expect(r.body.payUrl).toBe('https://rzp.io/i/sub_T1');
    expect(r.body.subscription).toMatchObject({ provider: 'razorpay', status: 'created', mode: 'test', amountInr: 159, entitled: false });
    const plan = gw.calls.find((c) => c.path === '/rzp/plans')!;
    expect(plan.body).toMatchObject({ period: 'monthly', interval: 1, item: { amount: 15900, currency: 'INR' } });
    const sub = gw.calls.find((c) => c.path === '/rzp/subscriptions')!;
    expect(sub.body).toMatchObject({ plan_id: 'plan_TEST1', total_count: 120 });
    expect(sub.body.notes.user_id).toBeTruthy();
    // Tapping Pay again reuses the same unpaid checkout instead of creating more.
    expect((await alice.post('/billing/upi/subscribe')).body.payUrl).toBe('https://rzp.io/i/sub_T1');
    expect(gw.calls.filter((c) => c.path === '/rzp/subscriptions').length).toBe(1);
  });

  it('rejects unsigned or wrongly signed webhooks and leaves status unchanged', async () => {
    const s = { ...gw.subs.get('sub_T1'), status: 'active', current_end: Math.floor(Date.now() / 1000) + 30 * 86400 };
    const raw = event(s, 'subscription.activated', 1000);
    expect((await hook(raw, null)).status).toBe(400);
    expect((await hook(raw, sign(raw, 'wrong-secret'))).status).toBe(400);
    expect((await hook(raw.replace('"active"', '"active" '), sign(raw))).status).toBe(400);
    expect((await alice.get('/billing')).body.subscription.status).toBe('created');
  });

  it('activates on a signed webhook, ignores duplicates and older events, and links to Budget mode', async () => {
    const end = Math.floor(Date.now() / 1000) + 30 * 86400;
    const s = { ...gw.subs.get('sub_T1'), status: 'active', current_end: end };
    const raw = event(s, 'subscription.charged', 2000);
    const r = await hook(raw, sign(raw), 'evt_1');
    expect(r).toEqual({ status: 200, body: { ok: true, applied: true } });
    expect((await hook(raw, sign(raw), 'evt_1')).body).toMatchObject({ duplicate: true });
    // An older "authenticated" event arriving late must not move it back.
    const old = event({ ...s, status: 'authenticated' }, 'subscription.authenticated', 1500);
    expect((await hook(old, sign(old), 'evt_0')).body).toMatchObject({ applied: false });
    const me = (await alice.get('/billing')).body.subscription;
    expect(me).toMatchObject({ status: 'active', entitled: true, payUrl: null });
    expect(new Date(me.currentPeriodEnd).getTime()).toBe(end * 1000);
    const budget = (await alice.get('/providers/budget')).body;
    expect(budget.subscription).toMatchObject({ provider: 'razorpay', amountInr: 159 });
    expect((await bob.get('/providers/budget')).body.subscription).toBeNull();
    expect((await bob.get('/billing')).body.subscription).toBeNull();
    expect((await alice.post('/billing/upi/subscribe')).status).toBe(409);
  });

  it('ignores webhooks for subscriptions this server did not create', async () => {
    const raw = event({ id: 'sub_SOMEONE_ELSE', status: 'active' }, 'subscription.activated', 3000);
    expect((await hook(raw, sign(raw), 'evt_x')).body).toMatchObject({ ignored: 'unknown subscription' });
    expect((await bob.get('/billing')).body.subscription).toBeNull();
  });

  it('marks past_due on a failed renewal, then cancels at cycle end (access kept until then)', async () => {
    const s = gw.subs.get('sub_T1');
    const pend = event({ ...s, status: 'pending', current_end: Math.floor(Date.now() / 1000) + 86400 }, 'subscription.pending', 4000);
    await hook(pend, sign(pend), 'evt_2');
    expect((await alice.get('/billing')).body.subscription).toMatchObject({ status: 'past_due', entitled: true });
    const act = event({ ...s, status: 'active', current_end: Math.floor(Date.now() / 1000) + 86400 }, 'subscription.charged', 5000);
    await hook(act, sign(act), 'evt_3');
    s.status = 'active'; s.current_end = Math.floor(Date.now() / 1000) + 86400;
    const c = await alice.post('/billing/cancel', { atCycleEnd: true });
    expect(c.status).toBe(200);
    expect(gw.calls.at(-1)!.body).toEqual({ cancel_at_cycle_end: 1 });
    expect(c.body.subscription).toMatchObject({ status: 'active', cancelAtPeriodEnd: true, entitled: true });
    const done = event({ ...s, status: 'cancelled', current_end: Math.floor(Date.now() / 1000) - 10 }, 'subscription.cancelled', 6000);
    await hook(done, sign(done), 'evt_4');
    expect((await alice.get('/billing')).body.subscription).toMatchObject({ status: 'cancelled', entitled: false });
    expect((await alice.get('/providers/budget')).body.subscription).toBeNull();
  });

  it('refresh pulls the status from the gateway', async () => {
    await alice.post('/billing/upi/subscribe');
    gw.subs.get('sub_T2').status = 'authenticated';
    expect((await alice.post('/billing/refresh')).body.subscription).toMatchObject({ status: 'pending', entitled: false });
  });
});

describe('Google Play subscription', () => {
  const tokenA = 'play-token-aaaaaaaaaaaa';
  it('verifies a purchase token with the Play Developer API and acknowledges it', async () => {
    Object.assign(process.env, {
      GOOGLE_PLAY_PACKAGE: 'app.mafiaclaude', GOOGLE_PLAY_PRODUCT_ID: 'mafia_monthly', GOOGLE_PLAY_RTDN_TOKEN: 'rtdn-secret-token-1234567890',
      GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: Buffer.from(JSON.stringify({ client_email: 'svc@proj.iam.gserviceaccount.com', private_key: keys.privateKey })).toString('base64'),
      GOOGLE_PLAY_API_BASE: gw.base, GOOGLE_OAUTH_TOKEN_URL: gw.base + '/google/token',
    });
    const info = (await bob.get('/billing')).body.methods.googlePlay;
    expect(info).toMatchObject({ available: true, productId: 'mafia_monthly' });
    gw.plays.set(tokenA, {
      subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING', testPurchase: {},
      externalAccountIdentifiers: { obfuscatedExternalAccountId: info.accountId },
      lineItems: [{ productId: 'mafia_monthly', expiryTime: new Date(Date.now() + 30 * 86400_000).toISOString(), autoRenewingPlan: { autoRenewEnabled: true } }],
    });
    const r = await bob.post('/billing/google-play/verify', { purchaseToken: tokenA });
    expect(r.status).toBe(200);
    expect(r.body.subscription).toMatchObject({ provider: 'google_play', status: 'active', mode: 'test', entitled: true });
    expect(gw.plays.get(tokenA).acknowledgementState).toBe('ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED');
    expect(gw.calls.some((c) => c.path.endsWith(':acknowledge'))).toBe(true);
    // Someone else cannot claim the same purchase.
    expect((await alice.post('/billing/google-play/verify', { purchaseToken: tokenA })).status).toBe(403);
    expect((await bob.post('/billing/cancel', {})).status).toBe(409); // cancelled in the Play Store
  });

  it('rejects the wrong product and unknown tokens', async () => {
    gw.plays.set('play-token-wrongproduct', { subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', lineItems: [{ productId: 'other' }] });
    expect((await alice.post('/billing/google-play/verify', { purchaseToken: 'play-token-wrongproduct' })).status).toBe(400);
    expect((await alice.post('/billing/google-play/verify', { purchaseToken: 'play-token-doesnotexist' })).status).toBe(400);
  });

  it('RTDN: checks the push token, then re-reads the purchase from the API', async () => {
    const push = (token: string | null, data: unknown, messageId = String(Math.random())) =>
      fetch(app.base + '/billing/webhooks/google-play' + (token ? `?token=${token}` : ''), { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: { data: Buffer.from(JSON.stringify(data)).toString('base64'), messageId }, subscription: 'projects/p/subscriptions/s' }) });
    const note = { version: '1.0', packageName: 'app.mafiaclaude', eventTimeMillis: String(Date.now()), subscriptionNotification: { version: '1.0', notificationType: 3, purchaseToken: tokenA } };
    expect((await push(null, note)).status).toBe(403);
    expect((await push('wrong-token', note)).status).toBe(403);
    gw.plays.get(tokenA).subscriptionState = 'SUBSCRIPTION_STATE_CANCELED';
    gw.plays.get(tokenA).lineItems[0].autoRenewingPlan.autoRenewEnabled = false;
    expect((await push('rtdn-secret-token-1234567890', note)).status).toBe(204);
    expect((await bob.get('/billing')).body.subscription).toMatchObject({ status: 'cancelled', cancelAtPeriodEnd: true, entitled: true });
    gw.plays.get(tokenA).subscriptionState = 'SUBSCRIPTION_STATE_EXPIRED';
    gw.plays.get(tokenA).lineItems[0].expiryTime = new Date(Date.now() - 1000).toISOString();
    expect((await push('rtdn-secret-token-1234567890', note)).status).toBe(204);
    expect((await bob.get('/billing')).body.subscription).toMatchObject({ status: 'expired', entitled: false });
  });
});
