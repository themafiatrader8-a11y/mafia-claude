import express, { Router } from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import path from 'node:path';
import fs from 'node:fs';
import { config } from './config.js';
import { csrfGuard, loadUser, requireUser } from './auth/session.js';
import { errorHandler, HttpError } from './lib/http.js';
import { authRouter } from './routes/auth.js';
import { chatsRouter } from './routes/chats.js';
import { projectsRouter } from './routes/projects.js';
import { filesRouter } from './routes/files.js';
import { memoryRouter } from './routes/memory.js';
import { providersRouter } from './routes/providers.js';
import { mcpOAuthCallback, mcpRouter } from './routes/mcp.js';
import { settingsRouter } from './routes/settings.js';
import { billingRouter, billingWebhooks } from './routes/billing.js';
import { pool } from './db/pool.js';

export function createApp() {
  const app = express();
  if (config.trustProxy) app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet({
    contentSecurityPolicy: { directives: {
      defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'blob:'],
      mediaSrc: ["'self'", 'blob:'], connectSrc: ["'self'"], fontSrc: ["'self'", 'data:'], objectSrc: ["'none'"], frameAncestors: ["'none'"],
      upgradeInsecureRequests: config.cookieSecure ? [] : null,
    } },
    crossOriginEmbedderPolicy: false,
  }));
  // Isolated frame for live previews of HTML/SVG the AI writes (like Claude artifacts). The page runs in an opaque-origin
  // sandbox: it can run its own scripts but cannot read MAFIA CLAUDE's cookies, storage or API.
  app.get('/sandbox.html', (_req, res) => {
    res.removeHeader('X-Frame-Options');
    res.set({
      'content-security-policy': "default-src * data: blob: 'unsafe-inline' 'unsafe-eval'; frame-ancestors 'self'; sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads",
      'cache-control': 'no-store', 'content-type': 'text/html; charset=utf-8',
    });
    res.send(SANDBOX_HTML);
  });
  // rawBody is kept so payment webhooks can check their signature over the exact bytes received.
  app.use(express.json({ limit: '2mb', verify: (req, _res, buf) => { (req as any).rawBody = buf; } }));
  app.use(cookieParser());

  const api = Router();
  api.use(rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many requests' } }));
  // Payment gateways call these themselves (no session, no CSRF header); each request is verified by signature/token.
  api.use('/billing/webhooks', billingWebhooks);
  api.use(csrfGuard);
  api.use(loadUser);
  api.get('/health', async (_req, res) => {
    let db = 'ok';
    try { await pool.query('SELECT 1'); } catch { db = 'down'; }
    res.json({ ok: db === 'ok', db, name: 'MAFIA CLAUDE', version: '0.1.0' });
  });
  api.use('/auth', authRouter);
  const sendLimiter = rateLimit({ windowMs: 60_000, limit: config.sendLimitPerMin, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Slow down: too many messages per minute' },
    keyGenerator: (req) => req.user?.id ?? ipKeyGenerator(req.ip ?? '0.0.0.0') });
  api.use('/chats', requireUser, (req, res, next) => (req.method === 'POST' && /\/(messages|regenerate|edit|decision)/.test(req.path) ? sendLimiter(req, res, next) : next()), chatsRouter);
  api.use('/projects', requireUser, projectsRouter);
  api.use('/files', requireUser, filesRouter);
  api.use('/memory', requireUser, memoryRouter);
  api.use('/providers', requireUser, providersRouter);
  api.get('/mcp/oauth/callback', mcpOAuthCallback);
  api.use('/mcp', requireUser, mcpRouter);
  api.use('/settings', requireUser, settingsRouter);
  api.use('/billing', requireUser, billingRouter);
  api.use((_req, _res, next) => next(new HttpError(404, 'Not found')));
  app.use('/api', api);

  // Optionally serve the built frontend (single-container deploys).
  if (config.webDist && fs.existsSync(path.join(config.webDist, 'index.html'))) {
    app.use(express.static(config.webDist, { index: false, maxAge: '1h' }));
    app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.resolve(config.webDist, 'index.html')));
  }
  app.use(errorHandler);
  return app;
}

const SANDBOX_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#fff"><script>
window.addEventListener('message', function (e) {
  if (e.source !== parent || !e.data || e.data.type !== 'mc-render') return;
  document.open(); document.write(String(e.data.html)); document.close();
}, { once: true });
parent.postMessage({ type: 'mc-sandbox-ready' }, '*');
</script></body></html>`;
