import fs from 'node:fs';
import { config } from './config.js';
import { migrate } from './db/migrate.js';
import { createApp } from './app.js';
import { failStaleReplies } from './brain/runs.js';

await migrate();
await failStaleReplies(); // replies cut off by a restart/deploy can't finish: show Retry instead of "typing…"
fs.mkdirSync(config.storageDir, { recursive: true, mode: 0o700 });
createApp().listen(config.port, () => console.log(`MAFIA CLAUDE server on http://localhost:${config.port}`));
