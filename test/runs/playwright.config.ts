// The nested Playwright run started by test/unit/fixture-runs.spec.ts (not part of the unit project).
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'behaviour.spec.ts',
  workers: 1,
  timeout: 10_000,
  reporter: [['./capture-reporter.mjs', { outputFile: process.env.CAPTURE_FILE }]],
});
