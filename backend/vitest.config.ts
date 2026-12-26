import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
    // Needs the running docker stack: only via `npm run test:live` (fails when the stack is down).
    exclude: process.env.HB_LIVE
      ? ['**/node_modules/**']
      : ['**/node_modules/**', 'test/hard/live-stack.test.ts'],
    environment: 'node',
    pool: 'forks',
    globalSetup: ['./test/global-setup.ts'],
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
