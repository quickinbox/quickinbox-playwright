import { defineConfig } from '@playwright/test';

export default defineConfig({
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  projects: [
    {
      // Fast tests against a local stand-in for the QuickInbox API. No API key needed.
      name: 'unit',
      testDir: './test/unit',
      timeout: 30_000,
      fullyParallel: true,
    },
    {
      // Real tests against the live QuickInbox API. Needs QUICKINBOX_API_KEY.
      name: 'integration',
      testDir: './test/integration',
      timeout: 120_000,
      retries: 0,
      workers: 1,
    },
  ],
});
