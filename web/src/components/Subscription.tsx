import { useEffect, useState } from 'react';
import { api } from '../api';

/**
 * Settings → Subscription: the ₹159/month app subscription.
 * UPI AutoPay goes through Razorpay's own payment page (this app never sees UPI or card details).
 * In a Google Play build of the Android app, the shell exposes window.MafiaBilling.buy(productId, accountId) and
 * calls window.mafiaPlayPurchase(purchaseToken) after a purchase; the server verifies the token with Google.
 */
declare global {
  interface Window {
    MafiaBilling?: { buy: (productId: string, accountId: string) => void };
    mafiaPlayPurchase?: (purchaseToken: string) => void;
  }
}

const STATUS: Record<string, [string, string]> = {
  created: ['Waiting for payment', 'warn'], pending: ['Approved, first charge pending', 'warn'], active: ['Active', 'ok'],
  past_due: ['Renewal payment failed (retrying)', 'bad'], paused: ['Paused', 'idle'], cancelled: ['Cancelled', 'idle'], expired: ['Expired', 'idle'],
};
const day = (d?: string | null) => (d ? new Date(d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '—');

export function SubscriptionPanel() {
  const [b, setB] = useState<any>(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const load = () => api.get('/billing').then(setB).catch((e) => setErr(e.message));
  const act = async (id: string, fn: () => Promise<any>) => {
    setBusy(id); setErr(''); setMsg('');
    try { await fn(); await load(); } catch (e: any) { setErr(e.message); } finally { setBusy(''); }
  };
  useEffect(() => {
    load();
    // Coming back from the payment page: re-check the status from the gateway.
    const onFocus = () => api.get('/billing').then((x) => { setB(x); if (x.subscription && ['created', 'pending'].includes(x.subscription.status)) api.post('/billing/refresh').then(load).catch(() => {}); }).catch(() => {});
    window.addEventListener('focus', onFocus);
    window.mafiaPlayPurchase = (purchaseToken: string) => act('play', async () => { await api.post('/billing/google-play/verify', { purchaseToken }); setMsg('Google Play purchase verified.'); });
    return () => { window.removeEventListener('focus', onFocus); delete window.mafiaPlayPurchase; };
  }, []);
  if (!b) return err ? <div className="form-err">{err}</div> : null;
  const s = b.subscription;
  const [label, cls] = s ? STATUS[s.status] ?? [s.status, 'idle'] : ['No subscription', 'idle'];
  const canPay = !s || !s.entitled || s.cancelAtPeriodEnd;
  const playInApp = !!window.MafiaBilling && b.methods.googlePlay.available;

  const payUpi = () => act('upi', async () => {
    // Open the tab first (inside the tap) so phones don't block it as a pop-up, then point it at the payment page.
    const w = window.open('', '_blank');
    try {
      const r = await api.post('/billing/upi/subscribe');
      if (w) w.location.href = r.payUrl; else window.location.href = r.payUrl;
      setMsg('Approve the ₹' + b.priceInr + '/month UPI AutoPay on the Razorpay page, then come back here.');
    } catch (e) { w?.close(); throw e; }
  });

  return (
    <section className="panel glass">
      <div className="row-between">
        <h3>MAFIA CLAUDE monthly · ₹{b.priceInr}/month</h3>
        <span className={`status ${cls}`}>{label}</span>
      </div>
      {s && (
        <div className="form-grid">
          <div><span className="muted small">Paid with</span><div>{s.provider === 'google_play' ? 'Google Play' : 'UPI AutoPay (Razorpay)'}{s.mode === 'test' ? ' · test mode' : ''}</div></div>
          <div><span className="muted small">{s.cancelAtPeriodEnd || s.status === 'cancelled' ? 'Access until' : 'Next renewal'}</span><div>{day(s.currentPeriodEnd)}</div></div>
        </div>
      )}
      {s?.cancelAtPeriodEnd && <p className="small warn-text">Cancelled: it will not renew. You keep it until {day(s.currentPeriodEnd)}.</p>}
      {s?.payUrl && <p className="small">Payment not finished yet. <a href={s.payUrl} target="_blank" rel="noopener">Open the payment page ↗</a></p>}
      <div className="row-end" style={{ flexWrap: 'wrap', gap: 8 }}>
        {canPay && !playInApp && <button className="btn primary" disabled={!b.methods.upi.available || !!busy} onClick={payUpi}>{busy === 'upi' ? 'Opening…' : `Pay ₹${b.priceInr}/month with UPI`}</button>}
        {canPay && playInApp && <button className="btn primary" disabled={!!busy} onClick={() => window.MafiaBilling!.buy(b.methods.googlePlay.productId, b.methods.googlePlay.accountId)}>Subscribe with Google Play</button>}
        {s && <button className="btn ghost" disabled={!!busy} onClick={() => act('refresh', () => api.post('/billing/refresh'))}>{busy === 'refresh' ? 'Checking…' : 'Refresh status'}</button>}
        {s?.provider === 'razorpay' && s.entitled && !s.cancelAtPeriodEnd && (
          <button className="btn" disabled={!!busy} onClick={() => confirm('Cancel the subscription? It stops renewing; you keep it until the end of this month.') && act('cancel', () => api.post('/billing/cancel', { atCycleEnd: true }))}>Cancel subscription</button>
        )}
        {s?.provider === 'razorpay' && ['created', 'pending'].includes(s.status) && (
          <button className="btn ghost" disabled={!!busy} onClick={() => act('cancel', () => api.post('/billing/cancel', { atCycleEnd: false }))}>Cancel this payment</button>
        )}
        {s?.provider === 'google_play' && b.methods.googlePlay.manageUrl && <a className="btn ghost" href={b.methods.googlePlay.manageUrl} target="_blank" rel="noopener">Manage in Google Play ↗</a>}
      </div>
      {!b.methods.upi.available && !playInApp && <p className="small warn-text">UPI payments are not switched on for this server yet. The server owner adds a Razorpay account and sets RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET on the server (see README → Subscription).</p>}
      {b.methods.upi.available && b.methods.upi.mode === 'test' && <p className="small muted">Test mode: no real money moves. Use Razorpay's test UPI ID on the payment page.</p>}
      {b.methods.upi.available && !b.methods.upi.webhook && <p className="small warn-text">RAZORPAY_WEBHOOK_SECRET is not set, so renewals and cancellations only update when you tap Refresh status.</p>}
      <p className="muted small">UPI AutoPay: you approve a ₹{b.priceInr} monthly mandate once in your UPI app, then it renews by itself each month until you cancel. This is the app's own subscription; it does not top up OpenRouter or any other AI provider: their keys are billed by them separately.</p>
      {msg && <div className="ok-text">{msg}</div>}
      {err && <div className="form-err">{err}</div>}
    </section>
  );
}
