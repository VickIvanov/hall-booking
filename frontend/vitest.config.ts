import { defineConfig, mergeConfig } from 'vitest/config';
import viteConfig from './vite.config';

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      environment: 'jsdom',
      include: ['src/**/*.test.{ts,tsx}'],
      setupFiles: ['./src/test/setup.ts'],
      css: false,
      // Whole user flows (onboarding, hall form) take ~1.5 s locally and 3–4× longer on shared CI runners.
      testTimeout: 15_000,
    },
  }),
);
