/**
 * Shared setup for the unit tests: a fresh stand-in for the QuickInbox API per test, a
 * clean environment (a developer's own QUICKINBOX_* variables never change a result), and
 * no remembered namespace lookups or clock readings from an earlier test.
 */
import { test as base } from '@playwright/test';
import { QuickInbox, resetQuickInboxCaches, type QuickInboxOptions } from '../../src/client.js';
import { isQuickInboxError, type QuickInboxError } from '../../src/errors.js';
import { MockQuickInbox, TEST_KEY } from './mock-server.js';

export const ENV_NAMES = ['QUICKINBOX_API_KEY', 'QUICKINBOX_NAMESPACE', 'QUICKINBOX_PHONE_NUMBER', 'QUICKINBOX_BASE_URL'] as const;

/** Clears the QUICKINBOX_* variables and returns a function that puts them back. */
export function clearQuickInboxEnv(): () => void {
  const saved = ENV_NAMES.map((name) => [name, process.env[name]] as const);
  for (const name of ENV_NAMES) delete process.env[name];
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

export interface UnitFixtures {
  mock: MockQuickInbox;
  /** A client for the mock: key, base URL and namespace set, fast polling, 5 s waits. */
  client: (options?: QuickInboxOptions) => QuickInbox;
}

export const test = base.extend<UnitFixtures>({
  mock: async ({}, use) => {
    const restoreEnv = clearQuickInboxEnv();
    resetQuickInboxCaches();
    const mock = new MockQuickInbox();
    await mock.start();
    try {
      await use(mock);
    } finally {
      await mock.stop();
      restoreEnv();
    }
  },
  client: async ({ mock }, use) => {
    await use(
      (options = {}) =>
        new QuickInbox({ apiKey: TEST_KEY, baseUrl: mock.url, namespace: 'acme7x', pollInterval: 200, timeout: 5000, ...options }),
    );
  },
});

export { expect } from '@playwright/test';

/** The QuickInboxError a promise rejects with (or a function throws); fails if there is none. */
export async function caught(action: Promise<unknown> | (() => unknown)): Promise<QuickInboxError> {
  try {
    await (typeof action === 'function' ? action() : action);
  } catch (error) {
    if (isQuickInboxError(error)) return error;
    throw error;
  }
  throw new Error('expected a QuickInboxError, but nothing was thrown');
}

/** The local part of an address. */
export function localPart(address: string): string {
  return address.slice(0, address.lastIndexOf('@'));
}

/** Requests to the mail list that a wait made (they carry `to`), as opposed to other listings. */
export function waitChecks(mock: MockQuickInbox): MockQuickInbox['requests'] {
  return mock.requests.filter((r) => r.method === 'GET' && r.path === '/api/business/mail' && r.query.to !== undefined);
}

/** Answers at many points of QuickInbox's second, so what is known of its clock is narrow. `read`: one call that QuickInbox answers. */
export async function narrowClock(read: () => Promise<unknown>): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await read();
    await new Promise((resolve) => setTimeout(resolve, 83));
  }
}

/** Waits until QuickInbox's clock (the mock's) is `ms` into a second. */
export async function atMsIntoServerSecond(mock: MockQuickInbox, ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, (1000 + ms - (mock.now() % 1000)) % 1000));
}
