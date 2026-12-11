import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../config.js';
import { one } from '../db/pool.js';
import { hashPassword, verifyPassword } from '../lib/crypto.js';
import { audit } from '../lib/audit.js';
import { HttpError, parse } from '../lib/http.js';
import { createSession, destroySession, requireUser } from '../auth/session.js';

export const authRouter = Router();

const authLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false,
  message: { error: 'Too many attempts, try again later' } });

const Register = z.object({
  email: z.string().trim().toLowerCase().email().max(200),
  password: z.string().min(10, 'must be at least 10 characters').max(200),
  name: z.string().trim().max(80).optional().default(''),
});
const Login = z.object({ email: z.string().trim().toLowerCase().email(), password: z.string().min(1).max(200) });

authRouter.post('/register', authLimiter, async (req, res) => {
  if (!config.allowRegistration) throw new HttpError(403, 'Registration is disabled');
  const body = parse(Register, req.body);
  const exists = await one('SELECT 1 FROM users WHERE email=$1', [body.email]);
  if (exists) throw new HttpError(409, 'An account with this email already exists');
  const user = await one<{ id: string; email: string; name: string }>(
    'INSERT INTO users(email, name, password_hash) VALUES ($1,$2,$3) RETURNING id, email, name',
    [body.email, body.name, await hashPassword(body.password)]);
  await createSession(res, user!.id, req.get('user-agent'));
  await audit(user!.id, 'auth.register', {}, req.ip);
  res.status(201).json({ user });
});

authRouter.post('/login', authLimiter, async (req, res) => {
  const body = parse(Login, req.body);
  const row = await one<{ id: string; email: string; name: string; password_hash: string }>('SELECT * FROM users WHERE email=$1', [body.email]);
  // Always run a hash check so timing does not reveal whether the email exists.
  const ok = row ? await verifyPassword(body.password, row.password_hash) : (await hashPassword(body.password), false);
  if (!row || !ok) {
    await audit(row?.id ?? null, 'auth.login_failed', { email: body.email }, req.ip);
    throw new HttpError(401, 'Wrong email or password');
  }
  await createSession(res, row.id, req.get('user-agent'));
  await audit(row.id, 'auth.login', {}, req.ip);
  res.json({ user: { id: row.id, email: row.email, name: row.name } });
});

authRouter.post('/logout', async (req, res) => {
  if (req.user) await audit(req.user.id, 'auth.logout', {}, req.ip);
  await destroySession(req, res);
  res.json({ ok: true });
});

authRouter.get('/me', (req, res) => { res.json({ user: req.user ?? null }); });

authRouter.post('/password', requireUser, authLimiter, async (req, res) => {
  const body = parse(z.object({ current: z.string(), next: z.string().min(10).max(200) }), req.body);
  const row = await one<{ password_hash: string }>('SELECT password_hash FROM users WHERE id=$1', [req.user!.id]);
  if (!row || !(await verifyPassword(body.current, row.password_hash))) throw new HttpError(401, 'Current password is wrong');
  await one('UPDATE users SET password_hash=$1 WHERE id=$2', [await hashPassword(body.next), req.user!.id]);
  await one('DELETE FROM sessions WHERE user_id=$1', [req.user!.id]);
  await createSession(res, req.user!.id, req.get('user-agent'));
  await audit(req.user!.id, 'auth.password_changed', {}, req.ip);
  res.json({ ok: true });
});
