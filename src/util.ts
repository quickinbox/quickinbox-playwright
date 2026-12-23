import { createHash, randomBytes } from 'node:crypto';
import { QuickInboxError } from './errors.js';

/** A string ("contains", any case) or a regular expression. */
export type TextMatcher = string | RegExp;

/** Reads an environment variable; empty or blank counts as not set. */
export function readEnv(name: string): string | undefined {
  if (typeof process === 'undefined' || !process.env) return undefined;
  const value = process.env[name];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** True when `value` matches: a string matches if `value` contains it (any case). */
export function matchesText(value: string | undefined | null, matcher: TextMatcher | undefined): boolean {
  if (matcher === undefined) return true;
  const haystack = value ?? '';
  if (typeof matcher === 'string') return haystack.toLowerCase().includes(matcher.toLowerCase());
  // A RegExp with the g or y flag keeps state between test() calls: use a copy without them.
  const flags = matcher.flags.replace(/[gy]/g, '');
  return new RegExp(matcher.source, flags).test(haystack);
}

/** Short human text for a matcher, for error messages. */
export function describeMatcher(matcher: TextMatcher): string {
  return typeof matcher === 'string' ? JSON.stringify(matcher) : String(matcher);
}

/**
 * Turns a Date or a number into milliseconds since 1970.
 * Numbers below 100 billion are read as seconds (Unix time), bigger ones as milliseconds.
 * A time before 1970, even one too early for a Date, counts as 1970: nothing on QuickInbox is
 * older, so it means "from the start".
 */
export function toEpochMs(value: Date | number, optionName: string): number {
  const ms = value instanceof Date ? value.getTime() : Math.abs(value) < 1e11 ? value * 1000 : value;
  if (!Number.isFinite(ms)) {
    throw new QuickInboxError(`"${optionName}" must be a Date or a time in milliseconds.`, { code: 'INVALID_ARGUMENT' });
  }
  return Math.max(0, ms);
}

/** The longest delay one setTimeout can hold (about 24.8 days): Node fires a longer one at once. */
export const MAX_TIMER_MS = 2_147_483_647;

/**
 * setTimeout for any delay: one longer than a timer can hold is waited out in parts.
 * `unref`: the timer doesn't keep the process alive.
 */
export function startTimer(fn: () => void, ms: number, options: { unref?: boolean } = {}): { clear(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleared = false;
  const arm = (rest: number): void => {
    timer = setTimeout(
      () => {
        if (cleared) return;
        if (rest > MAX_TIMER_MS) arm(rest - MAX_TIMER_MS);
        else fn();
      },
      Math.min(Math.max(0, rest), MAX_TIMER_MS),
    );
    if (options.unref && typeof timer === 'object' && timer !== null && 'unref' in timer) timer.unref();
  };
  arm(ms);
  return {
    clear: () => {
      cleared = true;
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

/** Waits `ms` milliseconds; rejects at once if `signal` is aborted. `what` names the pause in that error. */
export function sleep(ms: number, signal?: AbortSignal, what: 'wait' | 'request' = 'wait'): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal, what));
      return;
    }
    const timer = startTimer(done, ms);
    function done(): void {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }
    function onAbort(): void {
      timer.clear();
      reject(abortError(signal, what));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** The error for a wait or request stopped through its signal. */
export function abortError(signal: AbortSignal | undefined, what: 'wait' | 'request' = 'request'): QuickInboxError {
  const reason: unknown = signal?.reason;
  const why = reasonLine(reason);
  return new QuickInboxError(`The QuickInbox ${what} was cancelled${why ? `: ${why}` : ''}.`, { code: 'ABORTED', cause: reason });
}

/**
 * The first line of a cancel's reason, without its closing full stop, for the message (the whole
 * reason stays the error's cause). A reason that can't be read as text gives nothing.
 */
function reasonLine(reason: unknown): string {
  let text = '';
  try {
    text = reason instanceof Error ? String(reason.message) : reason === undefined ? '' : String(reason);
  } catch {
    return '';
  }
  return truncate((text.split('\n')[0] ?? '').trim().replace(/[.:;,\s]+$/, ''), 200);
}

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';

/**
 * Random lowercase letters. Letters only, so a random tag can never look like a
 * one-time code when an app repeats the address in its email.
 */
export function randomLetters(length: number): string {
  const bytes = randomBytes(length * 2);
  let out = '';
  for (let i = 0; i < bytes.length && out.length < length; i++) {
    const byte = bytes[i] as number;
    // 234 = 9 * 26: skip the top values so every letter is equally likely.
    if (byte < 234) out += LETTERS[byte % 26];
  }
  return out.length === length ? out : out + randomLetters(length - out.length);
}

/** "Sign up sends a code ✓" -> "sign-up-sends-a-code" (ASCII letters, digits and dashes). */
export function slugify(text: string, maxLength: number): string {
  const slug = text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug.length <= maxLength) return slug;
  // Cut between words when that keeps at least half the room.
  const head = slug.slice(0, maxLength + 1);
  const lastDash = head.lastIndexOf('-');
  return (lastDash > maxLength / 2 ? head.slice(0, lastDash) : slug.slice(0, maxLength)).replace(/-+$/g, '');
}

/** Kept free before a test's own timeout, so this package's clearer error comes first. */
export const TEST_TIMEOUT_MARGIN_MS = 1500;

/**
 * The clock for deadlines and durations (milliseconds, not a time of day). It only moves
 * forward, so a change of the system time (an NTP step, a VM resumed) can't stretch a wait or
 * cut it short. Times of day (when an email arrived, a `since`) stay on Date.now(), and are put
 * on QuickInbox's clock afresh when this machine's clock moved (HttpClient.refreshClock, which
 * fails rather than leave them on the old clock; a move under a second widens what is known of
 * QuickInbox's clock instead).
 */
export function monotonicNow(): number {
  return performance.now();
}

/**
 * This machine's system clock minus its monotonic clock (Date.now() - monotonicNow()): it moves
 * only when the system clock moves (a step, or the machine slept). The two clocks are read again
 * when something came between the two reads (the thread was put aside, or garbage collection
 * ran), so that a pause can't look like a move: left with the system clock's whole milliseconds,
 * two readings then differ by less than 1.5 ms unless the clock moved.
 */
export function wallMinusMonotonic(): number {
  let before = monotonicNow();
  let wall = Date.now();
  let after = monotonicNow();
  for (let tries = 1; after - before > 0.5 && tries < 5; tries++) {
    before = monotonicNow();
    wall = Date.now();
    after = monotonicNow();
  }
  return wall - (before + after) / 2;
}
/** Kept free even when the test has little time left: enough for an error to reach the test first. */
const LAST_MOMENT_MS = 200;

/**
 * How long a wait or call may run in a test that has `remainingMs` left: until 1.5 s before the
 * test's own timeout, and at least 1 s while the test has that long, but never closer to the
 * timeout than 200 ms. 0 when the test has less than that left.
 */
export function timeInTest(remainingMs: number): number {
  return Math.max(0, Math.min(Math.max(1000, remainingMs - TEST_TIMEOUT_MARGIN_MS), remainingMs - LAST_MOMENT_MS));
}

/** A number of milliseconds as code writes it: 240000 is "240_000". */
export function codeNumber(ms: number): string {
  return String(Math.round(ms)).replace(/\B(?=(\d{3})+(?!\d))/g, '_');
}

/** A time in a tip: at least 2 minutes, and twice `ms`, in whole tens of seconds. */
function moreThan(ms: number | undefined): number {
  return ms !== undefined && Number.isFinite(ms) && ms > 0 ? Math.max(120_000, Math.ceil((2 * ms) / 10_000) * 10_000) : 120_000;
}

/** The { timeout } for a wait's "wait longer" tip: longer than the `requestedMs` it had. */
export function longerTimeout(requestedMs: number): string {
  return `{ timeout: ${codeNumber(moreThan(requestedMs))} }`;
}

/**
 * Whose time a wait or call has inside a Playwright test, for the tips on giving it more.
 * Playwright times most of a test by the test's own timeout, but a fixture with a timeout of
 * its own runs on that timeout, a beforeAll or afterAll hook on one of its own, and (from
 * Playwright 1.43) the afterEach hooks and fixture teardown after the test on one they share.
 */
export interface TimeLimit {
  /**
   * 'test': the test's own timeout (the test, its beforeEach hooks, and fixtures with no
   * timeout of their own). 'fixture': the timeout of the fixture `name`, which has one of its
   * own. 'hook': the time Playwright gives `name` ("afterEach hook", "beforeAll hook") on its own.
   */
  kind: 'test' | 'fixture' | 'hook';
  /** That timeout in milliseconds, when known. */
  ms?: number;
  /** For 'fixture', the fixture's name; for 'hook', what runs. */
  name?: string;
  /** True when the test is already slow and test.slow() would give it no more time (Playwright 1.59 and later). */
  slow?: boolean;
}

/** The words for whose time a wait or call had in a test, and how to give it more. */
export interface TimeWords {
  /** "the test", "the fixture "user"", "the afterEach hook". */
  who: string;
  /** "the test's own timeout", "the timeout of the fixture "user"". */
  timeout: string;
  /** "give the test more time with test.setTimeout(120_000) or test.slow() (the test's timeout is 60 s now)". */
  tip: string;
}

/**
 * Whose time ran out, and what gives it more: test.setTimeout() with more than it has, or
 * test.slow() while the test isn't slow yet; a larger { timeout } for a fixture with one of
 * its own; test.setTimeout() at the start of a hook that has a time of its own.
 */
export function timeWords(limit: TimeLimit | undefined): TimeWords {
  const ms = limit?.ms;
  const now = ms !== undefined && Number.isFinite(ms) && ms > 0 ? formatDuration(ms) : undefined;
  const more = codeNumber(moreThan(ms));
  if (limit?.kind === 'fixture') {
    const who = limit.name ? `the fixture ${JSON.stringify(limit.name)}` : 'the fixture it runs in';
    return {
      who,
      timeout: `the timeout of ${who}`,
      tip: `give ${who} more time with a larger timeout of its own, such as { timeout: ${more} }${now ? ` (it is ${now} now)` : ''}`,
    };
  }
  if (limit?.kind === 'hook') {
    const who = `the ${limit.name || 'hook'}`;
    return {
      who,
      timeout: `the timeout of ${who}`,
      tip: `give ${who} more time with test.setTimeout(${more}) at its start${now ? ` (its timeout is ${now} now)` : ''}`,
    };
  }
  // Playwright (1.59 and later) makes a test slow only once: a second test.slow() gives it no more time.
  const slow = limit?.slow === true;
  const state = now ? ` (the test's timeout is ${now} now${slow ? ', and the test is already slow' : ''})` : slow ? ' (the test is already slow)' : '';
  return {
    who: 'the test',
    timeout: "the test's own timeout",
    tip: `give the test more time with test.setTimeout(${more})${slow ? '' : ' or test.slow()'}${state}`,
  };
}

/** `text` with its first letter in capitals, to start a sentence. */
export function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * A duration for messages: "850 ms", "4 s", "12.5 s", "2 min", "3.5 h". Rounded once, to the
 * tenth of its unit, so a value just under a unit's edge reads as the next one ("2 min", not "120.0 s").
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return 'no time limit';
  if (Math.round(ms) < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const tenth = (value: number): string => (Number.isInteger(value) ? String(value) : value.toFixed(1));
  const seconds = Math.round(ms / 100) / 10;
  if (seconds < 120) return `${tenth(seconds)} s`;
  const minutes = Math.round(seconds / 6) / 10;
  if (minutes < 120) return `${tenth(minutes)} min`;
  const hours = Math.round(minutes / 6) / 10;
  if (hours < 48) return `${tenth(hours)} h`;
  return `${tenth(Math.round(hours / 2.4) / 10)} days`;
}

/**
 * A moment for messages, in UTC: its time of day, with its date in front when that is not today
 * (in UTC), so a time from another day never reads as today's.
 */
export function clockTime(ms: number, now: number = Date.now()): string {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return 'an unknown time';
  const [, day, time] = /^(.+)T(\d\d:\d\d:\d\d)/.exec(date.toISOString()) ?? [];
  const today = Number.isFinite(now) ? new Date(now).toISOString().slice(0, 10) : undefined;
  return day === today ? `${time} UTC` : `${day} ${time} UTC`;
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** A short fingerprint of an API key, so caches never keep the key itself as a lookup name. */
export function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/**
 * Validates a time option: a finite number of milliseconds, at least `min` (default 0).
 * Strings, NaN (as from Number(undefined)) and negative values are refused.
 */
export function checkMs(value: number | undefined, optionName: string, min = 0, max = Number.POSITIVE_INFINITY): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    const range = Number.isFinite(max) ? `from ${min} to ${max} (about ${formatDuration(max)})` : `(${min} or more)`;
    throw new QuickInboxError(`"${optionName}" must be a number of milliseconds ${range}, got ${describeValue(value)}.`, {
      code: 'INVALID_ARGUMENT',
    });
  }
  return value;
}

/**
 * Validates a wait's `timeout`: like checkMs, where 0 means "no limit of its own"
 * (as in Playwright), returned as Infinity.
 */
export function checkWaitTimeout(value: number | undefined, optionName = 'timeout'): number | undefined {
  const ms = checkMs(value, optionName);
  return ms === 0 ? Number.POSITIVE_INFINITY : ms;
}

/** A wrong time value, for messages: NaN, -1 and Infinity as they are, the rest as describeKind() says. */
function describeValue(value: unknown): string {
  return typeof value === 'string' ? `the text ${JSON.stringify(value)}` : typeof value === 'number' ? String(value) : describeKind(value);
}

/**
 * A method's options: {} when none are given (undefined or null). Anything but an object (a
 * string, a number, an array...) is refused with INVALID_ARGUMENT, with `example` as a hint.
 */
export function optionsOf<T extends object>(value: T | null | undefined, method: string, example: string): T {
  if (value === undefined || value === null) return {} as T;
  if (typeof value !== 'object' || Array.isArray(value) || value instanceof RegExp || value instanceof Date) {
    // A string here could be a secret passed in the wrong place, such as the API key: never shown.
    const got = typeof value === 'string' ? 'a string' : describeKind(value);
    // A Date given bare, where a time goes in `since`.
    const since = value instanceof Date && example.includes('since') ? ' To give a time, pass it as { since: date }.' : '';
    throw new QuickInboxError(`${method} takes its options as an object, such as ${example}, got ${got}.${since}`, { code: 'INVALID_ARGUMENT' });
  }
  return value;
}

/** Validates a `signal` option: undefined, null or an AbortSignal. */
export function checkSignal(value: unknown): void {
  if (value === undefined || value === null || isSignal(value)) return;
  throw new QuickInboxError(
    `"signal" must be an AbortSignal, such as a controller's signal or AbortSignal.timeout(5000), got ${describeKind(value)}.`,
    { code: 'INVALID_ARGUMENT' },
  );
}

/** An AbortSignal, also one from another realm or a polyfill. */
function isSignal(value: unknown): value is AbortSignal {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as AbortSignal).aborted === 'boolean' &&
    typeof (value as AbortSignal).addEventListener === 'function' &&
    typeof (value as AbortSignal).removeEventListener === 'function'
  );
}

/** One signal that aborts when any of the given ones does (undefined when none is given). */
export function anySignal(...signals: Array<AbortSignal | null | undefined>): AbortSignal | undefined {
  for (const signal of signals) checkSignal(signal);
  const list = signals.filter((s): s is AbortSignal => s !== undefined && s !== null);
  if (list.length <= 1) return list[0];
  const any = (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  // AbortSignal.any() takes only this realm's own signals: others are joined by hand below.
  if (typeof any === 'function' && list.every((s) => s instanceof AbortSignal)) return any.call(AbortSignal, list);
  // Node.js before 20.3 has no AbortSignal.any.
  const controller = new AbortController();
  for (const signal of list) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true, signal: controller.signal });
  }
  return controller.signal;
}

/** Validates a filter option: undefined, a string or a regular expression. */
export function checkMatcher(value: unknown, optionName: string): void {
  if (value === undefined || typeof value === 'string' || value instanceof RegExp) return;
  throw new QuickInboxError(`"${optionName}" must be a string or a regular expression, got ${describeKind(value)}.`, {
    code: 'INVALID_ARGUMENT',
  });
}

/** True for an object (not null, an array or a function). @internal */
export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The error for an object of this package made with `new` and the wrong arguments: the package
 * makes these itself. `from` says where to get one. @internal
 */
export function madeByThePackage(what: string, from: string): QuickInboxError {
  return new QuickInboxError(`${what} is made by this package: ${from}.`, { code: 'INVALID_ARGUMENT' });
}

/** Throws INVALID_ARGUMENT unless `value` is undefined, true or false. @internal */
export function checkFlag(value: unknown, optionName: string): void {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new QuickInboxError(`"${optionName}" must be true or false, got ${describeKind(value)}.`, { code: 'INVALID_ARGUMENT' });
  }
}

/** True for an object with an `id`, such as an Email or a text message passed whole (not a Date, an array or a RegExp). */
function hasId(value: unknown): boolean {
  return isObject(value) && !(value instanceof Date) && !(value instanceof RegExp) && 'id' in value;
}

/** Validates an email id: a non-empty string (as in email.id). */
export function checkEmailId(id: unknown): string {
  if (typeof id === 'string') {
    const clean = id.trim();
    if (clean !== '' && clean !== '.' && clean !== '..') return clean;
  }
  const hint = hasId(id) ? ' Pass email.id, not the email itself.' : '';
  throw new QuickInboxError(`An email id must be a non-empty string such as email.id, got ${describeKind(id)}.${hint}`, {
    code: 'INVALID_ARGUMENT',
  });
}

/** Validates a text message id: digits (as in sms.id). */
export function checkSmsId(id: unknown): string {
  const text = typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 ? String(id) : typeof id === 'string' ? id.trim() : '';
  if (/^\d+$/.test(text)) return text;
  const hint = hasId(id) ? ' Pass sms.id, not the message itself.' : '';
  throw new QuickInboxError(`A text message id is a number such as sms.id, got ${describeKind(id)}.${hint}`, { code: 'INVALID_ARGUMENT' });
}

/** What a wrong value is, for messages: "null", "an array", "a Date", '"text"', "number 5"... */
export function describeKind(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'an array';
  if (value instanceof RegExp) return String(value);
  if (value instanceof Date) return 'a Date';
  if (typeof value === 'object') return 'an object';
  if (typeof value === 'function') return 'a function';
  if (typeof value === 'string') return JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value);
  return `${typeof value} ${String(value)}`;
}

/**
 * QuickInbox's own time (in ms) of each receivedAt Date this package made, so a `since` built from
 * one stays exact on QuickInbox's clock, also after this machine's clock changed.
 */
const serverTimes = new WeakMap<Date, { localMs: number; serverMs: number }>();

/** Remembers QuickInbox's time for a receivedAt Date this package made. @internal */
export function rememberServerTime(date: Date, serverMs: number): void {
  serverTimes.set(date, { localMs: date.getTime(), serverMs });
}

/** QuickInbox's time for `since` when it is such a Date, unchanged; else undefined. @internal */
export function knownServerTime(since: unknown): number | undefined {
  if (!(since instanceof Date)) return undefined;
  const known = serverTimes.get(since);
  return known !== undefined && known.localMs === since.getTime() ? known.serverMs : undefined;
}
