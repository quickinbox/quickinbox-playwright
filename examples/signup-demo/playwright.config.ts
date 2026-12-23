import { defineConfig, devices } from '@playwright/test';

// Runs the demo app (server.mjs) and its tests. Needs QUICKINBOX_API_KEY, for a key of the
// whole team (the demo sends its emails with the Send API, which a namespace key can't use).
// The app sends from your first active namespace on quickinbox.net, and the Send API refuses
// one whose name looks official ("security", "login", "billing"...): set QUICKINBOX_NAMESPACE
// to a namespace with a plain name then (on the Free plan, one with no domain of its own).
export default defineConfig({
  testDir: './tests',
  timeout: 90_000,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  use: {
    baseURL: 'http://127.0.0.1:3456',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'node server.mjs',
    // The app listens on PORT: keep it on the port the tests use, whatever PORT this shell has.
    env: { PORT: '3456' },
    url: 'http://127.0.0.1:3456',
    reuseExistingServer: !process.env.CI,
    stdout: 'pipe',
  },
});
