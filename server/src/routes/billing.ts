import { Router } from 'express';
import { z } from 'zod';
import { HttpError, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { playCfg, priceInr, razorpayCfg } from '../billing/config.js';
import { currentSubscription, entitled, publicSub } from '../billing/store.js';
import { cancelRazorpay, handleRazorpayWebhook, refreshRazorpay, startRazorpay } from '../billing/razorpay.js';
import { handlePlayRtdn, playAccountId, playManageUrl, refreshPlay, verifyPlayPurchase } from '../billing/googleplay.js';

/** Signed-in routes: /api/billing */
export const billingRouter = Router();

billingRouter.get('/', async (req, res) => {
  const rz = razorpayCfg(), gp = playCfg();
  const sub = await currentSubscription(req.user!.id);
  res.json({
    priceInr: priceInr(),
    methods: {
      upi: { available: !!rz, mode: rz?.mode ?? null, webhook: !!rz?.webhookSecret },
      googlePlay: { available: !!gp, productId: gp?.productId ?? null, accountId: gp ? playAccountId(req.user!.id) : null, manageUrl: sub?.provider === 'google_play' ? playManageUrl() : null },
    },
    subscription: publicSub(sub),
  });
});

billingRouter.post('/upi/subscribe', async (req, res) => {
  const cur = await currentSubscription(req.user!.id);
  if (cur && entitled(cur) && !cur.cancel_at_period_end) throw new HttpError(409, 'You already have an active subscription.', 'already_active');
  const sub = await startRazorpay(req.user!.id, cur);
  await audit(req.user!.id, 'billing.subscribe', { provider: 'razorpay', mode: sub.mode }, req.ip);
  res.json({ payUrl: sub.pay_url, subscription: publicSub(sub) });
});

billingRouter.post('/refresh', async (req, res) => {
  const sub = await currentSubscription(req.user!.id);
  if (!sub) throw new HttpError(404, 'No subscription yet', 'not_found');
  if (sub.provider === 'razorpay') await refreshRazorpay(sub); else await refreshPlay(sub);
  res.json({ subscription: publicSub(await currentSubscription(req.user!.id)) });
});

billingRouter.post('/cancel', async (req, res) => {
  const b = parse(z.object({ atCycleEnd: z.boolean().default(true) }), req.body);
  const sub = await currentSubscription(req.user!.id);
  if (!sub || !['active', 'pending', 'created', 'past_due', 'paused'].includes(sub.status)) throw new HttpError(404, 'No subscription to cancel', 'not_found');
  if (sub.provider === 'google_play') throw new HttpError(409, 'Google Play subscriptions are cancelled in the Play Store app (Payments & subscriptions → Subscriptions).', 'cancel_in_play');
  await cancelRazorpay(sub, b.atCycleEnd && sub.status === 'active');
  await audit(req.user!.id, 'billing.cancel', { provider: sub.provider, atCycleEnd: b.atCycleEnd }, req.ip);
  res.json({ subscription: publicSub(await currentSubscription(req.user!.id)) });
});

billingRouter.post('/google-play/verify', async (req, res) => {
  const b = parse(z.object({ purchaseToken: z.string().min(10).max(4096) }), req.body);
  const sub = await verifyPlayPurchase(req.user!.id, b.purchaseToken);
  await audit(req.user!.id, 'billing.subscribe', { provider: 'google_play', mode: sub.mode }, req.ip);
  res.json({ subscription: publicSub(sub) });
});

/** Gateway webhooks: no session or CSRF header (the gateway calls them); each one is authenticated on its own. */
export const billingWebhooks = Router();

billingWebhooks.post('/razorpay', async (req, res) => {
  const r = await handleRazorpayWebhook((req as any).rawBody, req.get('x-razorpay-signature'), req.get('x-razorpay-event-id'));
  res.status(r.status).json(r.body);
});

billingWebhooks.post('/google-play', async (req, res) => {
  const r = await handlePlayRtdn(req.body, typeof req.query.token === 'string' ? req.query.token : undefined);
  if (r.status === 204) res.status(204).end(); else res.status(r.status).json(r.body);
});
