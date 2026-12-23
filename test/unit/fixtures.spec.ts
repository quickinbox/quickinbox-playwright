import { resetQuickInboxCaches } from '../../src/client.js';
import { isQuickInboxError, type QuickInboxError } from '../../src/errors.js';
import type { TestInfo } from '@playwright/test';
import { test as quickinboxTest, expect, timeLimit } from '../../src/fixtures.js';
import type { TimeLimit } from '../../src/util.js';
import { MockQuickInbox, TEST_KEY } from '../support/mock-server.js';
import { clearQuickInboxEnv } from '../support/setup.js';

// The package's own `test`, pointed at a local stand-in for the QuickInbox API.
const test = quickinboxTest.extend<object, { mock: MockQuickInbox }>({
  mock: [
    async ({}, use) => {
      const restoreEnv = clearQuickInboxEnv();
      resetQuickInboxCaches();
      const mock = new MockQuickInbox();
      mock.addNumber('+15550001111');
      mock.addNumber('+15550002222');
      await mock.start();
      await use(mock);
      await mock.stop();
      restoreEnv();
    },
    { scope: 'worker' },
  ],
  quickinboxOptions: async ({ mock }, use) => {
    await use({ apiKey: TEST_KEY, baseUrl: mock.url, namespace: 'acme7x', pollInterval: 200 });
  },
});

test('the inbox fixture is a fresh address named after the test', async ({ inbox }) => {
  expect(inbox.address).toMatch(/^acme7x\.the-inbox-fixture-is-a-[a-z]{8}@quickinbox\.net$/);
});

test.describe.serial('every test gets its own inbox', () => {
  let first = '';
  test('the first test notes its address', async ({ inbox }) => {
    first = inbox.address;
    expect(first).toMatch(/^acme7x\.the-first-test-notes-its-[a-z]{8}@quickinbox\.net$/);
  });

  test('the next test gets another, named after it', async ({ inbox, quickinbox }) => {
    expect(first).not.toBe('');
    expect(inbox.address).not.toBe(first);
    expect(inbox.address).toMatch(/^acme7x\.the-next-test-gets-[a-z]{8}@quickinbox\.net$/);
    const other = await quickinbox.createInbox();
    expect(other.address).not.toBe(inbox.address);
  });
});

test('waits for a code inside a test', async ({ inbox, mock }) => {
  mock.deliverLater(300, 'acme7x', { to: inbox.address.split('@')[0]!, subject: 'Code', text: 'Your code is 640218' });
  await expect(inbox.waitForCode()).resolves.toBe('640218');
});

test('a wait ends with a clear error before the test timeout', async ({ inbox }) => {
  test.setTimeout(4000);
  const started = Date.now();
  const error = await inbox.waitForEmail({ timeout: 60_000 }).catch((e: unknown) => e);
  expect(isQuickInboxError(error, 'TIMEOUT')).toBe(true);
  expect((error as Error).message).toContain('the test itself had only');
  expect((error as QuickInboxError).details?.cappedByTestTimeout).toBe(true);
  expect(Date.now() - started).toBeLessThan(4000);
});

test('a slow API still ends the wait before the test timeout', async ({ inbox, mock }) => {
  test.setTimeout(5000);
  mock.latencyMs = 3000;
  try {
    const started = Date.now();
    const error = await inbox.waitForEmail({ timeout: 60_000 }).catch((e: unknown) => e);
    expect(isQuickInboxError(error, 'TIMEOUT')).toBe(true);
    // Each check took 3 s: the message says QuickInbox was slow.
    expect((error as Error).message).toContain('QuickInbox answered slowly');
    expect((error as Error).message).toContain('the test itself had only');
    expect(Date.now() - started).toBeLessThan(4500);
  } finally {
    mock.latencyMs = 0;
  }
});

test('the phone fixture gives the oldest active number', async ({ phone }) => {
  expect(phone.number).toBe('+15550001111');
});

test.describe('options for one file', () => {
  // The function form keeps the config's options (key, base URL, namespace) and changes one.
  test.use({
    quickinboxOptions: async ({ quickinboxOptions }, use) => {
      await use({ ...quickinboxOptions, timeout: 1234 });
    },
  });

  test('test.use with the function form changes one option and keeps the rest', async ({ inbox }) => {
    const error = await inbox.waitForEmail().catch((e: unknown) => e);
    expect(isQuickInboxError(error, 'TIMEOUT')).toBe(true);
    expect((error as QuickInboxError).details?.requestedTimeoutMs).toBe(1234);
  });
});

test.describe("whose time a wait has, for the tip on giving it more (this Playwright's own count)", () => {
  test("in the test: the test's own timeout, and whether it is already slow", () => {
    test.setTimeout(20_000);
    expect(timeLimit(test.info())).toEqual({ kind: 'test', ms: 20_000, slow: false });
    test.slow();
    expect(timeLimit(test.info())).toEqual({ kind: 'test', ms: 60_000, slow: true });
  });

  const ownTimeout = test.extend<{ seenInFixture: TimeLimit; seenInPlainFixture: TimeLimit }>({
    seenInFixture: [
      async ({}, use, testInfo) => {
        await use(timeLimit(testInfo));
      },
      { timeout: 7000 },
    ],
    seenInPlainFixture: async ({}, use, testInfo) => {
      await use(timeLimit(testInfo));
    },
  });

  ownTimeout("in a fixture with a timeout of its own, that fixture's; in one without, the test's", ({ seenInFixture, seenInPlainFixture }) => {
    expect(seenInFixture).toEqual({ kind: 'fixture', ms: 7000, name: 'seenInFixture', slow: false });
    expect(seenInPlainFixture).toEqual({ kind: 'test', ms: 30_000, slow: false });
  });

  test.describe('in a beforeAll hook', () => {
    let seen: TimeLimit | undefined;
    test.beforeAll(() => {
      seen = timeLimit(test.info());
    });

    test("the hook's own time: the project's timeout", () => {
      expect(seen).toEqual({ kind: 'hook', ms: 30_000, name: 'beforeAll hook', slow: false });
    });
  });

  test.describe('after the test', () => {
    // Playwright gives the afterEach hooks and the teardown after a test the larger of the
    // project's timeout and the test's: 30 s here, while the test's own timeout is 5 s.
    test.afterEach(() => {
      expect(timeLimit(test.info())).toEqual({ kind: 'hook', ms: 30_000, name: 'afterEach hook', slow: false });
    });
    const tornDown = test.extend<{ seenInTeardown: string }>({
      seenInTeardown: async ({}, use, testInfo) => {
        await use('set up');
        expect(timeLimit(testInfo)).toEqual({ kind: 'hook', ms: 30_000, name: 'teardown of the fixture "seenInTeardown"', slow: false });
      },
    });

    tornDown('in afterEach hooks and fixture teardown: the time Playwright gives them', ({ seenInTeardown }) => {
      test.setTimeout(5000);
      expect(seenInTeardown).toBe('set up');
      expect(timeLimit(test.info())).toEqual({ kind: 'test', ms: 5000, slow: false });
    });
  });
});

test('whose time a wait has, on Playwright 1.40 to 1.42 and when nothing of it can be read', () => {
  const testSlot = { timeout: 30_000, elapsed: 0 };
  const info = (manager: object | undefined, timeout = 30_000): TestInfo => ({ timeout, _timeoutManager: manager }) as unknown as TestInfo;
  const ofTest = { kind: 'test', ms: 30_000, slow: false };
  // Those versions run the test, its hooks and fixtures without a timeout of their own in the test's slot.
  expect(timeLimit(info({ _defaultSlot: testSlot, _runnable: { type: 'test', slot: testSlot } }))).toEqual(ofTest);
  expect(timeLimit(info({ _defaultSlot: testSlot, _runnable: { type: 'afterEach', slot: testSlot } }))).toEqual(ofTest);
  expect(timeLimit(info({ _defaultSlot: testSlot, _runnable: { type: 'test', slot: testSlot }, _fixture: { title: 'user', phase: 'setup' } }))).toEqual(ofTest);
  // A fixture with a timeout of its own runs on it.
  const fixtureSlot = { timeout: 5000, elapsed: 0 };
  expect(
    timeLimit(info({ _defaultSlot: testSlot, _runnable: { type: 'test', slot: testSlot }, _fixture: { title: 'signedUp', phase: 'teardown', slot: fixtureSlot } })),
  ).toEqual({ kind: 'fixture', ms: 5000, name: 'signedUp', slow: false });
  // A beforeAll hook, and the after-hooks of a test that timed out, have a slot of their own.
  expect(timeLimit(info({ _defaultSlot: testSlot, _runnable: { type: 'beforeAll', slot: { timeout: 20_000, elapsed: 0 } } }))).toEqual({
    kind: 'hook',
    ms: 20_000,
    name: 'beforeAll hook',
    slow: false,
  });
  // 1.43 and later, with nothing running, or a slot of no kind it knows.
  expect(timeLimit(info({ defaultSlot: () => testSlot, _slow: true }))).toEqual({ ...ofTest, slow: true });
  expect(timeLimit(info({ defaultSlot: () => testSlot, _running: { slot: { timeout: 9000 }, runnable: { type: 'teardown' } } }))).toEqual({
    kind: 'hook',
    ms: 9000,
    slow: false,
  });
  // Nothing it can read: the test's own timeout, as testInfo gives it.
  expect(timeLimit(info(undefined, 12_000))).toEqual({ kind: 'test', ms: 12_000, slow: false });
  expect(timeLimit(info({}, 0))).toEqual({ kind: 'test', ms: undefined, slow: false });
  const throwing = {
    defaultSlot: () => {
      throw new Error('changed');
    },
  };
  expect(timeLimit(info(throwing))).toEqual(ofTest);
});
