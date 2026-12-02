import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    env: { NODE_ENV: 'test', BCRYPT_ROUNDS: '4', AUTH_RATE_LIMIT_MAX: '100000' },
    globalSetup: ['tests/globalSetup.ts'],
    include: ['tests/**/*.test.ts'], // qa/ is a separate black-box suite with its own runner
    // All files share one test database; run them one after another.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
