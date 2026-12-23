/**
 * Why a call failed. Every error this package throws is a {@link QuickInboxError}
 * with one of these codes, so tests can tell a slow email from a wrong API key.
 * (An error that your own `filter` throws is passed on as it is.)
 */
export type QuickInboxErrorCode =
  /** No API key was passed and `QUICKINBOX_API_KEY` is not set. */
  | 'MISSING_API_KEY'
  /**
   * QuickInbox refused the API key (HTTP 401). A 401 answer that isn't QuickInbox's (not JSON, or
   * JSON without the `error` text QuickInbox sends) came from something else, such as a proxy,
   * and has `details.notJson`. Also thrown before any request, with no status, when the key has
   * characters an API key can't have (a space, a line break, or a letter outside A to Z).
   */
  | 'INVALID_API_KEY'
  /**
   * The key is valid but can't do this (HTTP 403), or the plan doesn't allow it. For example: a key
   * limited to some namespaces asking for SMS, SMS with a key the team's owner didn't make, or a
   * delete with a key whose maker neither created the namespace nor is a team Owner or Admin.
   * A 403 answer that isn't QuickInbox's, such as a proxy's block page, has `details.notJson` (and
   * `details.challenged` when Cloudflare stopped the request with a check meant for web browsers).
   */
  | 'FORBIDDEN'
  /** The namespace, message, number or authenticator doesn't exist for this key (HTTP 404). */
  | 'NOT_FOUND'
  /** QuickInbox refused the request as malformed (HTTP 400). */
  | 'BAD_REQUEST'
  /** The request conflicts with the current state (HTTP 409). */
  | 'CONFLICT'
  /** The resource is gone, for example a saved authenticator past its end date (HTTP 410). */
  | 'GONE'
  /**
   * Too many requests (HTTP 429), when waiting as QuickInbox asked would take longer than the
   * call had left (or it was still refused after many waits). QuickInbox limits how many requests
   * an API key, and this machine's internet address, may make in a short time, how fast an
   * account may send email, and how much a new account may send in an hour: the message says
   * which limit it was. Also a sending allowance that is used up, such as the Free plan's monthly
   * sends (`details.reason` is 'allowance'), which waiting can't bring back. Need more? Email
   * support@quickinbox.net. A 429 answer that isn't QuickInbox's came from something else, such as
   * a proxy or Cloudflare, and has `details.notJson`: its message gives no advice about QuickInbox's limits.
   */
  | 'RATE_LIMITED'
  /**
   * QuickInbox answered with a 5xx error (reads and deletes are retried first), or with a 2xx
   * answer that isn't what the call needs. An answer that did not come from the QuickInbox API
   * (it isn't JSON, is empty, or is JSON without what QuickInbox sends: a proxy's page, an error
   * page of Cloudflare's, or a website at the base URL) has `details.notJson`, and
   * `details.rayId` when it came through Cloudflare; a 4xx one keeps the code of its status:
   * INVALID_API_KEY for 401, FORBIDDEN for 403, NOT_FOUND for 404, and so on. Such a 2xx or 5xx
   * answer to a send says nothing about whether the email went out, so it has
   * `details.mayHaveGoneThrough` (not when Cloudflare's check for web browsers stopped it).
   */
  | 'SERVER_ERROR'
  /**
   * QuickInbox could not be reached (DNS, TLS, connection reset, request timeout, a proxy that
   * refused the connection or wants a login), its answer was lost on the way, or the base URL
   * answered with a redirect. Reads and deletes are retried first, except after a redirect or a
   * proxy that wants a login.
   * A send is never retried, so it can't go out twice: when its answer was lost,
   * `details.mayHaveGoneThrough` is true and the email may already have been sent. (A send cut
   * off by the test's own timeout ends with TIMEOUT, and the same detail.)
   */
  | 'NETWORK_ERROR'
  /**
   * The email or SMS you waited for did not arrive in time. A wait ends with this code when its
   * time runs out, also when an email arrived but had no code or link: the message lists what
   * arrived and why each one didn't fit. When every check of the wait failed, it ends with the
   * last check's error instead (NETWORK_ERROR, SERVER_ERROR or RATE_LIMITED).
   *
   * Any other call made inside a test (createInbox, sendEmail, getEmail, deleteEmail,
   * getTotpCode, sms.getPhone...) also ends with TIMEOUT when it can't finish before the test's
   * own timeout; the message says so, and a send cut off this way has `details.mayHaveGoneThrough`.
   */
  | 'TIMEOUT'
  /** `expectNoEmail()` saw an email that should not have arrived. */
  | 'UNEXPECTED_EMAIL'
  /**
   * The namespace received more emails since the start of the time asked for than this package
   * reads in one go (5,000, or fewer when the emails are long), counting every address in it,
   * not only the matching ones: pass a later `since`, clean the namespace up, or give these tests
   * a namespace of their own. It also comes, with `details.deletedMeanwhile`, when emails were
   * deleted so fast while the package read the list that it could not read it whole: try again then.
   */
  | 'TOO_MANY_EMAILS'
  /**
   * No namespace this package can use: the account (or the key) has no active one, or the one
   * you named (option or `QUICKINBOX_NAMESPACE`) isn't on the key's account or is turned off.
   */
  | 'NO_NAMESPACE'
  /**
   * No phone number for SMS testing: the account has no active one, or the one you named
   * (option or `QUICKINBOX_PHONE_NUMBER`) isn't on the account or isn't active. The message
   * says which of those it came from.
   */
  | 'NO_PHONE_NUMBER'
  /** `getCode()` found no one-time code in the email or SMS (the waits end with TIMEOUT instead). */
  | 'CODE_NOT_FOUND'
  /** `getLink()` found no matching link in the email or SMS (the waits end with TIMEOUT instead). */
  | 'LINK_NOT_FOUND'
  /**
   * An argument or option passed to this package is not valid, such as options that aren't an
   * object, a `length` that isn't a whole number, or a helper given something other than text.
   */
  | 'INVALID_ARGUMENT'
  /**
   * A wait or request was cancelled through its `signal`, or a wait (or getTotpCode) was started
   * through the quickinbox fixture of a test that has already ended, or an inbox or phone it made.
   * A send cancelled while it was on its way has `details.mayHaveGoneThrough`: it may have
   * reached QuickInbox already (one cancelled while it waited out a rate limit was not sent).
   */
  | 'ABORTED';

export interface QuickInboxErrorOptions {
  code: QuickInboxErrorCode;
  /** HTTP status of the QuickInbox answer, when the error came from the API. */
  status?: number;
  /** Extra facts for debugging, such as the address that was waited on. */
  details?: Record<string, unknown>;
  cause?: unknown;
}

/** The one error type this package throws. Check `code` to see what went wrong. */
export class QuickInboxError extends Error {
  readonly code: QuickInboxErrorCode;
  readonly status: number | undefined;
  readonly details: Record<string, unknown> | undefined;

  /** `options.code` says what went wrong; without one (in JavaScript), it is INVALID_ARGUMENT. */
  constructor(message: string, options: QuickInboxErrorOptions) {
    const given: Partial<QuickInboxErrorOptions> = options !== null && typeof options === 'object' ? options : {};
    super(message, given.cause === undefined ? undefined : { cause: given.cause });
    this.name = 'QuickInboxError';
    this.code = typeof given.code === 'string' ? given.code : 'INVALID_ARGUMENT';
    this.status = given.status;
    this.details = given.details;
  }
}

/**
 * True when `error` is a {@link QuickInboxError} (optionally with the given code).
 * Works even if two copies of this package are loaded, unlike `instanceof`.
 */
export function isQuickInboxError(error: unknown, code?: QuickInboxErrorCode): error is QuickInboxError {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { name?: unknown; code?: unknown };
  if (candidate.name !== 'QuickInboxError' || typeof candidate.code !== 'string') return false;
  return code === undefined || candidate.code === code;
}
