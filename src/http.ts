import { inspect } from 'node:util';
import { QuickInboxError, type QuickInboxErrorCode } from './errors.js';
import {
  abortError,
  capitalized,
  checkSignal,
  formatDuration,
  monotonicNow,
  sleep,
  startTimer,
  timeInTest,
  timeWords,
  truncate,
  wallMinusMonotonic,
  type TimeLimit,
} from './util.js';

declare const __PACKAGE_VERSION__: string | undefined;

/** Version of this package, filled in at build time. */
export const PACKAGE_VERSION: string = typeof __PACKAGE_VERSION__ === 'string' ? __PACKAGE_VERSION__ : '0.0.0-dev';

export const WORKSPACE_URL = 'https://quickinbox.net/business-workspace';
export const SIGNUP_URL = 'https://quickinbox.net/business-signup?utm_source=github&utm_medium=plugin';
export const DOCS_URL = 'https://quickinbox.net/business-api-docs';
/** The API's own address, the default base URL. */
export const DEFAULT_BASE_URL = 'https://quickinbox.net';

export type QueryValue = string | number | boolean | undefined;

export interface RequestOptions {
  query?: Record<string, QueryValue>;
  body?: unknown;
  signal?: AbortSignal;
  /**
   * Time (on monotonicNow()) by which this call must be over, for calls made inside a wait.
   * Each try then gets only the time that is left, and running out of it throws a
   * deadline error (see isDeadlineError) instead of a network error.
   * Without it, retries and rate-limit waits stop after about a minute (or before the
   * test's own timeout), and each try gets its own timeout (by default the client's
   * requestTimeout), cut to what is left of the test's time, and after a pause for a rate
   * limit, for a call that may be repeated, to what is left of the call's time.
   */
  deadline?: number;
  /** Retry network errors and 5xx answers. Only for calls that are safe to repeat. */
  retry?: boolean;
  /** Statuses returned to the caller instead of thrown. */
  acceptStatuses?: number[];
  /** Give the body as bytes (for file downloads) instead of parsed JSON. */
  binary?: boolean;
  /**
   * For a binary request: the content type of the file asked for, such as "application/pdf". A
   * web page answering in its place (an HTML answer for a file that isn't HTML) is told like any
   * answer that isn't QuickInbox's.
   */
  binaryType?: string;
  /** Time limit for one try of this request, in milliseconds (default: the client's requestTimeout). */
  timeout?: number;
  /** Filled in with what the call's tries and pauses took, for wait messages. */
  stats?: RequestStats;
  /**
   * Return any answer of QuickInbox's own as it is, whatever its status, without retrying or
   * waiting it out: for a call that only needs an answer's headers (its Date).
   */
  anyOwnAnswer?: boolean;
  /**
   * What a 2xx answer must hold for this call: `wanted` names it (such as 'a list of
   * namespaces') and `holds` checks it. A 2xx JSON object without it did not come from
   * QuickInbox as it is today: it is reported with wrongAnswerError, and, like any answer
   * that isn't QuickInbox's, it never moves the reading of QuickInbox's clock.
   */
  expect?: AnswerCheck;
}

/** What a 2xx answer must hold (see RequestOptions.expect). */
export interface AnswerCheck {
  wanted: string;
  holds: (data: Record<string, unknown>) => boolean;
  /** The call as messages name it, such as 'GET /api/business/mail/:id' (default: its method and path). */
  where?: string;
}

/** Which limit an HTTP 429 came from, as QuickInbox's answer tells it. */
export type RateLimitKind = 'key' | 'address' | 'sending' | 'newAccount' | 'other';

/**
 * What the requests of a call or a wait took. Each request adds to it, so one object can
 * gather a whole check. @internal
 */
export interface RequestStats {
  /** The slowest single try, from sending it to reading the whole answer, in milliseconds. */
  slowestTryMs: number;
  /** HTTP 429 answers ("too many requests") that QuickInbox itself sent. */
  rateLimited: number;
  /** Time spent waiting out those 429 answers, in milliseconds. */
  rateLimitWaitMs: number;
  /** Which of QuickInbox's limits the last of them came from. */
  rateLimitKind?: RateLimitKind;
  /** HTTP 429 answers that did not come from the QuickInbox API (a proxy's, or Cloudflare's). */
  foreignRateLimited: number;
  /** Time spent waiting out those, in milliseconds. */
  foreignRateLimitWaitMs: number;
  /** Who most likely sent the last of them, and what to do about it. */
  foreignRateLimitHint?: string;
}

/** @internal */
export function newRequestStats(): RequestStats {
  return { slowestTryMs: 0, rateLimited: 0, rateLimitWaitMs: 0, foreignRateLimited: 0, foreignRateLimitWaitMs: 0 };
}

export interface ApiResponse<T> {
  status: number;
  data: T;
  headers: Headers;
  /** How many times the request was sent (more than 1 after a retry). */
  attempts: number;
  /**
   * True when an earlier try of this call may have reached QuickInbox and done its work
   * before it failed: it timed out or lost its connection after it was sent, or got a 5xx
   * answer. Tries refused with 429, tries that never left this machine, and Cloudflare's
   * check for web browsers (which never passes a request on) don't count.
   */
  uncertain: boolean;
}

export interface RateLimitState {
  limit: number;
  remaining: number;
  /** Seconds until the current window ends, as QuickInbox reported it at `readAt`. */
  resetSeconds: number;
  /** When this was read (monotonicNow()). */
  readAt: number;
}

export interface HttpClientConfig {
  apiKey: string;
  /** Where the key came from, for error messages: "the apiKey option" or "QUICKINBOX_API_KEY". */
  apiKeySource: string;
  /** The API's origin, for example https://quickinbox.net (no path, no trailing slash). */
  baseUrl: string;
  /** Where the base URL came from, for error messages; undefined for the default. */
  baseUrlSource?: string;
  requestTimeout: number;
  fetch: typeof fetch;
  /** The fetch function as the user gave it (or the global one): clock readings are kept per fetch. */
  fetchIdentity: object;
  /** Milliseconds left before the current test times out, or undefined outside a test. */
  remainingMs?: () => number | undefined;
  /**
   * Whose time runs now (the test's, or a fixture's or hook's own), with its whole timeout, for
   * the tip about giving it more; undefined when not known.
   */
  timeLimit?: () => TimeLimit | undefined;
  /** How long a call outside a wait may take with its retries (default a little over a minute). For this package's tests. */
  callBudgetMs?: number;
  /** Math.random, for the jitter of rate-limit waits. For this package's tests. */
  random?: () => number;
}

const RETRY_DELAYS_MS = [400, 1500] as const;
/** A backstop for calls that have no deadline of their own; waits are bounded by their deadline instead. */
const MAX_RATE_LIMIT_WAITS = 20;
/**
 * Calls outside a wait stop retrying and waiting out rate limits after this long: a little
 * over a minute, so a "try again in 60 seconds" (the longest Retry-After QuickInbox sends
 * for its per-minute limits) can still be waited out. With a requestTimeout longer than
 * that, a call gets one whole try and its retries' pauses, so a try that fails at once is
 * still tried again.
 */
const DEFAULT_CALL_BUDGET_MS = 65_000;
/** A try that would get less time than this is not started. */
const MIN_TRY_MS = 50;
/** How late a timer may fire: a pause before a try leaves this much more than MIN_TRY_MS. */
const TIMER_SLACK_MS = 25;

/**
 * What each answer's Date header says about the server's clock: the offset (server
 * minus this machine) lies between lo and hi. Kept per fetch function and base URL,
 * so a stub fetch in one test never changes the clock of a real client. `wallMono` is
 * wallMinusMonotonic() when it was read: when that moves, this machine's clock changed (a
 * step, or the machine slept), and the reading is on the old clock.
 */
interface ClockRange {
  lo: number;
  hi: number;
  wallMono: number;
}
let clockOffsets = new WeakMap<object, Map<string, ClockRange>>();
/** The system clock moved by more than this against the monotonic one: QuickInbox's clock must be read again. */
const CLOCK_STEP_MS = 1000;
/**
 * Moves smaller than this are only the noise of reading two clocks (the system clock counts whole
 * milliseconds; see wallMinusMonotonic): they leave a reading as it is.
 */
const CLOCK_NOISE_MS = 2;

/**
 * A clock reading, as it stands once this machine's clock has moved against the monotonic one
 * (`wallMono` now): either the clock stepped (an NTP step, by less than CLOCK_STEP_MS) and the
 * offset moved with it, or the machine slept and it didn't. The range holds both.
 */
function widened(range: ClockRange, wallMono: number): ClockRange {
  const moved = wallMono - range.wallMono;
  if (Math.abs(moved) < CLOCK_NOISE_MS) return range;
  return { lo: Math.min(range.lo, range.lo - moved), hi: Math.max(range.hi, range.hi - moved), wallMono };
}

/** Forgets every clock reading. For tests of this package. @internal */
export function resetClockReadings(): void {
  clockOffsets = new WeakMap();
}

/** What QuickInbox's answer to GET /api/business/namespaces holds. @internal */
export const NAMESPACE_LIST: AnswerCheck = { wanted: 'a list of namespaces', holds: (data) => Array.isArray(data.namespaces) };

/** The error a call made inside a wait throws when the wait's time runs out. */
class DeadlineReached extends QuickInboxError {}

/** True when `error` means "the wait's own time ran out during this call", not a QuickInbox problem. */
export function isDeadlineError(error: unknown): boolean {
  return error instanceof DeadlineReached;
}

/**
 * True when a deadline error means QuickInbox was slow: a request had a fair time (half a
 * second or more) and got no answer in it. False when there was simply too little time left
 * to send one.
 */
export function wasSlowAnswer(error: unknown): boolean {
  return error instanceof DeadlineReached && Number(error.details?.triedMs) >= 500;
}

/**
 * Small wrapper around fetch for the QuickInbox Business API: API key header,
 * JSON in and out, request timeout, retries for network errors and 5xx answers,
 * waiting out 429 answers (Retry-After), and clear error messages.
 */
export class HttpClient {
  readonly baseUrl: string;
  rateLimit: RateLimitState | undefined;
  private readonly config: HttpClientConfig;

  constructor(config: HttpClientConfig) {
    this.config = config;
    this.baseUrl = config.baseUrl;
  }

  /** The last reading of QuickInbox's clock, as it was read. */
  private get storedClock(): ClockRange | undefined {
    return clockOffsets.get(this.config.fetchIdentity)?.get(this.baseUrl);
  }

  /**
   * The last reading, widened by how far this machine's clock has moved since, when that is a
   * small move (see widened()). After a larger one it is on the old clock: a time worked out from
   * it must wait for refreshClock() or the next answer.
   */
  private get clockRange(): ClockRange | undefined {
    const stored = this.storedClock;
    if (!stored) return undefined;
    const wallMono = wallMinusMonotonic();
    return Math.abs(wallMono - stored.wallMono) <= CLOCK_STEP_MS ? widened(stored, wallMono) : stored;
  }

  /** True when this machine's clock moved (a step, or the machine slept) since QuickInbox's clock was last read. */
  clockStale(): boolean {
    const stored = this.storedClock;
    return stored !== undefined && Math.abs(wallMinusMonotonic() - stored.wallMono) > CLOCK_STEP_MS;
  }

  /**
   * Reads QuickInbox's clock again (one small request) when this machine's clock moved since it
   * was read, so a time worked out next is on QuickInbox's clock as it is. Any answer of
   * QuickInbox's own will do, even a refusal, so none is waited out. When no answer of
   * QuickInbox's comes, it throws that request's error: a time worked out on the old clock could
   * hide emails and texts still to come. `deadline` and `signal`, as for a request.
   */
  async refreshClock(options: { signal?: AbortSignal; deadline?: number; stats?: RequestStats } = {}): Promise<void> {
    if (!this.clockStale()) return;
    await this.request('GET', '/api/business/namespaces', { ...options, retry: true, anyOwnAnswer: true, expect: NAMESPACE_LIST });
  }

  /** QuickInbox's clock minus ours, in milliseconds (0 until the first answer). */
  get clockOffsetMs(): number {
    const range = this.clockRange;
    return range ? Math.round((range.lo + range.hi) / 2) : 0;
  }

  /** The current time on QuickInbox's clock (milliseconds since 1970). */
  serverNow(): number {
    return Date.now() + this.clockOffsetMs;
  }

  /** A time on this machine's clock, as QuickInbox's clock shows it. */
  toServerMs(localMs: number): number {
    return localMs + this.clockOffsetMs;
  }

  /** A time on QuickInbox's clock, as this machine's clock shows it. */
  toLocalMs(serverMs: number): number {
    return serverMs - this.clockOffsetMs;
  }

  /**
   * The earliest moment, on this machine's clock, that a QuickInbox time in whole seconds (such
   * as an email's receivedAt) can stand for. Undefined while QuickInbox's clock is not known.
   */
  earliestLocalMs(serverSeconds: number): number | undefined {
    const range = this.clockRange;
    return range ? serverSeconds * 1000 - range.hi : undefined;
  }

  /** The earliest moment on QuickInbox's clock that a time on this machine's clock can stand for. Undefined while it is not known. */
  earliestServerMs(localMs: number): number | undefined {
    const range = this.clockRange;
    return range ? localMs + range.lo : undefined;
  }

  /**
   * The earliest whole second on QuickInbox's clock that a time on this machine's clock can stand
   * for: a listing from it hides nothing that came after that time, also when what is known of
   * QuickInbox's clock is wide (its answers were slow). This machine's own while it is not known.
   */
  earliestServerSecond(localMs: number): number {
    return Math.floor((this.earliestServerMs(localMs) ?? localMs) / 1000);
  }

  /** The latest moment on this machine's clock that a time on QuickInbox's clock (in ms) can stand for. Undefined while it is not known. */
  latestLocalAt(serverMs: number): number | undefined {
    const range = this.clockRange;
    return range ? serverMs - range.lo : undefined;
  }

  /** The earliest such moment. Undefined while QuickInbox's clock is not known. */
  earliestLocalAt(serverMs: number): number | undefined {
    const range = this.clockRange;
    return range ? serverMs - range.hi : undefined;
  }

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<ApiResponse<T>> {
    checkSignal(options.signal);
    const url = this.baseUrl + path + queryString(options.query);
    const where = `${method} ${path}`;
    // A call that is never retried (a send): QuickInbox's own answers say whether it went
    // through, but a failure on the way, or an answer from something in between, does not.
    const neverRetried = !options.retry && method !== 'GET';
    // Inside a test, a call with no deadline of its own still ends before the test's timeout.
    const testLeft = options.deadline === undefined ? this.config.remainingMs?.() : undefined;
    const testDeadline = testLeft === undefined ? undefined : monotonicNow() + timeInTest(testLeft);
    const tryMs = options.timeout ?? this.config.requestTimeout;
    const budgetMs = Math.max(this.config.callBudgetMs ?? DEFAULT_CALL_BUDGET_MS, tryMs + RETRY_DELAYS_MS[0] + RETRY_DELAYS_MS[1] + MIN_TRY_MS);
    const budgetDeadline = monotonicNow() + budgetMs;
    const deadline = options.deadline ?? Math.min(testDeadline ?? Infinity, budgetDeadline);
    // Inside a wait, or when the test's own timeout comes before the call's budget, each try is
    // cut to the time left. Otherwise a try is never cut, so a retry must fit whole in the budget.
    const triesAreCut = options.deadline !== undefined || (testDeadline !== undefined && testDeadline <= budgetDeadline);
    const retryFits = (delayMs: number): boolean => {
      const start = monotonicNow() + delayMs;
      return start + MIN_TRY_MS <= deadline && (triesAreCut || start + tryMs <= deadline);
    };
    let networkAttempt = 0;
    let rateLimitWaits = 0;
    /** Time this call spent waiting out 429 answers, for the test-timeout message: QuickInbox's own, and others'. */
    let rateLimitWaitedMs = 0;
    let foreignRateLimitWaitedMs = 0;
    /** Which of QuickInbox's limits its last 429 came from, for the advice in that message. */
    let ownRateLimitKind: RateLimitKind | undefined;
    /** Tries that got no answer at all, and the time they took, for the test-timeout message. */
    let unanswered = 0;
    let unansweredMs = 0;
    let attempts = 0;
    let uncertain = false;
    /** The error of the try before a retry: it is the one to report if the retry can't be sent after all. */
    let lastFailure: QuickInboxError | undefined;
    const stats = options.stats;
    const testTimeout = (triedMs: number | undefined): QuickInboxError =>
      testTimeoutError(where, testLeft as number, {
        method,
        path,
        triedMs,
        tries: unanswered,
        triedTotalMs: unansweredMs,
        rateLimitWaitMs: rateLimitWaitedMs,
        foreignRateLimitWaitMs: foreignRateLimitWaitedMs,
        rateLimitKind: ownRateLimitKind,
        // As in networkError: a call that is not retried (a send) may have reached QuickInbox.
        mayHaveGoneThrough: triedMs !== undefined && neverRetried,
        base: this.describeBase(),
        limit: this.config.timeLimit?.(),
      });

    for (;;) {
      if (options.signal?.aborted) throw abortError(options.signal);
      let timeout = tryMs;
      let cutByDeadline = false;
      let cutByTest = false;
      if (options.deadline !== undefined) {
        const left = options.deadline - monotonicNow();
        if (left < MIN_TRY_MS) throw lastFailure ?? deadlineError(where, options.deadline);
        if (left < timeout) {
          timeout = left;
          cutByDeadline = true;
        }
      } else if (testDeadline !== undefined) {
        const left = testDeadline - monotonicNow();
        if (left < MIN_TRY_MS) throw lastFailure ?? testTimeout(undefined);
        if (left < timeout) {
          timeout = left;
          cutByTest = true;
        }
      }
      // After a pause for a 429, a call that may be repeated gets only what is left of its time,
      // so the pause can't carry it past that (inside a wait, the wait's own time counts instead).
      // A send keeps its whole try: cut short, whether it went out would be unknown more often.
      // When this cuts the try, the call's time ends before the test's: it is the nearer limit,
      // and a try that runs out of it is a network error, not the test's timeout.
      if (options.deadline === undefined && rateLimitWaits > 0 && options.retry) {
        const left = budgetDeadline - monotonicNow();
        if (left < timeout) {
          timeout = Math.max(MIN_TRY_MS, left);
          cutByTest = false;
        }
      }
      // For how long the try took, and when it left (to read QuickInbox's clock from its Date header).
      const tryStarted = monotonicNow();
      attempts++;
      let response: Response;
      let body: Uint8Array;
      try {
        ({ response, body } = await this.send(method, url, options, timeout));
      } catch (error) {
        const triedMs = monotonicNow() - tryStarted;
        if (stats) stats.slowestTryMs = Math.max(stats.slowestTryMs, triedMs);
        unanswered++;
        unansweredMs += triedMs;
        // A cancel comes first, whatever the reason given for it (even another call's error): it
        // says the request was cancelled, and for a send, that it may have gone through.
        if (options.signal?.aborted) throw this.cancelledError(method, path, options.signal, neverRetried);
        if (error instanceof QuickInboxError) throw error;
        // An error of the user's own fetch may be odd enough that reading it throws: then it is a
        // network error all the same.
        const timedOut = safely(() => isTimeout(error), false);
        if (timedOut && cutByDeadline) throw deadlineError(where, options.deadline as number, timeout);
        if (timedOut && cutByTest) throw testTimeout(timeout);
        const failure = safely(
          () => this.networkError(method, path, error, timeout, { retried: options.retry === true }),
          () => this.unreadableNetworkError(method, path, neverRetried),
        );
        const retryable = options.retry === true && safely(() => isRetryableNetworkError(error), true);
        const retryDelay = retryable ? RETRY_DELAYS_MS[networkAttempt] : undefined;
        if (retryDelay !== undefined && retryFits(retryDelay)) {
          networkAttempt++;
          if (timedOut || safely(() => mayHaveReachedServer(error), true)) uncertain = true;
          lastFailure = failure;
          await sleep(retryDelay, options.signal, 'request');
          continue;
        }
        throw failure;
      }
      if (stats) stats.slowestTryMs = Math.max(stats.slowestTryMs, monotonicNow() - tryStarted);

      const status = response.status;
      if (isRedirect(response)) throw this.redirectError(where, response, url);
      const ok = (status >= 200 && status < 300) || options.acceptStatuses?.includes(status) === true;
      const text = ok && options.binary ? '' : new TextDecoder().decode(body);
      if (ok && options.binary) {
        if (isChallenge(response) || isPageForFile(response, options.binaryType)) {
          throw this.notFileError(where, response, new TextDecoder().decode(body), options.binaryType);
        }
        // A file's answer says nothing about QuickInbox's clock (it may have come from a cache or
        // a proxy, which keep their own Date), so only its rate-limit headers are read.
        this.readRateLimit(response);
        return { status, data: body as T, headers: response.headers, attempts, uncertain };
      }
      const data = parseBody(text);
      // QuickInbox's own answers are JSON objects, with an "error" text when they report a problem.
      // Anything else (a page that isn't JSON, an empty answer, other JSON, or Cloudflare's check
      // for web browsers) came from something in between, or another server at the base URL: its
      // status says nothing about the key, the email or QuickInbox's limits, and its headers
      // (such as its Date) say nothing about QuickInbox either.
      const own =
        !isChallenge(response) &&
        isPlainObject(data) &&
        ((status >= 200 && status < 300) || typeof (data as { error?: unknown }).error === 'string');
      // A 2xx JSON object without what the call needs did not come from QuickInbox as it is
      // today either: it is reported as such before its headers can be read.
      const check = options.expect;
      if (own && status >= 200 && status < 300 && check && !safely(() => check.holds(data as Record<string, unknown>), false)) {
        throw this.wrongAnswerError(check.where ?? where, check.wanted, data, neverRetried, foreignAnswer(response, text, data).rayId);
      }
      if (own) this.readHeaders(response, tryStarted);
      if (own && options.anyOwnAnswer && !ok) {
        return { status, data: this.redactData(data) as T, headers: response.headers, attempts, uncertain };
      }
      if (ok && own) {
        // An accepted error status is still an error answer: it may repeat what was sent.
        return { status, data: (status < 300 ? data : this.redactData(data)) as T, headers: response.headers, attempts, uncertain };
      }
      const foreign = own ? undefined : foreignAnswer(response, text, data);
      if (foreign && (ok || (status >= 400 && status < 500 && status !== 429))) {
        // A 2xx page can't tell whether a send went through; Cloudflare's check never passed it on.
        throw this.notJsonError(where, response, text, data, neverRetried && status < 300 && !foreign.challenged);
      }
      // It may repeat what was sent, whoever sent it: never show the key.
      const errorData = data === NOT_JSON ? this.redact(text) : this.redactData(data);
      const shownText = foreign ? this.redact(text) : undefined;
      const base = this.baseInfo();

      if (status === 429) {
        if (!foreign && isAllowanceUsedUp(errorData)) {
          // A monthly or plan allowance: waiting a minute (the server's generic Retry-After) can't help.
          throw apiError(method, path, status, errorData, { reason: 'allowance', keySource: this.config.apiKeySource });
        }
        const asked = retryAfter(response, errorData, this.serverNow());
        const waitMs = asked.ms;
        const capped = options.deadline === undefined && rateLimitWaits >= MAX_RATE_LIMIT_WAITS;
        // A page that isn't QuickInbox's own says nothing about which of its limits this was.
        const kind = foreign ? undefined : rateLimitKind(path, errorData);
        if (stats) {
          if (foreign) {
            stats.foreignRateLimited++;
            stats.foreignRateLimitHint = foreignHint(foreign, status, base, false);
          } else {
            stats.rateLimited++;
            stats.rateLimitKind = kind;
          }
        }
        if (!foreign) ownRateLimitKind = kind;
        // The time left after the asked wait, for the try that follows it.
        const room = deadline - monotonicNow() - waitMs;
        if (!capped && room >= MIN_TRY_MS + TIMER_SLACK_MS) {
          // A little random jitter keeps parallel workers from all trying again at once. It never
          // takes more than half of the time the try after the wait would have.
          const jitterMs = (this.config.random ?? Math.random)() * Math.min(1000, Math.max(250, waitMs / 4), (room - MIN_TRY_MS - TIMER_SLACK_MS) / 2);
          rateLimitWaits++;
          if (foreign) foreignRateLimitWaitedMs += waitMs + jitterMs;
          else rateLimitWaitedMs += waitMs + jitterMs;
          if (stats) {
            if (foreign) stats.foreignRateLimitWaitMs += waitMs + jitterMs;
            else stats.rateLimitWaitMs += waitMs + jitterMs;
          }
          // An earlier failure is not the last word any more: if time runs out now, it ran out waiting.
          lastFailure = undefined;
          await sleep(waitMs + jitterMs, options.signal, 'request');
          continue;
        }
        throw apiError(method, path, status, errorData, {
          retryAfterMs: waitMs,
          retryAfterGiven: asked.given,
          reason: capped ? 'cap' : 'deadline',
          waits: rateLimitWaits,
          leftMs: Math.max(0, deadline - monotonicNow()),
          keySource: this.config.apiKeySource,
          kind,
          foreign,
          shownText,
          base,
        });
      }

      // QuickInbox's own 5xx answers to a send mean it was not sent; a page from a gateway that
      // gave up waiting does not (but Cloudflare's check for web browsers never passed it on).
      const failure = apiError(method, path, status, errorData, {
        keySource: this.config.apiKeySource,
        foreign,
        shownText,
        base,
        mayHaveGoneThrough: status >= 500 && foreign !== undefined && !foreign.challenged && neverRetried,
      });
      if (status >= 500 && options.retry) {
        const retryDelay = RETRY_DELAYS_MS[networkAttempt];
        if (retryDelay !== undefined && retryFits(retryDelay)) {
          networkAttempt++;
          // The server may have done the work before it failed. Cloudflare's check for web
          // browsers never passed the request on.
          if (!foreign?.challenged) uncertain = true;
          lastFailure = failure;
          await sleep(retryDelay, options.signal, 'request');
          continue;
        }
      }
      throw failure;
    }
  }

  private async send(
    method: string,
    url: string,
    options: RequestOptions,
    timeout: number,
  ): Promise<{ response: Response; body: Uint8Array }> {
    const controller = new AbortController();
    const onAbort = (): void => controller.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    // Never let a pending timer keep the test process alive.
    const timer = startTimer(() => controller.abort(new RequestTimeout()), Math.max(1, timeout), { unref: true });

    const headers: Record<string, string> = {
      accept: options.binary ? '*/*' : 'application/json',
      'x-api-key': this.config.apiKey,
      'user-agent': `quickinbox-playwright/${PACKAGE_VERSION} (+https://quickinbox.net)`,
    };
    let body: string | undefined;
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    try {
      // 'manual': a redirect is reported, never followed, so the key is never sent anywhere else.
      const response = await this.config.fetch(url, { method, headers, body, signal: controller.signal, redirect: 'manual' });
      const bytes = new Uint8Array(await response.arrayBuffer());
      return { response, body: bytes };
    } finally {
      timer.clear();
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  /** What an answer of QuickInbox's own tells about its clock and its request limit. `tryStarted`: monotonicNow() when the request left. */
  private readHeaders(response: Response, tryStarted: number): void {
    this.readClock(response, tryStarted);
    this.readRateLimit(response);
  }

  private readClock(response: Response, tryStarted: number): void {
    const date = response.headers.get('date');
    if (!date) return;
    const serverMs = Date.parse(date);
    if (!Number.isFinite(serverMs)) return;
    const now = Date.now();
    const wallMono = wallMinusMonotonic();
    // When the request left, on the system clock as it is now: a step during the request can't skew it.
    const sentAt = now - (monotonicNow() - tryStarted);
    // The Date header has whole seconds, and the server wrote it somewhere between the
    // moment the request left and now: the offset lies in this range.
    const sample: ClockRange = { lo: serverMs - now, hi: serverMs + 1000 - sentAt, wallMono };
    let perFetch = clockOffsets.get(this.config.fetchIdentity);
    if (!perFetch) {
      perFetch = new Map();
      clockOffsets.set(this.config.fetchIdentity, perFetch);
    }
    const stored = perFetch.get(this.baseUrl);
    // This machine's clock moved far since the last reading: that reading is on the old clock. A
    // small move still counts: the reading is widened by it.
    const known = stored && Math.abs(stored.wallMono - wallMono) <= CLOCK_STEP_MS ? widened(stored, wallMono) : undefined;
    const lo = known ? Math.max(known.lo, sample.lo) : sample.lo;
    const hi = known ? Math.min(known.hi, sample.hi) : sample.hi;
    // No overlap means a clock moved: start again from this answer. A move under the noise level
    // keeps the old reading's stamp, so that small moves add up until they widen the range: a
    // clock that slews slowly against the monotonic one is seen once it has moved that far.
    perFetch.set(this.baseUrl, lo <= hi ? { lo, hi, wallMono: known?.wallMono ?? wallMono } : sample);
  }

  private readRateLimit(response: Response): void {
    const limit = Number(response.headers.get('x-ratelimit-limit'));
    const remaining = Number(response.headers.get('x-ratelimit-remaining'));
    const reset = Number(response.headers.get('x-ratelimit-reset'));
    if (response.headers.has('x-ratelimit-limit') && Number.isFinite(limit) && Number.isFinite(remaining)) {
      this.rateLimit = { limit, remaining, resetSeconds: Number.isFinite(reset) && reset >= 0 ? reset : 60, readAt: monotonicNow() };
    }
  }

  /** " at https://quickinbox.net (from QUICKINBOX_BASE_URL)", for messages about reaching the API. */
  private describeBase(): string {
    return ` at ${this.baseUrl}${this.config.baseUrlSource ? ` (set by ${this.config.baseUrlSource})` : ''}`;
  }

  /** What the messages about an answer that isn't QuickInbox's need to know about the base URL. */
  private baseInfo(): BaseInfo {
    let hostname = '';
    try {
      hostname = new URL(this.baseUrl).hostname.toLowerCase();
    } catch {
      hostname = '';
    }
    const defaultBase = this.baseUrl === DEFAULT_BASE_URL;
    return {
      host: hostOf(this.baseUrl),
      at: this.describeBase(),
      defaultBase,
      ours: defaultBase || hostname === 'quickinbox.net' || hostname.endsWith('.quickinbox.net'),
    };
  }

  private redact(text: string): string {
    const key = this.config.apiKey;
    return key && text.includes(key) ? text.split(key).join(KEY_SHOWN_AS) : text;
  }

  /**
   * A parsed JSON answer with the key blanked out everywhere in it, for an error: it may repeat
   * what was sent. @internal
   */
  redactData(data: unknown): unknown {
    const key = this.config.apiKey;
    return key ? redactJson(data, key, 0) : data;
  }

  /**
   * True when the key could show anywhere in `value` (its message, stack or other fields), so
   * it must not be passed on: test reports print an error's causes at every depth, and
   * console.log(error) shows fields JSON can't (such as a Map, Headers or a Request).
   */
  private holdsKey(value: unknown): boolean {
    const key = this.config.apiKey;
    if (!key) return false;
    if (typeof value === 'string') return value.includes(key);
    if (value === null || typeof value !== 'object') return String(value).includes(key);
    try {
      if (value instanceof Error && (String(value.message).includes(key) || String(value.stack ?? '').includes(key))) return true;
      if ((JSON.stringify(value) ?? '').includes(key)) return true;
      return inspect(value, { depth: 8, maxArrayLength: 200, maxStringLength: 100_000, breakLength: Infinity, getters: false }).includes(key);
    } catch {
      // Something that can't be looked into: don't pass it on.
      return true;
    }
  }

  private networkError(method: string, path: string, error: unknown, timeout: number, info: { retried: boolean }): QuickInboxError {
    const timedOut = isTimeout(error);
    const reason = this.redact(error instanceof Error ? describeNetworkError(error, timeout, hostOf(this.baseUrl)) : String(error));
    // A fetch of the user's own may put the request (and its key) in a cause deep down. A chain
    // too deep (or too odd) to look through whole is not passed on either.
    const walk = walkErrors(error);
    const cause = !walk.complete || walk.items.some((item) => this.holdsKey(item)) ? new Error(reason) : error;
    const where = `${method} ${path}`;
    if (!info.retried && method !== 'GET' && (timedOut || mayHaveReachedServer(error))) {
      // Not retried on purpose (sending an email twice is worse than an error).
      const head = timedOut
        ? `QuickInbox did not answer ${where} in time${this.describeBase()}: ${reason}.`
        : `The connection to QuickInbox${this.describeBase()} broke during ${where}: ${reason}.`;
      return new QuickInboxError(`${head} ${MAY_HAVE_GONE_THROUGH}`, {
        code: 'NETWORK_ERROR',
        cause,
        details: { method, path, mayHaveGoneThrough: true },
      });
    }
    return new QuickInboxError(`Could not reach QuickInbox${this.describeBase()} (${where}): ${reason}`, {
      code: 'NETWORK_ERROR',
      cause,
      details: { method, path },
    });
  }

  /** A failure of the user's own fetch with an error that can't even be read (a getter that throws). */
  private unreadableNetworkError(method: string, path: string, neverRetried: boolean): QuickInboxError {
    const head = `The request to QuickInbox${this.describeBase()} failed during ${method} ${path}, with an error that could not be read.`;
    return new QuickInboxError(neverRetried ? `${head} ${MAY_HAVE_GONE_THROUGH}` : head, {
      code: 'NETWORK_ERROR',
      details: neverRetried ? { method, path, mayHaveGoneThrough: true } : { method, path },
    });
  }

  /**
   * The request was cancelled through its signal while it was on its way: a send may have
   * reached QuickInbox already. (A cancel during a pause, or before it was sent, is plain ABORTED.)
   */
  private cancelledError(method: string, path: string, signal: AbortSignal, neverRetried: boolean): QuickInboxError {
    const cancelled = abortError(signal);
    if (!neverRetried) return cancelled;
    return new QuickInboxError(`${cancelled.message} ${MAY_HAVE_GONE_THROUGH}`, {
      code: 'ABORTED',
      cause: cancelled.cause,
      details: { method, path, mayHaveGoneThrough: true },
    });
  }

  private redirectError(where: string, response: Response, url: string): QuickInboxError {
    const location = response.headers.get('location');
    let target = '';
    if (location) {
      try {
        target = ` to ${new URL(location, url).origin}`;
      } catch {
        target = '';
      }
    }
    // An opaque redirect (from a fetch that follows the spec for redirect: 'manual') has no status.
    const code = response.status ? ` (HTTP ${response.status})` : '';
    return new QuickInboxError(
      `QuickInbox's address${this.describeBase()} answered ${where} with a redirect${code}${target} instead of an answer. ` +
        'Set the base URL to the final https address, normally https://quickinbox.net (or leave it unset). ' +
        'A proxy that sends requests to its sign-in page answers like this too.',
      {
        code: 'NETWORK_ERROR',
        status: response.status || undefined,
        details: { redirect: true, location: location ? this.redact(location) : undefined },
      },
    );
  }

  /**
   * A 2xx or 4xx answer that did not come from the QuickInbox API: it isn't JSON, is empty, is
   * JSON of another shape, or is Cloudflare's check for web browsers. `mayHaveGoneThrough`: the
   * request is one that is never retried (a send), and the answer (a 2xx) says nothing about
   * whether it went through.
   */
  private notJsonError(where: string, response: Response, text: string, data: unknown, mayHaveGoneThrough: boolean): QuickInboxError {
    const foreign = foreignAnswer(response, text, data);
    const status = response.status;
    const message =
      `${where} got HTTP ${status} and ${describeForeign(foreign)}${this.describeBase()}, so the answer did not come from the QuickInbox API. ` +
      foreignHint(foreign, status, this.baseInfo(), mayHaveGoneThrough) +
      answerStart(this.redact(text)) +
      (mayHaveGoneThrough ? ` ${MAY_HAVE_GONE_THROUGH}` : '');
    const details = foreignDetails(foreign);
    if (data !== NOT_JSON && data !== undefined) details.response = this.redactData(data);
    if (mayHaveGoneThrough) details.mayHaveGoneThrough = true;
    return new QuickInboxError(message, {
      code: status >= 400 && status < 500 ? (STATUS_CODES[status] ?? 'BAD_REQUEST') : 'SERVER_ERROR',
      status,
      details,
    });
  }

  /**
   * A 2xx answer to a file download that is a web page (or Cloudflare's check for web browsers)
   * in the place of the file, whose content type is `fileType`.
   */
  private notFileError(where: string, response: Response, text: string, fileType: string | undefined): QuickInboxError {
    const foreign = foreignAnswer(response, text, NOT_JSON);
    const status = response.status;
    const what = foreign.challenged ? "Cloudflare's check for web browsers" : `a web page (${foreign.type ?? 'text/html'})`;
    const message =
      `${where} got HTTP ${status} and ${what} instead of the file${fileType ? ` (${fileType})` : ''}${this.describeBase()}, ` +
      'so the answer did not come from the QuickInbox API. ' +
      foreignHint(foreign, status, this.baseInfo(), false) +
      answerStart(this.redact(text));
    return new QuickInboxError(message, { code: 'SERVER_ERROR', status, details: foreignDetails(foreign) });
  }

  /**
   * A 2xx JSON object from the API that lacks what the call needs: `wanted` says what (such as
   * 'a list of namespaces'). It did not come from QuickInbox as it is today, so it is told
   * like an answer from something in between. `mayHaveGoneThrough`: for a send. `rayId`: Cloudflare's
   * Ray ID, when the answer came through Cloudflare's network. @internal
   */
  wrongAnswerError(where: string, wanted: string, data: unknown, mayHaveGoneThrough = false, rayId?: string): QuickInboxError {
    const shown = this.redactData(data);
    let text: string;
    try {
      text = truncate(JSON.stringify(shown) ?? String(shown), 160);
    } catch {
      text = String(shown);
    }
    const base = this.baseInfo();
    // Through Cloudflare in front of quickinbox.net, the Ray ID lets QuickInbox find the answer.
    const hint =
      rayId && base.ours
        ? `It came through Cloudflare's network in front of ${base.host} (Ray ID ${rayId}). Email support@quickinbox.net with the Ray ID so QuickInbox can find out why.`
        : base.defaultBase
          ? "Is a proxy answering in QuickInbox's place?"
          : 'Is the base URL right (normally https://quickinbox.net), or is a proxy answering in its place?';
    const message = `${where} got an answer${this.describeBase()} without ${wanted}: ${text}. ${hint}` + (mayHaveGoneThrough ? ` ${MAY_HAVE_GONE_THROUGH}` : '');
    const details: Record<string, unknown> = { where, response: shown, notJson: true };
    if (rayId) details.rayId = rayId;
    if (mayHaveGoneThrough) details.mayHaveGoneThrough = true;
    return new QuickInboxError(message, { code: 'SERVER_ERROR', details });
  }
}

/** What the messages about an answer that isn't QuickInbox's need to know about the base URL. */
interface BaseInfo {
  /** Its host, such as "quickinbox.net". */
  host: string;
  /** " at <base URL>". */
  at: string;
  /** True when the base URL is QuickInbox's own default. */
  defaultBase: boolean;
  /** True when the base URL is on quickinbox.net, so Cloudflare in front of it is QuickInbox's. */
  ours: boolean;
}

/** How the key is shown wherever it would have been. */
const KEY_SHOWN_AS = '[your API key]';

/** What an error says about a request that is never retried (a send) when it can't tell whether it went through. */
const MAY_HAVE_GONE_THROUGH =
  'The request may still have gone through (for an email: it may already have been sent). It was not retried, ' +
  `so it can't happen twice. Check the Mail Viewer (${WORKSPACE_URL}) before trying again.`;

/** `value` (parsed JSON) with the key blanked out in every string and name in it. Unchanged parts stay the same objects. */
function redactJson(value: unknown, key: string, depth: number): unknown {
  if (typeof value === 'string') return value.includes(key) ? value.split(key).join(KEY_SHOWN_AS) : value;
  if (value === null || typeof value !== 'object') return value;
  // Far deeper than any answer QuickInbox sends: not worth looking through, so not shown.
  if (depth > 32) return '[not shown]';
  if (Array.isArray(value)) {
    const items = value.map((item: unknown) => redactJson(item, key, depth + 1));
    return items.some((item, i) => item !== value[i]) ? items : value;
  }
  let changed = false;
  const copy: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(value)) {
    const shownName = name.includes(key) ? name.split(key).join(KEY_SHOWN_AS) : name;
    const shown = redactJson(item, key, depth + 1);
    if (shown !== item || shownName !== name) changed = true;
    // defineProperty: a name such as "__proto__" stays a plain field.
    Object.defineProperty(copy, shownName, { value: shown, enumerable: true, writable: true, configurable: true });
  }
  return changed ? copy : value;
}

/** What is known about an answer that did not come from the QuickInbox API. */
interface ForeignAnswer {
  /** Its content type, for messages; undefined when it had none. */
  type?: string;
  /** True when it had no body. */
  empty: boolean;
  /** What its body held when it was JSON: 'object' (not of QuickInbox's shape), 'array', 'string', 'number', 'boolean' or 'null'. */
  json?: string;
  /** Cloudflare's Ray ID, when the answer came through Cloudflare's network (as every QuickInbox answer does). */
  rayId?: string;
  /** True when Cloudflare stopped the request with a check meant for web browsers. */
  challenged: boolean;
}

function foreignAnswer(response: Response, text: string, data: unknown): ForeignAnswer {
  const ray = response.headers.get('cf-ray')?.trim().replace(/[^\w-]/g, '').slice(0, 40);
  const empty = text.trim() === '';
  return {
    type: contentTypeOf(response),
    empty,
    json: empty || data === NOT_JSON ? undefined : jsonKind(data),
    rayId: ray || undefined,
    challenged: isChallenge(response),
  };
}

/** True when Cloudflare answered with its check meant for web browsers instead of passing the request on. */
function isChallenge(response: Response): boolean {
  return response.headers.get('cf-mitigated')?.trim().toLowerCase() === 'challenge';
}

/** A JSON content type, in lower case: application/json, or one such as application/problem+json. */
const JSON_TYPE = /^application\/(?:[\w.-]+\+)?json$/;

/** A JSON object (not an array or null), as every answer of QuickInbox's is. */
function isPlainObject(data: unknown): boolean {
  return data !== NOT_JSON && data !== null && typeof data === 'object' && !Array.isArray(data);
}

/**
 * "text/html instead of JSON", "an empty answer instead of JSON", "an answer marked
 * application/json that isn't valid JSON", "a JSON array instead of a JSON object"...
 */
function describeForeign(foreign: ForeignAnswer): string {
  if (foreign.empty) return 'an empty answer instead of JSON';
  switch (foreign.json) {
    case undefined:
      // Marked as JSON (application/json, or a type such as application/problem+json) but it isn't.
      if (foreign.type !== undefined && JSON_TYPE.test(foreign.type)) return `an answer marked ${foreign.type} that isn't valid JSON`;
      return `${foreign.type ?? 'an answer with no content type'} instead of JSON`;
    case 'object':
      return foreign.challenged ? "a JSON object marked as Cloudflare's check for web browsers" : 'a JSON object without the "error" text QuickInbox sends';
    case 'null':
      return 'JSON null instead of a JSON object';
    default:
      return `a JSON ${foreign.json} instead of a JSON object`;
  }
}

function foreignDetails(foreign: ForeignAnswer): Record<string, unknown> {
  const details: Record<string, unknown> = { notJson: true };
  if (foreign.type !== undefined) details.contentType = foreign.type;
  if (foreign.empty) details.empty = true;
  if (foreign.rayId) details.rayId = foreign.rayId;
  if (foreign.challenged) details.challenged = true;
  return details;
}

/**
 * Who most likely sent an answer that did not come from the QuickInbox API, and what to do
 * about it. Every answer of QuickInbox's passes through Cloudflare (it has a cf-ray header),
 * so an answer without one came from something else: a proxy, or another server at the base
 * URL. At a base URL that isn't QuickInbox's, Cloudflare (in front of many sites) is not
 * QuickInbox's either. `mayHaveGoneThrough`: a send, which must not be tried again before checking.
 */
function foreignHint(foreign: ForeignAnswer, status: number, base: BaseInfo, mayHaveGoneThrough: boolean): string {
  if (!base.ours) return 'Is the base URL right (normally https://quickinbox.net), or is a proxy answering in its place?';
  const ray = foreign.rayId ? ` (Ray ID ${foreign.rayId})` : '';
  if (foreign.challenged) {
    return (
      `Cloudflare, in front of ${base.host}, stopped the request with a check meant for web browsers${ray}, which a test can't pass. ` +
      'Email support@quickinbox.net with the Ray ID so QuickInbox can let these requests through.'
    );
  }
  if (foreign.rayId) {
    let next: string;
    if (status === 429) next = 'Wait a little and try again; if it keeps happening, email support@quickinbox.net with the Ray ID.';
    else if (status >= 500 && mayHaveGoneThrough) next = 'QuickInbox may be out of reach for a moment. If it keeps happening, email support@quickinbox.net with the Ray ID.';
    else if (status >= 500) next = 'QuickInbox may be out of reach for a moment: try again shortly, and if it keeps happening, email support@quickinbox.net with the Ray ID.';
    else next = 'Email support@quickinbox.net with the Ray ID so QuickInbox can find out why.';
    return `It came from Cloudflare's network in front of ${base.host}${ray}. ${next}`;
  }
  return (
    'Something between this machine and QuickInbox, such as a proxy or a firewall, most likely sent it: ' +
    `check the proxy settings, such as HTTPS_PROXY, or ask for ${base.host} to be let through.`
  );
}

/** ' The answer starts: "..."', or '' for an empty answer. */
function answerStart(text: string): string {
  const shown = text.replace(/\s+/g, ' ').trim();
  return shown === '' ? '' : ` The answer starts: "${truncate(shown, 120)}"`;
}

/** What kind of JSON value an answer holds, for messages. */
function jsonKind(data: unknown): string {
  if (data === null) return 'null';
  return Array.isArray(data) ? 'array' : typeof data;
}

/** The host of a base URL, such as "quickinbox.net", for messages. */
function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

/**
 * True when a 2xx answer to a file download is a web page while the file is not one: a proxy's
 * sign-in page or a website answering in QuickInbox's place, not the file.
 */
function isPageForFile(response: Response, fileType: string | undefined): boolean {
  const wanted = (fileType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  return contentTypeOf(response) === 'text/html' && wanted !== 'text/html';
}

/**
 * The answer's content type without its parameters, in lower case (media types ignore letter
 * case, and some proxies send "Text/HTML"), for checks and messages; undefined when it has none.
 */
function contentTypeOf(response: Response): string | undefined {
  return response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || undefined;
}

/** A request's query string, starting with "?" (or "" when there is nothing to send). */
function queryString(query: Record<string, QueryValue> | undefined): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

class RequestTimeout extends Error {
  constructor() {
    super('request timeout');
    this.name = 'RequestTimeout';
  }
}

/**
 * True when our own timer stopped the request. Only call it once the caller's signal is known
 * not to be aborted: then an AbortError can only come from that timer.
 */
function isTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error instanceof RequestTimeout || causeOf(error) instanceof RequestTimeout || error.name === 'AbortError' || error.name === 'TimeoutError';
}

function hasCause(error: unknown): boolean {
  return error instanceof Error && causeOf(error) !== undefined;
}

/** An error's cause; undefined when it has none, or when reading it throws (a fetch of the user's own may give odd errors). */
function causeOf(error: unknown): unknown {
  try {
    return (error as { cause?: unknown } | null | undefined)?.cause;
  } catch {
    return undefined;
  }
}

/** `read()`, or `fallback` when reading the error throws. */
function safely<T>(read: () => T, fallback: T | (() => T)): T {
  try {
    return read();
  } catch {
    return typeof fallback === 'function' ? (fallback as () => T)() : fallback;
  }
}

/**
 * False for errors that trying again can't help: those fetch throws before anything is sent,
 * such as a header value it can't encode (a TypeError with no cause and no code), and a proxy
 * that wants a login (HTTP 407).
 */
function isRetryableNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return true;
  if (isProxyLogin(error) || errorChain(error).some((item) => proxyRefusal(item) === '407')) return false;
  if (isTimeout(error) || hasCause(error)) return true;
  if (typeof (error as { code?: unknown }).code === 'string') return true;
  return !(error instanceof TypeError);
}

/**
 * True for the error undici's fetch gives when an answer is HTTP 407 (a proxy wants a login):
 * "fetch failed" with an empty error as its cause. With the requests this package makes
 * (redirects not followed), nothing else gives that. This is how a forward proxy for an
 * http:// base URL refuses; for https it refuses the tunnel instead (see PROXY_REFUSED).
 */
function isProxyLogin(error: unknown): boolean {
  if (!(error instanceof TypeError) || error.message !== 'fetch failed') return false;
  const cause = causeOf(error);
  if (!(cause instanceof Error) || cause.name !== 'Error' || cause.message !== '') return false;
  const inner = cause as { code?: unknown; cause?: unknown; errors?: unknown };
  return inner.code === undefined && inner.cause === undefined && inner.errors === undefined;
}

const NOT_SENT_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAFNOSUPPORT',
  'ERR_INVALID_URL',
  // The connection never opened, so the request was never sent.
  'UND_ERR_CONNECT_TIMEOUT',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
]);

/** True for an error code that means the request never left this machine. */
function neverSent(code: string): boolean {
  // A TLS handshake that failed (certificate, protocol): no request was sent over it.
  return NOT_SENT_CODES.has(code) || /^(ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_)/.test(code);
}

/**
 * The message undici gives when a proxy refuses to open the connection to QuickInbox (its
 * status is in it since undici 6; 407 means the proxy wants a login).
 */
const PROXY_REFUSED = /^Proxy response (?:\((\d{3})\) )?!== 200 when HTTP Tunneling/;

/** For an error that says a proxy refused the tunnel: the status it gave ('' when not given). Else undefined. */
function proxyRefusal(value: unknown): string | undefined {
  const message = value instanceof Error ? value.message : undefined;
  const refused = typeof message === 'string' ? PROXY_REFUSED.exec(message) : null;
  return refused ? (refused[1] ?? '') : undefined;
}

/**
 * True for an error, at any depth of a failure, that is only ever raised before a request
 * is sent: a proxy that refused the connection, or a connection reset while it was still
 * being opened (during connect, or the TLS handshake). A reset after that ("read ECONNRESET")
 * can't be told apart from one after the request went out, so it doesn't count.
 */
function failedBeforeSending(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const { code, message, syscall } = value as { code?: unknown; message?: unknown; syscall?: unknown };
  const text = typeof message === 'string' ? message : '';
  if (proxyRefusal(value) !== undefined || code === 'UND_ERR_PRX_TLS') return true;
  return code === 'ECONNRESET' && (syscall === 'connect' || text.includes('before secure TLS connection was established'));
}

/**
 * False when the error shows the request never reached QuickInbox (no server, no DNS name, a
 * proxy that refused it...). The error codes are read from the whole chain of causes.
 */
function mayHaveReachedServer(error: unknown): boolean {
  if (isProxyLogin(error)) return false;
  const walk = walkErrors(error);
  const chain = walk.items;
  if (chain.some(failedBeforeSending)) return false;
  const codes: string[] = [];
  for (const item of chain) {
    const code = item !== null && typeof item === 'object' ? (item as { code?: unknown }).code : undefined;
    if (typeof code === 'string') codes.push(code);
  }
  // A cause that could not be read may say anything: the request may have gone out.
  if (codes.length === 0) return hasCause(error) || !walk.complete;
  return !codes.every(neverSent);
}

function isRedirect(response: Response): boolean {
  return response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400 && response.status !== 304);
}

const NOT_JSON: unique symbol = Symbol('not JSON');

function parseBody(text: string): unknown {
  if (text.trim() === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return NOT_JSON;
  }
}

/** A 429 that waiting can't fix: the Send API's monthly or plan allowance is used up. */
function isAllowanceUsedUp(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const d = data as { sendLimitReached?: unknown; renewalPending?: unknown };
  return d.sendLimitReached === true || d.renewalPending === true;
}

/**
 * How long a 429 asked us to wait, in milliseconds (as asked: not capped), and whether it said
 * at all. QuickInbox always says; when an answer doesn't, a short wait of 2 s is used. A
 * Retry-After given as a date is measured against the answer's own Date (else `serverNowMs`,
 * QuickInbox's clock as measured), so a wrong clock on this machine doesn't change the wait.
 */
function retryAfter(response: Response, data: unknown, serverNowMs: number): { ms: number; given: boolean } {
  const header = response.headers.get('retry-after');
  let seconds = header === null || header.trim() === '' ? Number.NaN : Number(header);
  if (!Number.isFinite(seconds) && header) {
    const at = Date.parse(header);
    if (Number.isFinite(at)) {
      const sentAt = Date.parse(response.headers.get('date') ?? '');
      seconds = Math.max(0, at - (Number.isFinite(sentAt) ? sentAt : serverNowMs)) / 1000;
    }
  }
  if (!Number.isFinite(seconds) && data && typeof data === 'object') {
    const value = (data as { retryAfter?: unknown }).retryAfter;
    if (value !== null && value !== undefined && value !== '') seconds = Number(value);
  }
  const given = Number.isFinite(seconds) && seconds >= 0;
  return { ms: Math.max(given ? seconds : 2, 0.5) * 1000, given };
}

/** The `error` text QuickInbox sent, or a fallback. */
export function serverMessage(data: unknown): string | undefined {
  if (data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string') {
    return (data as { error: string }).error;
  }
  if (typeof data === 'string' && data.trim() !== '' && !data.trimStart().startsWith('<')) return truncate(data.trim(), 300);
  return undefined;
}

/** Words to put inside parentheses before a full stop: without a full stop of their own. @internal */
export function inParens(text: string): string {
  return text.trim().replace(/[.\s]+$/, '');
}

const STATUS_CODES: Record<number, QuickInboxErrorCode> = {
  400: 'BAD_REQUEST',
  401: 'INVALID_API_KEY',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  410: 'GONE',
  429: 'RATE_LIMITED',
};

interface ApiErrorExtra {
  retryAfterMs?: number;
  /** False when the 429 did not say how long to wait. */
  retryAfterGiven?: boolean;
  /** Why a 429 was not waited out. */
  reason?: 'deadline' | 'cap' | 'allowance';
  waits?: number;
  leftMs?: number;
  keySource?: string;
  kind?: RateLimitKind;
  /** Set when the answer did not come from the QuickInbox API (a 5xx or 429 that isn't QuickInbox's JSON). */
  foreign?: ForeignAnswer;
  /** The answer's text, with the key blanked out, to show the start of such an answer. */
  shownText?: string;
  /** The base URL, for messages about an answer that isn't QuickInbox's. */
  base?: BaseInfo;
  /** True for a request that is never retried (a send) whose answer says nothing about whether it went through. */
  mayHaveGoneThrough?: boolean;
}

function apiError(method: string, path: string, status: number, data: unknown, extra: ApiErrorExtra = {}): QuickInboxError {
  const code: QuickInboxErrorCode = STATUS_CODES[status] ?? (status >= 500 ? 'SERVER_ERROR' : 'BAD_REQUEST');
  const said = extra.foreign ? undefined : serverMessage(data);
  const where = `${method} ${path}`;
  let message: string;
  switch (code) {
    case 'INVALID_API_KEY':
      message =
        `QuickInbox refused the API key (${where}: ${said ? inParens(said) : 'HTTP 401'}). ` +
        `Check ${extra.keySource ?? 'QUICKINBOX_API_KEY'}: keys start with "qk_live_", and a revoked, turned-off or mistyped key is refused too. ` +
        `Manage your keys at ${WORKSPACE_URL}`;
      break;
    case 'RATE_LIMITED':
      message = rateLimitMessage(where, said, extra);
      break;
    case 'SERVER_ERROR':
      message = extra.foreign
        ? `${foreignHead(where, status, extra)} ${foreignHint(extra.foreign, status, extra.base ?? NO_BASE, extra.mayHaveGoneThrough === true)}` +
          answerStart(extra.shownText ?? '')
        : `QuickInbox had a problem on its side (${where}: HTTP ${status}${said ? `, ${inParens(said)}` : ''}). ` +
          'Please try again shortly; if it keeps happening, email support@quickinbox.net.';
      break;
    default:
      message = `QuickInbox API error (${where}: HTTP ${status}): ${said ?? 'no details'}`;
  }
  if (extra.mayHaveGoneThrough) message += ` ${MAY_HAVE_GONE_THROUGH}`;
  const details: Record<string, unknown> = { method, path, response: data };
  if (extra.retryAfterMs !== undefined) details.retryAfterMs = extra.retryAfterMs;
  if (extra.retryAfterGiven === false) details.retryAfterGiven = false;
  if (extra.reason !== undefined) details.reason = extra.reason;
  if (extra.foreign) Object.assign(details, foreignDetails(extra.foreign));
  if (extra.mayHaveGoneThrough) details.mayHaveGoneThrough = true;
  return new QuickInboxError(message, { code, status, details });
}

/** For messages built without a base URL (not used by the client itself). */
const NO_BASE: BaseInfo = { host: '', at: '', defaultBase: false, ours: false };

/** The first sentence about a 5xx or 429 answer that did not come from the QuickInbox API. */
function foreignHead(where: string, status: number, extra: ApiErrorExtra): string {
  const foreign = extra.foreign as ForeignAnswer;
  const what = status === 429 ? 'HTTP 429 (too many requests)' : `HTTP ${status}`;
  return `${where} got ${what} and ${describeForeign(foreign)}${extra.base?.at ?? ''}, so the answer did not come from the QuickInbox API.`;
}

/** Time left, rounded down so it never reads as long as a wait it was too short for: to 100 ms from 1 s up. */
function formatLeft(ms: number): string {
  const value = Math.max(0, ms);
  return formatDuration(value >= 1000 ? Math.floor(value / 100) * 100 : Math.floor(value));
}

/** A wait asked for, rounded up (the other way from formatLeft): to 100 ms from 1 s up. */
function formatWait(ms: number): string {
  const value = Math.max(0, ms);
  return formatDuration(value >= 1000 ? Math.ceil(value / 100) * 100 : Math.ceil(value));
}

function rateLimitMessage(where: string, said: string | undefined, extra: ApiErrorExtra): string {
  if (extra.reason === 'allowance') {
    // The server's own words say what ran out and when it comes back.
    const words = said ? said.trim() : 'a sending allowance is used up (HTTP 429).';
    return `QuickInbox refused ${where}: ${/[.!?]$/.test(words) ? words : `${words}.`}${askForMore(said)}`;
  }
  // A page that isn't QuickInbox's own is not one of its limits: no advice about those.
  const head = extra.foreign
    ? `${foreignHead(where, 429, extra)} ${foreignHint(extra.foreign, 429, extra.base ?? NO_BASE, false)}`
    : `QuickInbox rate limit reached (${where}: ${said ? inParens(said) : 'HTTP 429'}).`;
  const advice = extra.foreign ? '' : rateLimitAdvice(extra.kind, said);
  if (extra.reason === 'cap') {
    const how = extra.retryAfterGiven === false ? ' (about 2 s each: the answer did not say how long to wait)' : ' as asked';
    return `${head} Still refused after waiting ${extra.waits ?? 0} times${how}.${advice}`;
  }
  const who = extra.foreign ? 'The answer' : 'QuickInbox';
  const waitMs = extra.retryAfterMs ?? 0;
  const leftMs = extra.leftMs ?? 0;
  const left = formatLeft(leftMs);
  let wait: string;
  if (extra.retryAfterGiven === false) {
    wait = `${who} did not say how long to wait, and this call had too little time left to wait and try again (${left}).`;
  } else if (waitMs > leftMs) {
    wait = `${who} asked to wait ${formatWait(waitMs)}, longer than this call had left (${left}).`;
  } else {
    wait = `${who} asked to wait ${formatWait(waitMs)}, which would leave this call too little time to try again afterwards.`;
  }
  return `${head} ${wait}${advice}`;
}

/** Which limit a 429 came from: QuickInbox names it in its answer. */
function rateLimitKind(path: string, data: unknown): RateLimitKind {
  if (data && typeof data === 'object' && (data as { newAccountLimit?: unknown }).newAccountLimit === true) return 'newAccount';
  const text = serverMessage(data) ?? '';
  // These two limits apply before any route, so they come first.
  if (/from this address/i.test(text)) return 'address';
  if (/with this api key/i.test(text)) return 'key';
  if (path === '/api/business/mail/send' || /\bsend/i.test(text)) return 'sending';
  return 'other';
}

/** Where to ask for more, at the end of the advice for a 429. */
const ASK_FOR_MORE = ' Need more? Email support@quickinbox.net.';

/** ASK_FOR_MORE, unless QuickInbox's own words (`said`) already say where to ask. */
function askForMore(said: string | undefined): string {
  return said && /support@quickinbox\.net/i.test(said) ? '' : ASK_FOR_MORE;
}

/**
 * What to do about a 429, for the kind of limit it came from. Public wording, so it names
 * no limit's number (QuickInbox sends that in its X-RateLimit-Limit header). `said`: QuickInbox's
 * own words, when they already say where to ask for more. @internal
 */
export function rateLimitAdvice(kind: RateLimitKind | undefined, said?: string): string {
  const more = askForMore(said);
  switch (kind) {
    case 'sending':
      return ` This limit is on how fast the account sends email: send fewer emails at once, or space them out.${more}`;
    case 'newAccount':
      return ` This limit is on how much a new account may send in an hour: send fewer emails, or try again later.${more}`;
    case 'address':
      return ` This limit counts every request from this machine's internet address, whichever API key it uses: run fewer workers at once.${more}`;
    case 'key':
      return (
        ' Every request made with this API key counts, from every worker and CI job that uses it: ' +
        `run fewer workers at once, or give each CI job its own key.${more}`
      );
    default:
      return ` Run fewer workers at once, or give each CI job its own API key.${more}`;
  }
}

interface TestTimeoutInfo {
  method: string;
  path: string;
  /** How long the try that the test's timeout cut off had waited for an answer; undefined when none could be sent. */
  triedMs?: number;
  /** The call's tries that got no answer at all, that one included, and the time they took in all. */
  tries?: number;
  triedTotalMs?: number;
  /** Time the call spent waiting out QuickInbox's 429 answers before that. */
  rateLimitWaitMs: number;
  /** Time it spent waiting out 429 answers that did not come from the QuickInbox API. */
  foreignRateLimitWaitMs?: number;
  /** Which of QuickInbox's limits its last 429 came from, for the advice. */
  rateLimitKind?: RateLimitKind;
  /** True when the cut-off request is one that is never retried (a send): it may have gone through. */
  mayHaveGoneThrough?: boolean;
  /** " at https://quickinbox.net", for the advice about a QuickInbox that doesn't answer. */
  base?: string;
  /** Whose time the call had (the test's, or a fixture's or hook's own), for the tip about giving it more. */
  limit?: TimeLimit;
}

/** A call outside a wait could not finish before the test's own timeout (or a fixture's or hook's). */
function testTimeoutError(where: string, testLeftMs: number, info: TestTimeoutInfo): QuickInboxError {
  const left = formatDuration(Math.max(0, testLeftMs));
  const ownWait = info.rateLimitWaitMs;
  const foreignWait = info.foreignRateLimitWaitMs ?? 0;
  const waited = ownWait + foreignWait;
  const whose =
    foreignWait === 0
      ? "QuickInbox's rate limit"
      : ownWait === 0
        ? '"too many requests" answers that did not come from the QuickInbox API'
        : '"too many requests" answers (some of them not from the QuickInbox API)';
  const paused = waited >= 1000 ? `, and ${formatDuration(waited)} of it went to waiting out ${whose}` : '';
  // A limit of QuickInbox's that this message names is explained, with where to ask for more
  // (always: this message doesn't show QuickInbox's own words, which may say where to ask).
  const advice = paused && ownWait > 0 ? rateLimitAdvice(info.rateLimitKind) : '';
  const time = timeWords(info.limit);
  const tries = info.tries ?? 1;
  const unanswered =
    tries > 1 && info.triedTotalMs !== undefined
      ? `after ${tries} tries (${formatDuration(info.triedTotalMs)} in all)`
      : `after ${formatDuration(info.triedMs ?? 0)}`;
  // QuickInbox's own 429 answers came back, so this machine can reach it.
  const reached = ownWait > 0;
  const message =
    info.triedMs === undefined
      ? `QuickInbox could not finish ${where} before ${time.timeout}: ${time.who} had only ${left} left when the call started${paused}.${advice} ` +
        `${capitalized(time.tip)}.`
      : `QuickInbox had not answered ${where} ${unanswered}, and ${time.timeout} was near ` +
        `(${time.who} had ${left} left when the call started${paused}).${advice} ` +
        (reached
          ? `${capitalized(time.tip)}.`
          : `If QuickInbox is only slow, ${time.tip}; ` +
            `if it doesn't answer at all, more time won't help: check that this machine can reach QuickInbox${info.base ?? ''}.`);
  const maybeSent = info.mayHaveGoneThrough ? ` ${MAY_HAVE_GONE_THROUGH}` : '';
  const details: Record<string, unknown> = {
    method: info.method,
    path: info.path,
    testTimeLeftMs: Math.max(0, Math.round(testLeftMs)),
  };
  if (info.triedMs !== undefined) details.triedMs = Math.round(info.triedMs);
  if (info.triedMs !== undefined && tries > 1) {
    details.tries = tries;
    details.triedTotalMs = Math.round(info.triedTotalMs ?? 0);
  }
  if (ownWait > 0) details.rateLimitWaitMs = Math.round(ownWait);
  if (ownWait > 0 && info.rateLimitKind !== undefined) details.rateLimitKind = info.rateLimitKind;
  if (foreignWait > 0) details.foreignRateLimitWaitMs = Math.round(foreignWait);
  if (info.mayHaveGoneThrough) details.mayHaveGoneThrough = true;
  return new QuickInboxError(message + maybeSent, { code: 'TIMEOUT', details });
}

/** `triedMs`: how long the request that was cut off had; undefined when none could be sent. */
function deadlineError(where: string, deadline: number, triedMs?: number): QuickInboxError {
  return new DeadlineReached(`The wait's time ran out during ${where}.`, {
    code: 'TIMEOUT',
    // The deadline is on monotonicNow(): shown as the time of day it stands for now.
    details: { deadline: new Date(Date.now() + (deadline - monotonicNow())).toISOString(), triedMs },
  });
}

/** How far down the causes of an error are looked through, and how many in all. */
const CHAIN_DEPTH = 10;
const CHAIN_ITEMS = 50;

/**
 * The error and everything under it: its cause at every depth, and the errors of an
 * AggregateError. Bounded, and safe with a cause that points back up. `complete` is false
 * when the walk stopped before the end (too deep, too many, or a field that could not be read).
 */
function walkErrors(error: unknown): { items: unknown[]; complete: boolean } {
  const items: unknown[] = [];
  let complete = true;
  const visit = (value: unknown, depth: number): void => {
    if (value === undefined || value === null || items.includes(value)) return;
    if (depth > CHAIN_DEPTH || items.length >= CHAIN_ITEMS) {
      complete = false;
      return;
    }
    items.push(value);
    if (typeof value !== 'object') return;
    let cause: unknown;
    let inner: unknown[] | undefined;
    try {
      cause = (value as { cause?: unknown }).cause;
      const errors = (value as { errors?: unknown }).errors;
      inner = Array.isArray(errors) ? [...(errors as unknown[])] : undefined;
    } catch {
      complete = false;
      return;
    }
    visit(cause, depth + 1);
    if (inner) for (const item of inner) visit(item, depth + 1);
  };
  visit(error, 0);
  return { items, complete };
}

function errorChain(error: unknown): unknown[] {
  return walkErrors(error).items;
}

/** Messages that only say a request failed, not why: the reason is deeper down. */
const GENERIC_MESSAGES = new Set([
  'fetch failed',
  'request was cancelled.',
  'request was cancelled',
  'this operation was aborted',
  'the operation was aborted.',
  'the operation was aborted',
  'terminated',
]);

/** What one error of the chain says. */
function errorText(value: unknown): string {
  if (!(value instanceof Error)) return value !== null && typeof value === 'object' ? '' : String(value);
  if (value.message) return value.message;
  // Node reports a failed connection to a host with both IPv4 and IPv6 addresses as an
  // AggregateError with an empty message: the reasons are in .code and .errors.
  const parts: string[] = [];
  const code = (value as { code?: unknown }).code;
  if (typeof code === 'string') parts.push(code);
  const inner = (value as { errors?: unknown }).errors;
  if (Array.isArray(inner)) {
    for (const item of inner) if (item instanceof Error && item.message) parts.push(item.message);
  }
  return parts.join('; ');
}

/** Why a request failed, for messages. `host`: the base URL's host, for the advice about a proxy. */
function describeNetworkError(error: Error, requestTimeout: number, host: string): string {
  if (isTimeout(error)) return `no answer within ${formatDuration(requestTimeout)}`;
  const head = error.message || error.name || 'network error';
  if (isProxyLogin(error)) {
    return (
      `${head} (the answer was HTTP 407, which means a proxy between this machine and QuickInbox wants a login: ` +
      `check the proxy settings, such as HTTP_PROXY and HTTPS_PROXY, or ask for ${host} to be let through)`
    );
  }
  const causes = errorChain(error).slice(1);
  for (const item of causes) {
    const refused = proxyRefusal(item);
    if (refused !== undefined) {
      const status = refused ? ` with HTTP ${refused}${refused === '407' ? ', which means it wants a login' : ''}` : '';
      return (
        `${head} (a proxy between this machine and QuickInbox refused the connection${status}: ` +
        `check the proxy settings, such as HTTPS_PROXY, or ask for ${host} to be let through)`
      );
    }
  }
  // The first cause that says why, past the ones that only say that it failed.
  let causeText = '';
  for (const item of causes) {
    const text = errorText(item);
    if (!text) continue;
    if (!causeText) causeText = text;
    if (!GENERIC_MESSAGES.has(text.toLowerCase())) {
      causeText = text;
      break;
    }
  }
  return causeText && !head.includes(causeText) ? `${head} (${causeText})` : head;
}
