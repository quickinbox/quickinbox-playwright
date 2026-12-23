import type { HttpClient } from './http.js';
import type { CallerLocation } from './location.js';
import { capitalized, checkWaitTimeout, formatDuration, monotonicNow, timeInTest, timeWords, type TimeLimit } from './util.js';

/** Hooks the Playwright fixtures give the client. The plain client uses the defaults. */
export interface Runtime {
  /**
   * Runs one wait, shown as a step in the Playwright report when running inside a test.
   * `location` is where the user's code started the wait.
   */
  step<T>(title: string, body: () => Promise<T>, location?: CallerLocation): Promise<T>;
  /** Milliseconds left before the current test times out, or undefined outside a test (or with no timeout). */
  remainingMs(): number | undefined;
  /**
   * Whose time runs now (the test's, or a fixture's or hook's own), with its whole timeout, for
   * the tips about giving it more; undefined when not known.
   */
  timeLimit?(): TimeLimit | undefined;
  /**
   * Aborted when the test ends, so a wait the test left running stops then. Only waits
   * use it: a plain API call, such as a clean-up delete, is left to finish.
   */
  signal?: AbortSignal;
  /**
   * Runs one wait (`start`) for the test. While the test runs, the promise it returns
   * settles as the wait does. Once the test has ended it never settles, so a wait the test
   * left running can't fail a later test. A wait started after the test ended fails at once.
   */
  track?<T>(title: string, start: () => Promise<T>): Promise<T>;
}

/** Runs a wait through the runtime's `track`, when it has one. */
export function trackWait<T>(runtime: Runtime, title: string, start: () => Promise<T>): Promise<T> {
  return runtime.track ? runtime.track(title, start) : start();
}

export const plainRuntime: Runtime = {
  step: (_title, body) => body(),
  remainingMs: () => undefined,
};

/** What every part of the client shares. */
export interface ClientContext {
  http: HttpClient;
  /** Default time to wait for an email or SMS, in milliseconds (Infinity: no limit of its own). */
  timeout: number;
  /** First pause between two checks for new mail, in milliseconds. */
  pollInterval: number;
  runtime: Runtime;
}

export interface ResolvedTimeout {
  ms: number;
  /** The time the caller asked for (or the default). */
  requestedMs: number;
  /**
   * Set when the test's own timeout (or that of the fixture or hook the wait runs in) made the
   * wait shorter than asked: what it had left.
   */
  cappedBy?: number;
  /** With cappedBy: whose time that was, with its whole timeout, when known. */
  limit?: TimeLimit;
}

/**
 * The time a wait may take: what was asked (or the default), but never past the test's
 * own timeout (see timeInTest). `timeout: 0` means no limit of its own (as in Playwright).
 */
export function resolveTimeout(context: ClientContext, requested: number | undefined): ResolvedTimeout {
  const wanted = checkWaitTimeout(requested) ?? context.timeout;
  const remaining = context.runtime.remainingMs();
  if (remaining === undefined) return { ms: wanted, requestedMs: wanted };
  const allowed = timeInTest(remaining);
  return allowed < wanted
    ? { ms: allowed, requestedMs: wanted, cappedBy: remaining, limit: context.runtime.timeLimit?.() }
    : { ms: wanted, requestedMs: wanted };
}

/** A note for timeout errors when the test's own timeout (or a fixture's or hook's) cut the wait short. */
export function cappedNote(timeout: ResolvedTimeout): string {
  if (timeout.cappedBy === undefined) return '';
  const words = timeWords(timeout.limit);
  return `\nThe wait stopped early because ${words.who} itself had only ${formatDuration(timeout.cappedBy)} left. ${capitalized(words.tip)}.`;
}

/** Details every wait's TIMEOUT error carries about its time. */
export function timeoutDetails(timeout: ResolvedTimeout): Record<string, unknown> {
  return {
    // Whole milliseconds: a wait the test's time cut short has a fraction from the monotonic clock.
    timeoutMs: Number.isFinite(timeout.ms) ? Math.round(timeout.ms) : null,
    requestedTimeoutMs: Number.isFinite(timeout.requestedMs) ? Math.round(timeout.requestedMs) : null,
    cappedByTestTimeout: timeout.cappedBy !== undefined,
  };
}

/** The next base pause between checks: start at the poll interval, then slowly back off. */
export function nextInterval(current: number, base: number): number {
  return Math.min(Math.round(current * 1.25), Math.max(3000, base));
}

/**
 * The pause before the next check, from the rate-limit headers of the answer just read.
 * QuickInbox counts requests in a sliding window, so instead of stopping until the window
 * "ends", what is left of the budget is spread over what is left of the window. A little
 * random jitter keeps parallel workers from checking in lockstep.
 */
export function pauseBeforeNextCheck(interval: number, http: HttpClient): number {
  let pause = interval;
  const limit = http.rateLimit;
  if (limit && limit.limit > 0) {
    const ageMs = monotonicNow() - limit.readAt;
    if (ageMs < 60_000 && limit.remaining <= limit.limit * 0.2) {
      const windowLeftMs = Math.max(1000, limit.resetSeconds * 1000 - ageMs);
      pause = Math.max(pause, Math.min(5000, windowLeftMs / Math.max(1, limit.remaining)));
    }
  }
  return Math.round(pause * (0.9 + Math.random() * 0.2));
}
