import type { Request, Response, NextFunction } from 'express';
import { config } from '../config.js';
import { one, q } from '../db/pool.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { HttpError } from '../lib/http.js';

export const SESSION_COOKIE = 'mc_session';

export interface AuthedUser { id: string; email: string; name: string }

declare global {
  namespace Express { interface Request { user?: AuthedUser } }
}

export async function createSession(res: Response, userId: string, userAgent?: string): Promise<void> {
  const token = randomToken(32);
  const expires = new Date(Date.now() + config.sessionDays * 86400_000);
  await q('INSERT INTO sessions(token_hash, user_id, expires_at, user_agent) VALUES ($1,$2,$3,$4)', [sha256(token), userId, expires, userAgent?.slice(0, 200) ?? null]);
  res.cookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, expires, path: '/' });
}

export async function destroySession(req: Request, res: Response): Promise<void> {
  const token = req.cookies?.[SESSION_COOKIE];
  if (token) await q('DELETE FROM sessions WHERE token_hash=$1', [sha256(token)]);
  res.clearCookie(SESSION_COOKIE, { path: '/' });
}

/** Loads req.user from the session cookie, if any. */
export async function loadUser(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const token = req.cookies?.[SESSION_COOKIE];
    if (token && typeof token === 'string') {
      const row = await one<{ id: string; email: string; name: string }>(
        `SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash=$1 AND s.expires_at > now()`, [sha256(token)]);
      if (row) req.user = row;
    }
    next();
  } catch (e) { next(e); }
}

export function requireUser(req: Request, _res: Response, next: NextFunction): void {
  if (!req.user) return next(new HttpError(401, 'Please sign in', 'unauthenticated'));
  next();
}

/**
 * CSRF defence: every state-changing request must carry a custom header.
 * Browsers cannot attach custom headers cross-site without a CORS preflight,
 * and this server never grants cross-origin access.
 */
export function csrfGuard(req: Request, _res: Response, next: NextFunction): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.get('x-mafia-csrf') !== '1') return next(new HttpError(403, 'Missing CSRF header', 'csrf'));
  next();
}
