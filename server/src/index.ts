import fs from 'node:fs';
import { config } from './config.js';
import { migrate } from './db/migrate.js';
import { createApp } from './app.js';

await migrate();
fs.mkdirSync(config.storageDir, { recursive: true, mode: 0o700 });
createApp().listen(config.port, () => console.log(`MAFIA CLAUDE server on http://localhost:${config.port}`));
