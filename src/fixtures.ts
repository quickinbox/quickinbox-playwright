import {
  test as base,
  expect,
  type PlaywrightTestArgs,
  type PlaywrightTestOptions,
  type PlaywrightWorkerArgs,
  type PlaywrightWorkerOptions,
  type TestInfo,
  type TestType,
} from '@playwright/test';
import { QuickInbox, type QuickInboxOptions } from './client.js';
import type { Runtime } from './context.js';
import { QuickInboxError } from './errors.js';
import type { Inbox } from './inbox.js';
import type { Phone } from './sms.js';
import type { TimeLimit } from './util.js';

/** What the QuickInbox fixtures add to Playwright's `test`. */
export interface QuickInboxFixtures {
  /**
   * Client settings for every test, for example in playwright.config.ts:
   * `use: { quickinboxOptions: { namespace: 'acme7x', timeout: 90_000 } }`.
   *
   * `test.use({ quickinboxOptions: {...} })` in a file replaces the whole object from the
   * config. To change one setting and keep the others, use the function form:
   * `test.use({ quickinboxOptions: async ({ quickinboxOptions }, use) => use({ ...quickinboxOptions, timeout: 120_000 }) })`.
   */
  quickinboxOptions: QuickInboxOptions;
  /** The QuickInbox client, for more inboxes, text messages and authenticator codes. */
  quickinbox: QuickInbox;
  /** A fresh, empty inbox with its own real address, made for this test. */
  inbox: Inbox;
  /**
   * Your QuickInbox phone number for SMS tests (needs a plan with a number, claimed once on the
   * SMS page: https://quickinbox.net/business-sms).
   */
  phone: Phone;
}

/**
 * The option this package adds to `use`, for typing playwright.config.ts:
 *
 * @example
 * import { defineConfig } from '@playwright/test';
 * import type { QuickInboxTestOptions } from '@quickinbox/playwright';
 *
 * export default defineConfig<QuickInboxTestOptions>({
 *   use: { quickinboxOptions: { timeout: 90_000 } },
 * });
 */
export interface QuickInboxTestOptions {
  quickinboxOptions: QuickInboxOptions;
}

interface InternalFixtures {
  _quickinboxClock: TestClock;
}

/** The type of this package's `test`: Playwright's own fixtures plus QuickInbox's. */
export type QuickInboxTestType = TestType<
  PlaywrightTestArgs & PlaywrightTestOptions & QuickInboxFixtures,
  PlaywrightWorkerArgs & PlaywrightWorkerOptions
>;

/** How long the test has left, as the fixtures see it. */
interface TestClock {
  /** Milliseconds left before Playwright stops the test, or undefined when there is no limit (or it is not known). */
  remainingMs(): number | undefined;
}

/** One of Playwright's timeout slots: the time that something in a test has. */
interface PlaywrightSlot {
  timeout?: unknown;
}

/** A fixture being set up or torn down, as Playwright's timeout manager sees it. */
interface PlaywrightFixtureRun {
  title?: unknown;
  phase?: unknown;
  /** Set when the fixture has a timeout of its own (or is a worker fixture). */
  slot?: PlaywrightSlot;
}

/** What runs: the test, a hook, or a fixture's setup or teardown, with the slot it was given. */
interface PlaywrightRunnable {
  type?: unknown;
  slot?: PlaywrightSlot;
  fixture?: PlaywrightFixtureRun;
}

/** The parts of Playwright's TestInfo the clock and the tips read, where they exist. */
interface PlaywrightTestInfoInternals {
  _timeoutManager?: {
    currentSlotDeadline?: () => unknown;
    /** The timeout slot that runs now (1.43 and later), with Playwright's clock when it began, and what runs in it. */
    _running?: { start?: unknown; slot?: PlaywrightSlot; runnable?: PlaywrightRunnable };
    /** 1.43 and later: the test's own slot. */
    defaultSlot?: () => unknown;
    /** 1.59 and later: true once the test is slow. These versions make a test slow only once. */
    _slow?: unknown;
    /** 1.40 to 1.42: what runs now, the fixture it runs in, and the test's own slot. */
    _runnable?: PlaywrightRunnable;
    _fixture?: PlaywrightFixtureRun;
    _defaultSlot?: PlaywrightSlot;
    _timeoutRunner?: { elapsed?: () => unknown; _timeout?: unknown };
  };
  _startTime?: unknown;
  _startWallTime?: unknown;
}

/** Playwright's deadline for "no limit" (2^31 - 1 ms): no timeout, or timeouts ignored. */
const NO_DEADLINE = 2_147_483_647;
/**
 * When the read would get less time than this (the time left minus 500 ms), a failed test's
 * inbox is not read for its attachment: so below about 700 ms left.
 */
const MIN_ATTACH_READ_MS = 200;
/** How many links, and characters of text, of each email the failure attachment holds. */
const ATTACHED_LINKS = 20;
const ATTACHED_TEXT_CHARS = 2000;

/**
 * performance.now() when the last test in this worker was done with its clock (or when this
 * module loaded): surely before the next test started.
 */
let beforeThisTest = performance.now();

/** The clock for one test: Playwright's own count when it can be read, else an estimate. */
function testClock(testInfo: TestInfo): TestClock {
  return playwrightClock(testInfo) ?? runnerClock(testInfo) ?? estimatedClock(testInfo, performance.now());
}

/**
 * Playwright 1.43 and later: the deadline of the timeout slot that runs now (the test, a
 * hook, or a fixture with a timeout of its own), exactly as Playwright counts it. It is "no
 * limit" while Playwright ignores timeouts, as after page.pause() or with PWDEBUG=1.
 * Undefined when this Playwright doesn't keep its deadline this way.
 */
function playwrightClock(testInfo: TestInfo): TestClock | undefined {
  const internals = testInfo as unknown as PlaywrightTestInfoInternals;
  const manager = internals._timeoutManager;
  const startTime = internals._startTime;
  const startWallTime = internals._startWallTime;
  if (!manager || typeof manager.currentSlotDeadline !== 'function' || '_timeoutRunner' in manager) return undefined;
  if (typeof startTime !== 'number' || !Number.isFinite(startTime)) return undefined;
  if (typeof startWallTime !== 'number' || !Number.isFinite(startWallTime)) return undefined;
  // The deadline is on Playwright's own monotonic clock, and from here on this process's
  // monotonic clock moves Playwright's on, so a change of the system time can't. Its reading
  // now: when this fixture's own setup began a moment ago (Playwright times each setup), or else
  // the test's start plus the time since then on the system clock, but never more than the
  // time since the last test was done (so a change of the system time can't add to it).
  const pairedAt = performance.now();
  const setupStart = manager._running?.start;
  const playwrightNowAtPair =
    typeof setupStart === 'number' && Number.isFinite(setupStart) && setupStart >= startTime
      ? setupStart
      : startTime + Math.min(Math.max(0, Date.now() - startWallTime), pairedAt - beforeThisTest);
  return {
    remainingMs: () => {
      let deadline: unknown;
      try {
        deadline = manager.currentSlotDeadline?.call(manager);
      } catch {
        return undefined;
      }
      if (typeof deadline !== 'number' || !Number.isFinite(deadline) || deadline >= NO_DEADLINE) return undefined;
      // Whole milliseconds, as timers and AbortSignal.timeout() want them.
      return Math.floor(deadline - (playwrightNowAtPair + (performance.now() - pairedAt)));
    },
  };
}

/**
 * Playwright 1.40 to 1.42: the timeout slot that runs now, read from Playwright's own counter
 * (its TimeoutRunner), so it is exact there too. Those versions keep afterEach hooks and
 * fixture teardown in the test's own slot (a new one, of the project's timeout, only after the
 * test timed out), and a fixture with a timeout of its own runs in a slot of its own; the
 * counter follows all of that. Its timeout is 0 while Playwright ignores timeouts, as after
 * page.pause() or with PWDEBUG=1: then there is no limit. Undefined on other versions.
 */
function runnerClock(testInfo: TestInfo): TestClock | undefined {
  const runner = (testInfo as unknown as PlaywrightTestInfoInternals)._timeoutManager?._timeoutRunner;
  if (!runner || typeof runner.elapsed !== 'function' || typeof runner._timeout !== 'number') return undefined;
  return {
    remainingMs: () => {
      let timeout: unknown;
      let elapsed: unknown;
      try {
        timeout = runner._timeout;
        elapsed = runner.elapsed?.call(runner);
      } catch {
        return undefined;
      }
      if (typeof timeout !== 'number' || !(timeout > 0) || typeof elapsed !== 'number' || !Number.isFinite(elapsed)) return undefined;
      return Math.floor(timeout - elapsed);
    },
  };
}

/**
 * The last fallback, only for a Playwright whose own count can't be read: an estimate from
 * the time since this fixture was set up, by the rules of Playwright 1.43 and later. After the
 * test body (in afterEach hooks and fixture teardown) Playwright gives a slot of its own: the
 * larger of the project's timeout and the test's. Being an estimate, it can read low: it also
 * counts worker fixtures set up for the test (such as the first browser launch), which newer
 * Playwright versions leave out of the test's time. It can also read high: inside a fixture
 * with a timeout of its own, and after auto fixtures set up before this one (with mergeTests
 * and the app's own test first). 0 or less means "not known": Playwright stops a test that
 * has really run out.
 */
function estimatedClock(testInfo: TestInfo, start: number): TestClock {
  return {
    remainingMs: () => {
      let left: number | undefined;
      if (testInfo.duration > 0) {
        const slot = testInfo.timeout > 0 && testInfo.project.timeout > 0 ? Math.max(testInfo.timeout, testInfo.project.timeout) : 0;
        left = slot > 0 ? slot - (performance.now() - (start + testInfo.duration)) : undefined;
      } else {
        left = testInfo.timeout > 0 ? testInfo.timeout - (performance.now() - start) : undefined;
      }
      // Whole milliseconds, as timers and AbortSignal.timeout() want them.
      return left !== undefined && left > 0 ? Math.floor(left) : undefined;
    },
  };
}

/**
 * Whose time runs now, for the tips on giving a wait or call more: the test's own timeout, or a
 * timeout Playwright gives on its own to a fixture that has one (`{ timeout }`), to a beforeAll
 * or afterAll hook, or (1.43 and later) to the afterEach hooks and fixture teardown after the
 * test. Read from Playwright's timeout manager (1.40 and later), else the test's timeout. @internal
 */
export function timeLimit(testInfo: TestInfo): TimeLimit {
  const manager = (testInfo as unknown as PlaywrightTestInfoInternals)._timeoutManager;
  // From 1.59 a second test.slow() gives no more time; before that, each one tripled it again.
  const slow = manager?._slow === true;
  const ofTest: TimeLimit = { kind: 'test', ms: testInfo.timeout > 0 ? testInfo.timeout : undefined, slow };
  let slot: PlaywrightSlot | undefined;
  let testSlot: unknown;
  let runnable: PlaywrightRunnable | undefined;
  try {
    if (manager && typeof manager.defaultSlot === 'function') {
      testSlot = manager.defaultSlot();
      runnable = manager._running?.runnable;
      slot = manager._running ? manager._running.slot : undefined;
    } else if (manager?._runnable) {
      testSlot = manager._defaultSlot;
      runnable = { ...manager._runnable, fixture: manager._fixture };
      slot = manager._fixture?.slot || manager._runnable.slot || manager._defaultSlot;
    }
  } catch {
    return ofTest;
  }
  if (!slot || typeof slot !== 'object' || slot === testSlot) return ofTest;
  const ms = typeof slot.timeout === 'number' && slot.timeout > 0 ? slot.timeout : undefined;
  const fixture = runnable?.fixture;
  const title = typeof fixture?.title === 'string' && fixture.title !== '' ? fixture.title : undefined;
  // A fixture with a timeout of its own: its setup and teardown share that timeout.
  if (fixture?.slot === slot) return { kind: 'fixture', ms, name: title, slow };
  const type = runnable?.type;
  if (type === 'beforeAll' || type === 'afterAll' || type === 'beforeEach' || type === 'afterEach') return { kind: 'hook', ms, name: `${type} hook`, slow };
  // After the test (1.43 and later): a fixture with no timeout of its own, torn down in the time
  // Playwright gives the afterEach hooks and teardown.
  if (title !== undefined) return { kind: 'hook', ms, name: `${fixture?.phase === 'teardown' ? 'teardown' : 'setup'} of the fixture ${JSON.stringify(title)}`, slow };
  return { kind: 'hook', ms, slow };
}

/**
 * What a wait the test left running gives once the test has ended: a promise that never
 * settles. A new one each time, so that nothing holds on to it: the stopped wait, and every
 * `.then()` the test put on it, can then be freed.
 */
function never(): Promise<never> {
  return new Promise<never>(() => {});
}

/** The error for a wait started through the quickinbox fixture of a test that has ended. */
function endedTestError(title: string): QuickInboxError {
  return new QuickInboxError(
    `${title}: this comes from the quickinbox fixture of a test that has already ended (the client itself, ` +
      "or an inbox or phone made through it), so it can't wait any more. Use the inbox, phone or quickinbox " +
      'fixture of the test that waits. To share one between tests, make it with a client of your own, with the ' +
      'settings of your quickinboxOptions, for example in beforeAll: ' +
      "`const quickinbox = new QuickInbox({ namespace: 'acme7x' }); inbox = await quickinbox.createInbox();`. " +
      "Its waits can't see the test's timeout: give them a { timeout } shorter than the test's.",
    { code: 'ABORTED' },
  );
}

/**
 * Playwright's `test` with QuickInbox fixtures: `inbox`, `phone` and `quickinbox`.
 *
 * To combine it with your own fixtures, extend it (`test.extend({...})`), or use
 * `mergeTests(test, yourTest)`.
 *
 * @example
 * import { test, expect } from '@quickinbox/playwright';
 *
 * test('sign up', async ({ page, inbox }) => {
 *   await page.getByLabel('Email').fill(inbox.address);
 *   await page.getByRole('button', { name: 'Sign up' }).click();
 *   const code = await inbox.waitForCode();
 * });
 */
export const test: QuickInboxTestType = base.extend<QuickInboxFixtures & InternalFixtures>({
  quickinboxOptions: [{}, { option: true }],

  // The test's clock, so a wait can end with a clear message before Playwright's own
  // timeout stops the test. Set up before the other QuickInbox fixtures (auto), for a
  // Playwright where it is only an estimate.
  _quickinboxClock: [
    async ({}, use, testInfo) => {
      try {
        await use(testClock(testInfo));
      } finally {
        beforeThisTest = performance.now();
      }
    },
    { auto: true },
  ],

  quickinbox: async ({ quickinboxOptions, _quickinboxClock }, use, testInfo) => {
    const controller = new AbortController();
    const running = new Map<number, string>();
    let nextWait = 0;
    let ended = false;
    const runtime: Runtime = {
      // Awaited at every layer, so Playwright finds the test's own line for the step and its error.
      step: async (title, body, location) => await base.step(title, body, location ? { box: true, location } : { box: true }),
      remainingMs: () => (ended ? undefined : _quickinboxClock.remainingMs()),
      // As it is now: test.setTimeout() and test.slow() change it while the test runs.
      timeLimit: () => (ended ? undefined : timeLimit(testInfo)),
      signal: controller.signal,
      track: <T>(title: string, start: () => Promise<T>): Promise<T> => {
        if (ended) return Promise.reject(endedTestError(title));
        const id = nextWait++;
        running.set(id, title);
        let wait: Promise<T>;
        try {
          wait = start();
        } catch (error) {
          running.delete(id);
          return Promise.reject(error);
        }
        // Settles as the wait does, but only while the test runs: a wait the test left
        // running, stopped when it ends, never settles, so it can't fail a later test.
        // An async function that awaits the wait, so an error's stack still reaches the test's line.
        const guarded = async (): Promise<T> => {
          let value: T;
          try {
            value = await wait;
          } catch (error) {
            running.delete(id);
            if (ended) await never();
            throw error;
          }
          running.delete(id);
          if (ended) await never();
          return value;
        };
        return guarded();
      },
    };
    await use(new QuickInbox(quickinboxOptions, { runtime }));
    // Waits the test started but never awaited stop now. Plain calls, such as a clean-up
    // delete, are not stopped.
    const stillRunning = [...running.values()];
    ended = true;
    controller.abort(new Error('the test ended while this wait was still running'));
    if (stillRunning.length > 0) {
      testInfo.annotations.push({
        type: 'quickinbox',
        description: `Stopped ${stillRunning.length === 1 ? 'a wait' : `${stillRunning.length} waits`} still running when the test ended: ${stillRunning.join('; ')}`,
      });
    }
  },

  inbox: async ({ quickinbox, _quickinboxClock }, use, testInfo) => {
    const inbox = await quickinbox.createInbox({ label: testInfo.title });
    await use(inbox);
    if (testInfo.status !== testInfo.expectedStatus) {
      // On failure, attach what reached the inbox, to see at a glance what the app sent.
      // Bounded by the time teardown has left, so the attachment can't make the test time out.
      const left = _quickinboxClock.remainingMs();
      const budgetMs = left === undefined ? 10_000 : Math.min(10_000, Math.floor(left - 500));
      let summary: Record<string, unknown>;
      try {
        if (budgetMs < MIN_ATTACH_READ_MS) throw new Error('the test had no time left to read it');
        const emails = await inbox.getEmails({ signal: AbortSignal.timeout(budgetMs) });
        summary = {
          address: inbox.address,
          createdAt: inbox.createdAt.toISOString(),
          emails: emails.map((email) => ({
            id: email.id,
            receivedAt: email.receivedAt.toISOString(),
            from: email.from,
            subject: email.subject,
            code: email.code,
            // The first links and the start of the text: linkCount and textLength say how much
            // there is when there is more.
            links: email.links.slice(0, ATTACHED_LINKS),
            linkCount: email.links.length > ATTACHED_LINKS ? email.links.length : undefined,
            text: email.text.slice(0, ATTACHED_TEXT_CHARS),
            textLength: email.text.length > ATTACHED_TEXT_CHARS ? email.text.length : undefined,
            truncated: email.truncated || undefined,
          })),
        };
      } catch (error) {
        summary = {
          address: inbox.address,
          createdAt: inbox.createdAt.toISOString(),
          error: `Could not read the inbox: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      await testInfo.attach('quickinbox-inbox.json', { body: JSON.stringify(summary, null, 2), contentType: 'application/json' });
    }
  },

  phone: async ({ quickinbox }, use) => {
    await use(await quickinbox.sms.getPhone());
  },
}) as unknown as QuickInboxTestType;

export { expect };
