import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://mafia:mafia_dev@localhost:5432/mafia_claude_test',
      STORAGE_DIR: '/tmp/mafia-claude-test-storage',
      ALLOW_PRIVATE_FETCH: '1',
      SEND_LIMIT_PER_MIN: '300',
      VEO_POLL_MS: '50',
      MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
    },
  },
});
