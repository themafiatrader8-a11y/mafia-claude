import fs from 'node:fs';
import { config } from './config.js';
import { migrate } from './db/migrate.js';
import { createApp } from './app.js';
import { failStaleReplies, startTaskScheduler } from './brain/runs.js';
import { markInterrupted } from './brain/tasks.js';
import { startHealthChecks } from './mcp/marketplace.js';

await migrate();
await markInterrupted(); // long tasks cut off by a restart/deploy resume automatically (scheduler below)
await failStaleReplies(); // replies cut off by a restart/deploy can't finish: show Retry instead of "typing…"
fs.mkdirSync(config.storageDir, { recursive: true, mode: 0o700 });
createApp().listen(config.port, () => console.log(`MAFIA CLAUDE server on http://localhost:${config.port}`));
startTaskScheduler();
startHealthChecks();
