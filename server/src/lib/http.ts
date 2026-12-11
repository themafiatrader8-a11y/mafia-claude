import type { Request, Response, NextFunction } from 'express';
import { ZodError, type ZodTypeAny, type z } from 'zod';

export class HttpError extends Error {
  constructor(public status: number, message: string, public code = 'error') { super(message); }
}

export function parse<T extends ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data);
  if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; '), 'invalid_input');
  return r.data;
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof HttpError) { res.status(err.status).json({ error: err.message, code: err.code }); return; }
  if (err instanceof ZodError) { res.status(400).json({ error: err.message, code: 'invalid_input' }); return; }
  const e = err as any;
  if (e?.type === 'entity.too.large') { res.status(413).json({ error: 'Request too large' }); return; }
  if (e?.code === 'LIMIT_FILE_SIZE') { res.status(413).json({ error: 'File too large' }); return; }
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
}
