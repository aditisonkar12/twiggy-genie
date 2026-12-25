import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    globalSetup: ['./src/testing/global-setup.ts'],
    // Integration test files share one isolated schema; run them one at a time.
    fileParallelism: false,
    // Remote database (Neon) round trips and cold starts.
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
