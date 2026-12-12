/**
 * Billing config, read from env vars at call time (so nothing is needed at startup and tests can switch it).
 * Nothing here is ever committed: set the values as environment variables on Render.
 *
 * Razorpay (UPI AutoPay on the web app and the sideloaded APK):
 *   RAZORPAY_KEY_ID          rzp_test_… (test mode) or rzp_live_… (live mode). The prefix decides the mode.
 *   RAZORPAY_KEY_SECRET      the matching secret
 *   RAZORPAY_WEBHOOK_SECRET  the secret you type when adding the webhook in the Razorpay Dashboard
 *   RAZORPAY_PLAN_ID         optional; without it a ₹159/month plan is created on first use and remembered
 * Google Play (only for a build of the app published on Google Play):
 *   GOOGLE_PLAY_PACKAGE               e.g. app.mafiaclaude
 *   GOOGLE_PLAY_PRODUCT_ID            the subscription product id from Play Console, e.g. mafia_monthly
 *   GOOGLE_PLAY_SERVICE_ACCOUNT_JSON  the service account key JSON (raw or base64) with access in Play Console
 *   GOOGLE_PLAY_RTDN_TOKEN            a long random string; put it in the Pub/Sub push URL as ?token=…
 * Shared:
 *   SUBSCRIPTION_PRICE_INR   default 159
 */
export interface RazorpayCfg { keyId: string; keySecret: string; webhookSecret: string; planId?: string; mode: 'test' | 'live'; apiBase: string }
export interface PlayCfg { packageName: string; productId: string; serviceAccount: { client_email: string; private_key: string; token_uri?: string }; rtdnToken: string; apiBase: string; tokenUrl: string }

const env = (k: string) => (process.env[k] ?? '').trim();

export function priceInr(): number {
  const n = Number(env('SUBSCRIPTION_PRICE_INR') || 159);
  return Number.isFinite(n) && n >= 1 ? Math.round(n) : 159;
}

export function razorpayCfg(): RazorpayCfg | null {
  const keyId = env('RAZORPAY_KEY_ID'), keySecret = env('RAZORPAY_KEY_SECRET'), webhookSecret = env('RAZORPAY_WEBHOOK_SECRET');
  if (!keyId || !keySecret) return null;
  return {
    keyId, keySecret, webhookSecret, planId: env('RAZORPAY_PLAN_ID') || undefined,
    mode: keyId.startsWith('rzp_live_') ? 'live' : 'test',
    apiBase: (env('RAZORPAY_API_BASE') || 'https://api.razorpay.com/v1').replace(/\/+$/, ''),
  };
}

export function playCfg(): PlayCfg | null {
  const packageName = env('GOOGLE_PLAY_PACKAGE'), productId = env('GOOGLE_PLAY_PRODUCT_ID'), raw = env('GOOGLE_PLAY_SERVICE_ACCOUNT_JSON');
  if (!packageName || !productId || !raw) return null;
  let sa: any;
  try { sa = JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8')); } catch { return null; }
  if (!sa?.client_email || !sa?.private_key) return null;
  return {
    packageName, productId, serviceAccount: sa, rtdnToken: env('GOOGLE_PLAY_RTDN_TOKEN'),
    apiBase: (env('GOOGLE_PLAY_API_BASE') || 'https://androidpublisher.googleapis.com').replace(/\/+$/, ''),
    tokenUrl: env('GOOGLE_OAUTH_TOKEN_URL') || sa.token_uri || 'https://oauth2.googleapis.com/token',
  };
}
