import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './pool.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export async function migrate(): Promise<void> {
  // schema.sql sits next to this file in src/; after build it is copied to dist/db.
  const candidates = [path.join(here, 'schema.sql'), path.join(here, '../../src/db/schema.sql')];
  const file = candidates.find((p) => fs.existsSync(p));
  if (!file) throw new Error('schema.sql not found');
  await pool.query(fs.readFileSync(file, 'utf8'));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  migrate().then(() => { console.log('Migrations applied'); return pool.end(); })
    .catch((e) => { console.error(e); process.exit(1); });
}
