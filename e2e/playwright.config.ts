import { defineConfig, devices } from '@playwright/test';

/**
 * E2E against:
 *  - E2E_BASE_URL (e.g. http://localhost:8080 for `docker compose up`), or
 *  - by default the Vite dev server on 5173 (started automatically; backend must be running on 3000 for API flows).
 * Run: npm run test:e2e
 */
const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:5173';

export default defineConfig({
  testDir: './tests',
  timeout: 30_000,
  expect: { timeout: 7_000 },
  fullyParallel: false,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL,
    locale: 'ru-RU',
    timezoneId: 'Europe/Moscow',
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] }, testIgnore: /.*\.mobile\.spec\.ts/ },
    // A 390 px wide phone (iPhone 12–15 class) — narrower than the Pixel 7 default, in Chromium.
    {
      name: 'mobile',
      use: { ...devices['Pixel 7'], viewport: { width: 390, height: 844 } },
      testMatch: /.*\.mobile\.spec\.ts/,
    },
  ],
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : {
        command: 'npm run dev -w @hb/frontend',
        url: 'http://localhost:5173',
        reuseExistingServer: true,
        timeout: 60_000,
        cwd: '..',
      },
});
