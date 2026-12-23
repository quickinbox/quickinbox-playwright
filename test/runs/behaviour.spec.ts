// Tests run by test/unit/fixture-runs.spec.ts in a Playwright run of their own, to check what
// the fixtures do around a test: attachments, waits left running, after-hooks and locations.
// Some of them fail on purpose.
import { resetQuickInboxCaches } from '../../src/client.js';
import type { QuickInboxError } from '../../src/errors.js';
import { test as quickinboxTest, expect } from '../../src/fixtures.js';
import type { Inbox } from '../../src/inbox.js';
import { MockQuickInbox, TEST_KEY } from '../support/mock-server.js';
import { clearQuickInboxEnv } from '../support/setup.js';

const test = quickinboxTest.extend<object, { mock: MockQuickInbox }>({
  mock: [
    async ({}, use) => {
      const restoreEnv = clearQuickInboxEnv();
      resetQuickInboxCaches();
      const mock = new MockQuickInbox();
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

test('fails, and attaches what reached its inbox', async ({ inbox, mock }) => {
  mock.deliver('acme7x', { to: inbox.address.split('@')[0]!, subject: 'Welcome to Acme', text: 'Your code is 135790' });
  const links = Array.from({ length: 25 }, (_, i) => `https://acme.example/page/${i + 1}`).join('\n');
  mock.deliver('acme7x', { to: inbox.address.split('@')[0]!, subject: 'Newsletter', text: `${links}\n${'News. '.repeat(500)}` });
  expect(inbox.address).toBe('not this address');
});

test('ends while a wait it started is still running', async ({ inbox }) => {
  void inbox.waitForEmail({ timeout: 2000 });
  // A chain built on a wait the test left running must never run, or fail, in a later test.
  void inbox.waitForCode({ timeout: 2000 }).then(() => {
    throw new Error('this chain should never run');
  });
});

test('runs on after a wait was left running by the test before', async () => {
  await new Promise((resolve) => setTimeout(resolve, 3000));
});

// What only a chain on a wait the test left running holds on to: once the test has ended and
// the wait is stopped, it must be freed, or memory builds up in suites that leave waits running.
let heldByLeftWait: WeakRef<object> | undefined;

test('ends while a chain on a wait it left running holds an object', async ({ inbox }) => {
  const held = { data: new Uint8Array(1024 * 1024) };
  heldByLeftWait = new WeakRef(held);
  void inbox.waitForEmail({ timeout: 5000 }).then(() => held.data.length);
});

test('the stopped wait of the test before, and its chain, are freed', async () => {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (!gc) throw new Error('This run needs node --expose-gc');
  expect(heldByLeftWait, 'the test before ran in this worker').toBeDefined();
  // Each collection in a task of its own: a WeakRef keeps its object alive until the task it
  // was read in ends.
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    gc();
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(heldByLeftWait?.deref(), 'the object held only by the stopped wait\'s chain').toBeUndefined();
});

let leftOver: Inbox | undefined;
let deletesBefore = 0;
const deletes = (mock: MockQuickInbox): number => mock.requests.filter((r) => r.method === 'DELETE').length;

test('ends while a clean-up call it started is still running', async ({ inbox, mock }) => {
  leftOver = inbox;
  deletesBefore = deletes(mock);
  mock.deliver('acme7x', { to: inbox.address.split('@')[0]!, subject: 'to clean up' });
  mock.latencyMs = 700;
  void inbox.deleteEmails();
});

test('runs on after a clean-up call was left running by the test before', async ({ mock }) => {
  await new Promise((resolve) => setTimeout(resolve, 2500));
  mock.latencyMs = 0;
  // The clean-up was not stopped when its test ended: it went on and deleted the email.
  expect(deletes(mock) - deletesBefore).toBe(1);
  // A plain call on that test's inbox still works; a wait fails at once and says why.
  expect(await leftOver!.getEmails()).toEqual([]);
  const error = (await leftOver!.waitForEmail({ timeout: 1000 }).catch((e: unknown) => e)) as QuickInboxError;
  expect(error.code).toBe('ABORTED');
  expect(error.message).toContain('this comes from the quickinbox fixture of a test that has already ended');
  expect(error.message).toContain('To share one between tests, make it with a client of your own');
});

const slowWorkerTest = test.extend<object, { slowWorkerSetup: number }>({
  // Stands in for a browser launch or a per-worker sign-in: Playwright doesn't count it as test time.
  slowWorkerSetup: [
    async ({}, use) => {
      await new Promise((resolve) => setTimeout(resolve, 4000));
      await use(4000);
    },
    { scope: 'worker' },
  ],
});

slowWorkerTest('gets its whole wait after a slow worker fixture', async ({ slowWorkerSetup, inbox, mock }) => {
  expect(slowWorkerSetup).toBe(4000);
  test.setTimeout(6000);
  mock.deliverLater(2500, 'acme7x', { to: inbox.address.split('@')[0]!, subject: 'after the worker setup' });
  expect((await inbox.waitForEmail({ timeout: 3500 })).subject).toBe('after the worker setup');
});

test('waits are not cut short while Playwright ignores timeouts (page.pause, PWDEBUG)', async ({ inbox, mock }) => {
  test.setTimeout(2000);
  // What page.pause() does: the test's timeout stops counting.
  (test.info() as unknown as { _setIgnoreTimeouts(on: boolean): void })._setIgnoreTimeouts(true);
  await new Promise((resolve) => setTimeout(resolve, 2500));
  mock.deliverLater(1500, 'acme7x', { to: inbox.address.split('@')[0]!, subject: 'after the pause' });
  expect((await inbox.waitForEmail({ timeout: 3000 })).subject).toBe('after the pause');
});

test('expectNoEmail with too little test time left fails at once and says so', async ({ inbox }) => {
  test.setTimeout(3000);
  await new Promise((resolve) => setTimeout(resolve, 1900));
  const started = Date.now();
  const error = (await inbox.expectNoEmail({ timeout: 2000 }).catch((e: unknown) => e)) as QuickInboxError;
  expect(Date.now() - started).toBeLessThan(300);
  expect(error.code).toBe('TIMEOUT');
  expect(error.message).toContain('too little to check at all');
  expect(error.message).not.toContain('answered too slowly');
  // The test's own timeout, as test.setTimeout() left it, is named in the tip.
  expect(error.message).toContain("Give the test more time with test.setTimeout(120_000) or test.slow() (the test's timeout is 3 s now).");
});

test('a wait started with under a second left ends before the test timeout', async ({ inbox }) => {
  test.setTimeout(3000);
  await new Promise((resolve) => setTimeout(resolve, 2300));
  const error = (await inbox.waitForEmail({ timeout: 10_000 }).catch((e: unknown) => e)) as QuickInboxError;
  expect(error.code).toBe('TIMEOUT');
  expect(error.details?.cappedByTestTimeout).toBe(true);
});

test.describe('a clock step before the fixtures are set up', () => {
  const realNow = Date.now;
  // beforeAll runs once the test has started, before its fixtures are set up: the system clock
  // jumps a minute ahead in between, as an NTP step or a resumed VM can.
  test.beforeAll(() => {
    Date.now = () => realNow() + 60_000;
  });
  test.afterAll(() => {
    Date.now = realNow;
  });

  test('a clock step after the test started does not change its time left', async ({ inbox }) => {
    test.setTimeout(10_000);
    const started = performance.now();
    const error = (await inbox.waitForEmail({ timeout: 1500 }).catch((e: unknown) => e)) as QuickInboxError;
    expect(error.code).toBe('TIMEOUT');
    // The wait's own timeout ended it, not the test's: the test still has most of its 10 s.
    expect(error.details?.cappedByTestTimeout).toBe(false);
    expect(performance.now() - started).toBeGreaterThan(1400);
  });
});

test.describe('after hooks', () => {
  test.afterEach(async ({ inbox, mock }) => {
    mock.deliverLater(1500, 'acme7x', { to: inbox.address.split('@')[0]!, subject: 'Goodbye email' });
    await inbox.waitForEmail({ timeout: 2500 });
  });

  test('uses most of its own time, leaving the afterEach wait its own', async () => {
    test.setTimeout(3000);
    await new Promise((resolve) => setTimeout(resolve, 2500));
  });
});

test.describe('a failed test whose after-hooks leave no time', () => {
  test.afterEach(async () => {
    // Leaves the fixture teardown about half a second: too little to read the inbox.
    test.setTimeout(1500);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  });

  test('fails with almost no time left for its attachment', async ({ inbox }) => {
    expect(inbox.address).toBe('not this address');
  });
});

const ownTimeoutTest = test.extend<{ cutInFixture: QuickInboxError }>({
  // A fixture with a timeout of its own: a wait in it runs on that, whatever the test's timeout.
  cutInFixture: [
    async ({ inbox }, use) => {
      await use((await inbox.waitForEmail({ timeout: 20_000 }).catch((e: unknown) => e)) as QuickInboxError);
    },
    { timeout: 3000 },
  ],
});

ownTimeoutTest('a wait in a fixture with a timeout of its own names that fixture', async ({ cutInFixture }) => {
  expect(cutInFixture.code).toBe('TIMEOUT');
  expect(cutInFixture.details?.cappedByTestTimeout).toBe(true);
  expect(cutInFixture.message).toContain('The wait stopped early because the fixture "cutInFixture" itself had only 3 s left.');
  expect(cutInFixture.message).toContain(
    'Give the fixture "cutInFixture" more time with a larger timeout of its own, such as { timeout: 120_000 } (it is 3 s now).',
  );
  // Not the test's timeout (the project's 10 s), which can't give that fixture more time.
  expect(cutInFixture.message).not.toContain("the test's timeout");
});

test.describe('a wait in an afterEach hook with a time of its own', () => {
  test.afterEach(async ({ inbox }) => {
    test.setTimeout(3000);
    const error = (await inbox.waitForEmail({ timeout: 20_000 }).catch((e: unknown) => e)) as QuickInboxError;
    test.info().annotations.push({ type: 'afterEach wait', description: error.message });
  });

  test('names the afterEach hook and its own timeout, not the test body\'s', async ({ inbox }) => {
    test.setTimeout(2000);
    expect(inbox.address).toContain('@quickinbox.net');
  });
});

test('a wait in a test that is already slow does not offer test.slow() again', async ({ inbox }) => {
  test.setTimeout(1000);
  test.slow();
  const error = (await inbox.waitForEmail({ timeout: 20_000 }).catch((e: unknown) => e)) as QuickInboxError;
  expect(error.code).toBe('TIMEOUT');
  expect(error.message).toContain(
    "Give the test more time with test.setTimeout(120_000) (the test's timeout is 3 s now, and the test is already slow).",
  );
});

test('a failed wait points at the line that started it', async ({ inbox }) => {
  await inbox.waitForEmail({ timeout: 300 }); // WAIT-LINE
});
