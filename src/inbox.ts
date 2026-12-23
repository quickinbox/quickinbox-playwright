import {
  cappedNote,
  nextInterval,
  pauseBeforeNextCheck,
  resolveTimeout,
  timeoutDetails,
  trackWait,
  type ClientContext,
  type ResolvedTimeout,
} from './context.js';
import { Email, SHARED_DOMAIN, fullAddress, senderAddress, type RawEmail } from './email.js';
import { QuickInboxError, isQuickInboxError } from './errors.js';
import { checkCodeOptions, checkLinkOptions, type CodeOptions, type LinkOptions } from './extract.js';
import {
  WORKSPACE_URL,
  inParens,
  isDeadlineError,
  newRequestStats,
  rateLimitAdvice,
  serverMessage,
  wasSlowAnswer,
  type AnswerCheck,
  type HttpClient,
  type RateLimitKind,
  type RequestStats,
} from './http.js';
import { callerLocation, type CallerLocation } from './location.js';
import {
  anySignal,
  capitalized,
  checkMatcher,
  checkFlag,
  checkWaitTimeout,
  clockTime,
  describeMatcher,
  formatDuration,
  isObject,
  knownServerTime,
  longerTimeout,
  madeByThePackage,
  matchesText,
  monotonicNow,
  optionsOf,
  sleep,
  timeWords,
  toEpochMs,
  truncate,
  wallMinusMonotonic,
  type TextMatcher,
} from './util.js';

/** A namespace as the QuickInbox API describes it. */
export interface NamespaceInfo {
  id: number;
  /** The namespace name, the first part of every address in it: `<prefix>.<tag>@quickinbox.net`. */
  prefix: string;
  /** The mail domain: quickinbox.net, or your own verified domain. */
  domain: string;
  status: string;
}

/** Filters and limits for waiting on an email. Every filter that is set must match. */
export interface WaitForEmailOptions {
  /** The subject contains this text (any case) or matches this regular expression. */
  subject?: TextMatcher;
  /**
   * The sender's address (`email.from`, without a display name) contains this text (any case) or
   * matches this regular expression.
   */
  from?: TextMatcher;
  /** The text or the HTML contains this text (any case) or matches this regular expression. */
  body?: TextMatcher;
  /** Your own check: return true for the email you want. */
  filter?: (email: Email) => boolean | Promise<boolean>;
  /**
   * How long to wait, in milliseconds. Default: the client's timeout (60 s). 0 means no limit
   * of its own. Inside a Playwright test a wait never runs past the test's own timeout.
   */
  timeout?: number;
  /**
   * Only emails received at or after this time: a Date, or a time in milliseconds such as
   * Date.now() (seconds since 1970 work too). Default: when the inbox was made. On an address
   * you chose (a `tag`, or `quickinbox.inbox()`), emails that were already there then are
   * skipped too, unless you pass `since`.
   *
   * It is exact to about 2 seconds (a little more when QuickInbox answers slowly): QuickInbox
   * stamps emails in whole seconds, and its clock is measured over the network, so an email from
   * just before `since` can still count. To get
   * the code of a second email (after a resend), wait for the first one first: a later wait
   * skips it.
   *
   * A time you make is read on this machine's clock as it is when the call starts, so take it
   * right before the action; an email's or text's `receivedAt`, passed as it is, stays exact
   * even when this machine's clock changes. A time later than the call's start counts as its
   * start.
   */
  since?: Date | number;
  /** Also give an email that an earlier wait on this inbox already gave. Default false. */
  includeSeen?: boolean;
  /** Cancels the wait. */
  signal?: AbortSignal;
}

/** Wait options plus code options, for waitForCode(). */
export type WaitForCodeOptions = WaitForEmailOptions & CodeOptions;
/** Wait options plus link options, for waitForLink(). */
export type WaitForLinkOptions = WaitForEmailOptions & LinkOptions;

/** Filters and time for expectNoEmail(). Every filter that is set must match for an email to count. */
export interface ExpectNoEmailOptions {
  /** Only emails whose subject contains this text (any case) or matches this regular expression count. */
  subject?: TextMatcher;
  /** Only emails whose sender's address (`email.from`) contains this text or matches this regular expression count. */
  from?: TextMatcher;
  /** Only emails whose text or HTML contains this text or matches this regular expression count. */
  body?: TextMatcher;
  /** Your own check: return true for an email that should not arrive. */
  filter?: (email: Email) => boolean | Promise<boolean>;
  /** How long to watch, in milliseconds. Default 5000. */
  timeout?: number;
  /**
   * Only count emails received at or after this time (exact to about 2 seconds, as in the
   * waits). Default: when the inbox was made.
   */
  since?: Date | number;
  /** Cancels the check. */
  signal?: AbortSignal;
}

/**
 * How far back an inbox looks, for the small difference between this machine's clock and
 * QuickInbox's (which this package measures) and the whole seconds QuickInbox stores.
 */
const CLOCK_SLACK_SECONDS = 5;
/**
 * Slack for a `since` the caller gives: the listing starts this much before the earliest moment
 * it can stand for on QuickInbox's clock, which is measured and may have drifted since.
 */
const CALLER_SINCE_SLACK_SECONDS = 1;
const PAGE_SIZE = 100;
/** At most this many pages in one listing: 5,000 emails, or fewer when QuickInbox ends pages early (long emails). */
const MAX_PAGES = 50;
/** Later checks list only mail from this long before the newest one listed, in case one is stored late. */
const OVERLAP_SECONDS = 30;
/**
 * While mail stored late can still come in below where a listing got to, its next page starts
 * this many places early, to see where what it read now ends.
 */
const RECHECK_PLACES = 2;
/** A check is not started with less time left than this. */
const MIN_CHECK_MS = 100;
const NO_EMAIL_DEFAULT_MS = 5000;
/** How long the last check of expectNoEmail() may take, after the time it watches. */
const FINAL_CHECK_MS = 10_000;
/** The least time expectNoEmail() keeps for its last check, before the test's own timeout. */
const FINAL_ROOM_MS = 1000;
/** One answer slower than this makes a timeout message say QuickInbox answered slowly. */
const SLOW_ANSWER_MS = 2000;
/** At most this many other addresses are remembered from the listings, for near-miss hints. */
const MAX_OTHERS = 200;
/** The extra listing a timeout makes to spot an address that is almost the right one: at most this many pages. */
const HINT_PAGES = 5;
const HINT_BUDGET_MS = 2000;

const SEEN_MISS = 'an earlier wait on this inbox already returned it (pass includeSeen: true to get it again)';
const PREEXISTING_MISS = 'it was already there when this inbox was made (pass { since } to include older emails)';

interface Watch {
  context: ClientContext;
  namespace: NamespaceInfo;
  /** The full address, lower case. */
  address: string;
  /** The part before the @. */
  localPart: string;
  /** The value the API shows in `to` for this address. */
  apiTo: string;
  /** When the inbox was made, on this machine's clock. */
  createdAtMs: number;
  /** The same moment on QuickInbox's clock (the earliest it can be), for messages; undefined while its clock is not known. */
  createdServerMs: number | undefined;
  /** Start of the inbox's own window, in seconds on QuickInbox's clock. */
  sinceSeconds: number;
  /** The words of a made-up address without its random part, for near-miss hints. */
  label: string | undefined;
  /** Emails that were already at an address the caller chose when the inbox was made. */
  preexisting: Set<string>;
  /** Emails that a wait on this inbox has returned. */
  seen: Set<string>;
  /** Emails a wait is reading right now, so two waits at once never return the same one. */
  claimed: Set<string>;
  cache: Map<string, Email>;
}

/** The time window of one call. */
interface Window {
  /** Start, in seconds on QuickInbox's clock. */
  sinceSeconds: number;
  /** Start, on this machine's clock, as it was given (or when the inbox was made). */
  sinceLocalMs: number;
  /**
   * The start as the earliest moment on QuickInbox's clock it can be, fixed when the call began
   * (or when the clock was first known), so a later change of this machine's clock can't move it.
   */
  sinceServerMs?: number;
  /** True for the inbox's own window: then emails already at a chosen address are skipped. */
  own: boolean;
}

interface Scope {
  /** monotonicNow() by which the call must be over; undefined for no limit of its own. */
  deadline?: number;
  signal?: AbortSignal;
  /** Gathers what the requests took. */
  stats?: RequestStats;
}

/** The address as the API's `to` field shows it: the local part on quickinbox.net, the whole address elsewhere. */
export function apiToValue(address: string, domain: string): string {
  const lower = address.toLowerCase();
  return domain.toLowerCase() === SHARED_DOMAIN && lower.endsWith(`@${SHARED_DOMAIN}`) ? lower.slice(0, -SHARED_DOMAIN.length - 1) : lower;
}

function sameRecipient(apiTo: unknown, watch: Watch): boolean {
  if (typeof apiTo !== 'string') return false;
  const value = apiTo.trim().toLowerCase();
  return value === watch.apiTo || fullAddress(value) === watch.address;
}

function rawId(raw: RawEmail): string | undefined {
  const id = (raw as { id?: unknown }).id;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : undefined;
}

/** `started`: when the call began, on the monotonic clock (default: now). */
function windowFor(watch: Watch, since: Date | number | undefined, started = monotonicNow()): Window {
  if (since === undefined) {
    return { sinceSeconds: watch.sinceSeconds, sinceLocalMs: watch.createdAtMs, sinceServerMs: watch.createdServerMs, own: true };
  }
  if (!(since instanceof Date) && typeof since !== 'number') {
    throw new QuickInboxError('"since" must be a Date or a time in milliseconds (like Date.now()).', { code: 'INVALID_ARGUMENT' });
  }
  const givenMs = toEpochMs(since, 'since');
  const { http } = watch.context;
  // An email's or text's receivedAt, unchanged: QuickInbox's own time for it is known exactly.
  const known = knownServerTime(since);
  if (known !== undefined) return { sinceSeconds: Math.floor(known / 1000) - CALLER_SINCE_SLACK_SECONDS, sinceLocalMs: givenMs, sinceServerMs: known, own: false };
  // Later than the call's start counts as its start, read on this machine's clock as it is now:
  // after that clock stepped back, a `since` taken before the step would otherwise hide what is
  // still to come.
  const localMs = Math.min(givenMs, Date.now() - (monotonicNow() - started));
  // A time the caller gives is on this machine's clock; QuickInbox filters on its own.
  const serverSeconds = http.earliestServerSecond(localMs) - CALLER_SINCE_SLACK_SECONDS;
  return { sinceSeconds: serverSeconds, sinceLocalMs: localMs, sinceServerMs: http.earliestServerMs(localMs), own: false };
}

/**
 * True when an email or text surely arrived before a `since` the caller gave: the query asks from
 * a second earlier (the clocks differ), so this drops what came before it, given what is known of
 * QuickInbox's clock. One in the same second as `since` stays. The start is on QuickInbox's clock,
 * fixed when the call began, so a change of this machine's clock during the call can't move it.
 * @internal
 */
export function beforeCallerSince(http: HttpClient, window: { sinceLocalMs: number; sinceServerMs?: number; own: boolean }, receivedAt: number): boolean {
  if (window.own || !Number.isFinite(receivedAt)) return false;
  // QuickInbox's clock was not known when the call began: the first answer tells it.
  window.sinceServerMs ??= http.earliestServerMs(window.sinceLocalMs);
  return window.sinceServerMs !== undefined && (receivedAt + 1) * 1000 <= window.sinceServerMs;
}

/**
 * True when an email or text that QuickInbox stamped at `receivedAt` (whole seconds on its clock)
 * surely came after `localMs` on this machine's clock, whatever the two clocks differ by as far as
 * is known. False while QuickInbox's clock is not known. @internal
 */
export function cameSurelyAfter(http: HttpClient, receivedAt: number, localMs: number): boolean {
  if (!Number.isFinite(receivedAt)) return false;
  const earliest = http.earliestLocalMs(receivedAt);
  return earliest !== undefined && earliest >= localMs;
}

/**
 * When a window starts, on this machine's clock, on the same whole-second scale as the times of
 * emails and texts in messages (QuickInbox stamps them in whole seconds), so one that came after
 * the start is never shown before it. @internal
 */
export function windowStartMs(http: HttpClient, window: { sinceLocalMs: number; sinceServerMs?: number }): number {
  const serverMs = window.sinceServerMs;
  return serverMs === undefined ? window.sinceLocalMs : http.toLocalMs(Math.floor(serverMs / 1000) * 1000);
}

/**
 * " since 12:00:01 UTC" (with `own` after it for a window of the inbox's or phone's own) for a
 * message, or nothing for a `since` at or before 1970: then the window is all that QuickInbox keeps.
 * @internal
 */
export function sinceWords(http: HttpClient, window: { sinceLocalMs: number; sinceServerMs?: number; own: boolean }, own = ''): string {
  if (!window.own && window.sinceLocalMs <= 0) return '';
  return ` since ${clockTime(windowStartMs(http, window))}${window.own ? own : ''}`;
}

function checkFilters(options: { subject?: unknown; from?: unknown; body?: unknown; filter?: unknown }): void {
  checkMatcher(options.subject, 'subject');
  checkMatcher(options.from, 'from');
  checkMatcher(options.body, 'body');
  if (options.filter !== undefined && typeof options.filter !== 'function') {
    throw new QuickInboxError('"filter" must be a function that gets the email and returns true or false.', { code: 'INVALID_ARGUMENT' });
  }
}

/** What one call has listed so far. Later checks only ask for mail newer than what was seen. */
interface ListState {
  window: Window;
  /** Emails to this address, by id. */
  mine: Map<string, RawEmail>;
  /** Sort order of each email in `mine`: smaller is older. */
  order: Map<string, number>;
  listings: number;
  /**
   * Up to when (QuickInbox's clock, seconds) a complete listing has seen the mail: the later of
   * the newest `receivedAt` it listed and the moment it began. Later checks list from
   * OVERLAP_SECONDS before it, so they read only what is new.
   */
  listedUntilSeconds: number | undefined;
  /** True when a listing stopped at its page limit with more emails left: the oldest of the window were not read. */
  capped: boolean;
  /** How many different emails that listing read before it stopped. */
  cappedAfter: number;
  /**
   * Set while the last listing that ended was held back by emails deleted as it read: its list
   * was no longer than its pages could have held with nothing deleted meanwhile. It moved the
   * window on by nothing, so the next check reads that stretch again. The number is how many
   * different emails it read. A listing that gets through clears it; one that an error or the
   * time cut short leaves it, as nothing more is known then.
   */
  heldBackByDeletes: number | undefined;
  /** Other addresses the listings saw in the namespace (at most MAX_OTHERS), for near-miss hints. */
  others: Set<string>;
}

function newListState(window: Window): ListState {
  return {
    window,
    mine: new Map(),
    order: new Map(),
    listings: 0,
    listedUntilSeconds: undefined,
    capped: false,
    cappedAfter: 0,
    heldBackByDeletes: undefined,
    others: new Set(),
  };
}

/** What QuickInbox's mail list answer holds: anything else was not a mail list. */
const MAIL_LIST: AnswerCheck = { wanted: 'a list of emails', holds: (data) => Array.isArray(data.messages) };

/** What QuickInbox's answer with one email holds. @internal */
export const ONE_EMAIL: AnswerCheck = {
  wanted: 'the email',
  holds: (data) => isObject(data.message),
  where: 'GET /api/business/mail/:id',
};

/** Lists the emails to the watched address into `state`, page by page. */
async function listInto(watch: Watch, state: ListState, scope: Scope): Promise<void> {
  const { http } = watch.context;
  const since =
    state.listedUntilSeconds === undefined
      ? state.window.sinceSeconds
      : Math.max(state.window.sinceSeconds, state.listedUntilSeconds - OVERLAP_SECONDS);
  const listing = ++state.listings;
  const startedAt = Date.now();
  /** When the listing began, on QuickInbox's clock: from its first answer's Date header. */
  let beganOnServer: number | undefined;
  let newest = state.listedUntilSeconds;
  let offset = 0;
  /** Every place before this one, in the list as last counted, has been read. */
  let readUpTo = 0;
  /** The list's length in the last answer, to see mail deleted between two pages. */
  let lastTotal: number | undefined;
  /** How many places the list moved up since the listing began, as deleted mail left it. */
  let moved = 0;
  /** The pages' new places added up: how much of the list they could have read with nothing deleted. */
  let reach = 0;
  /** How many places before what was read this page starts, to see where that now ends. */
  let margin = 0;
  /** Every email this listing read, by id: a page read again repeats some. */
  const read = new Set<string>();
  for (let page = 0; ; page++) {
    if (page >= MAX_PAGES) {
      if (lastTotal !== undefined && lastTotal <= reach) {
        // Not more mail than the pages hold: emails deleted while they were read held them back.
        // The window stays where it was, so the next check reads it again.
        state.heldBackByDeletes = read.size;
        return;
      }
      state.capped = true;
      state.cappedAfter = read.size;
      break;
    }
    const response = await http.request<{ messages: unknown[]; total?: unknown }>('GET', '/api/business/mail', {
      query: { namespace: watch.namespace.prefix, to: watch.apiTo, since, view: 'list', limit: PAGE_SIZE, offset },
      retry: true,
      deadline: scope.deadline,
      signal: scope.signal,
      stats: scope.stats,
      expect: MAIL_LIST,
    });
    if (beganOnServer === undefined) {
      const date = Date.parse(response.headers.get('date') ?? '');
      if (Number.isFinite(date)) beganOnServer = Math.floor(date / 1000);
    }
    const messages = response.data.messages;
    const total = Number(response.data?.total);
    // QuickInbox counts the list and cuts the page again for every request, newest first. When
    // mail was deleted since the last request (another test's deleteEmails(), or the plan's oldest
    // emails going), every email after it moved up a place, so the first one not read yet may now
    // sit up to that many places earlier: what is known to be read ends that much earlier. New
    // mail comes in at the top, but an email stored late can come in below where the listing got
    // to, and then the list is no shorter for one deleted above it: the page that starts a few
    // places early (below) shows that. The emails read twice are dropped by id.
    const dropped = Number.isFinite(total) && lastTotal !== undefined ? lastTotal - total : 0;
    if (Number.isFinite(total)) lastTotal = total;
    if (dropped > 0) {
      moved += dropped;
      readUpTo = Math.max(0, readUpTo - dropped);
    }
    /** The last email in this page that was read already: what was read now ends there. */
    let lastRead = -1;
    messages.forEach((item, position) => {
      const id = item && typeof item === 'object' ? rawId(item as RawEmail) : undefined;
      if (id !== undefined && read.has(id)) lastRead = position;
    });
    // A page that starts within what was read but holds none of it: the list moved up more than
    // its length tells, and an email not read yet may sit before the page. The list is read from
    // its top again.
    const lost = offset > 0 && offset < readUpTo && messages.length > 0 && lastRead === -1;
    messages.forEach((item, position) => {
      if (!item || typeof item !== 'object') return;
      const raw = item as RawEmail;
      const id = rawId(raw);
      if (id === undefined) return;
      read.add(id);
      const at = Number(raw.receivedAt);
      if (Number.isFinite(at) && (newest === undefined || at > newest)) newest = at;
      if (!sameRecipient(raw.to, watch)) {
        if (typeof raw.to === 'string' && raw.to.trim() !== '' && state.others.size < MAX_OTHERS) {
          state.others.add(fullAddress(raw.to));
        }
        return;
      }
      if (state.mine.has(id) || beforeCallerSince(http, state.window, at)) return;
      state.mine.set(id, raw);
      // The API lists newest first: within one listing a later position is older. Places the
      // list moved up are added back, so an email read after a delete still sorts as it stood.
      state.order.set(id, listing * 1e7 - (offset + moved + position));
    });
    reach += Math.max(0, messages.length - margin);
    if (lost) readUpTo = 0;
    // A page that starts within what was read, or holds some of it, carries it on to the page's
    // end. One that starts after it (the list moved up since the last request) leaves a gap, read
    // again next.
    else if (offset <= readUpTo || lastRead >= 0) readUpTo = Math.max(readUpTo, offset + messages.length);
    const more = lost || (Number.isFinite(total) ? readUpTo < total : messages.length >= PAGE_SIZE);
    if (!more) break;
    // An empty page ends the listing, unless deletes moved the list's end before it: what is
    // left is then read from further up.
    if (messages.length === 0 && !(Number.isFinite(total) && offset >= total)) break;
    // Mail stored late comes in OVERLAP_SECONDS at most after its time: while where the listing
    // got to is more recent than that, the next page starts a few places early. Not for a page
    // of one email (QuickInbox ends pages early for long emails): that page must move on.
    const lastAt = Number(messages.length > 0 ? (messages[messages.length - 1] as RawEmail | null)?.receivedAt : undefined);
    const settled = Number.isFinite(lastAt) && beganOnServer !== undefined && lastAt < beganOnServer - OVERLAP_SECONDS - CLOCK_SLACK_SECONDS;
    margin = lost || settled ? 0 : Math.min(RECHECK_PLACES, Math.floor(messages.length / 2));
    // The next page starts as many places early as the list just moved up: if it moves as much
    // again before then, the page still starts within what was read, so a list that keeps
    // getting shorter is still read through.
    offset = Math.max(0, readUpTo - Math.max(0, dropped) - margin);
  }
  // Only a listing that ran to its end moves the window on: an error above leaves it as it was.
  // The start is QuickInbox's own time, so a step of this machine's clock during the listing can't
  // move the window past emails still to come. Without a Date header, this machine's time stands in,
  // on QuickInbox's clock as its answers have told it. Without the start, a namespace that went
  // quiet after a burst would be read again at every check.
  const began = beganOnServer ?? Math.floor(http.toServerMs(startedAt) / 1000);
  state.listedUntilSeconds = Math.max(newest ?? began, began);
  state.heldBackByDeletes = undefined;
}

/** The emails listed so far, oldest first. */
function sortedMine(state: ListState): RawEmail[] {
  const entries = [...state.mine.entries()];
  entries.sort(([idA, a], [idB, b]) => {
    const byTime = (Number(a.receivedAt) || 0) - (Number(b.receivedAt) || 0);
    return byTime !== 0 ? byTime : (state.order.get(idA) ?? 0) - (state.order.get(idB) ?? 0);
  });
  return entries.map(([, raw]) => raw);
}

async function loadEmail(watch: Watch, id: string, scope: Scope): Promise<Email | undefined> {
  const cached = watch.cache.get(id);
  if (cached) return cached;
  const response = await watch.context.http.request<{ message: RawEmail }>('GET', `/api/business/mail/${encodeURIComponent(id)}`, {
    query: { namespace: watch.namespace.prefix },
    retry: true,
    deadline: scope.deadline,
    signal: scope.signal,
    stats: scope.stats,
    acceptStatuses: [404],
    expect: ONE_EMAIL,
  });
  // 404: deleted or expired between the list and this call.
  if (response.status === 404) return undefined;
  const email = new Email(response.data.message, { namespace: watch.namespace.prefix, http: watch.context.http });
  watch.cache.set(id, email);
  return email;
}

/** Why a listed email was not the one wanted, for the timeout message. */
type Miss = string;

interface Filters {
  subject?: TextMatcher;
  from?: TextMatcher;
  body?: TextMatcher;
  filter?: (email: Email) => boolean | Promise<boolean>;
}

async function emailMiss(email: Email, options: Filters): Promise<Miss | undefined> {
  if (options.subject !== undefined && !matchesText(email.subject, options.subject)) {
    return `subject doesn't match ${describeMatcher(options.subject)}`;
  }
  if (options.from !== undefined && !matchesText(email.from, options.from)) {
    return `sender doesn't match ${describeMatcher(options.from)}`;
  }
  if (options.body !== undefined && !matchesText(email.text, options.body) && !matchesText(email.html, options.body)) {
    return `text doesn't match ${describeMatcher(options.body)}${email.cutNote}`;
  }
  if (options.filter && !(await options.filter(email))) return 'your filter returned false';
  return undefined;
}

function listMiss(raw: RawEmail, options: Filters): Miss | undefined {
  if (options.subject !== undefined && !matchesText(String(raw.subject ?? ''), options.subject)) {
    return `subject doesn't match ${describeMatcher(options.subject)}`;
  }
  if (options.from !== undefined && !matchesText(senderAddress(raw.from), options.from)) {
    return `sender doesn't match ${describeMatcher(options.from)}`;
  }
  return undefined;
}

function describeFilters(options: Filters): string {
  const parts: string[] = [];
  if (options.subject !== undefined) parts.push(`subject ${describeMatcher(options.subject)}`);
  if (options.from !== undefined) parts.push(`from ${describeMatcher(options.from)}`);
  if (options.body !== undefined) parts.push(`text ${describeMatcher(options.body)}`);
  if (options.filter) parts.push('your filter');
  return parts.length ? ` (${parts.join(', ')})` : '';
}

/** The time an email arrived, on this machine's clock. */
function receivedLocalMs(http: HttpClient, raw: RawEmail): number {
  return http.toLocalMs((Number(raw.receivedAt) || 0) * 1000);
}

/** A failed check that the next one may get past: the wait goes on and says so if it times out. */
function isTransient(error: unknown): error is QuickInboxError {
  if (!isQuickInboxError(error)) return false;
  switch (error.code) {
    case 'RATE_LIMITED':
      return error.details?.reason !== 'allowance';
    case 'SERVER_ERROR':
      return true;
    case 'NETWORK_ERROR':
      return error.details?.redirect !== true;
    default:
      return false;
  }
}

/** How the checks of one wait went. @internal */
export interface Health {
  /** Checks that got their answers. */
  ok: number;
  failed: number;
  last: QuickInboxError | undefined;
  /** True when `last` came from reading an email the check had listed, not from the listing. */
  lastFromRead: boolean;
  /** True when the time ran out during the last check, so it neither got its answers nor failed. */
  cut: boolean;
  /** The slowest single request of the wait, in milliseconds (pauses for 429 answers don't count). */
  slowestAnswerMs: number;
  /** True when the last check was cut off: QuickInbox had not answered when the time ran out. */
  cutOff: boolean;
  /**
   * Set when the time ran out in the last check after its listing got through, while the emails
   * it listed were read: how many it had read by then.
   */
  cutWhileReading: number | undefined;
  /** HTTP 429 answers ("too many requests") that QuickInbox itself gave the checks. */
  rateLimited: number;
  /** Time the checks spent waiting those out, in milliseconds. */
  rateLimitWaitMs: number;
  rateLimitKind: RateLimitKind | undefined;
  /** HTTP 429 answers that did not come from the QuickInbox API, the time spent waiting them out, and who most likely sent them. */
  foreignRateLimited: number;
  foreignRateLimitWaitMs: number;
  foreignRateLimitHint: string | undefined;
}

/** @internal */
export function newHealth(): Health {
  return {
    ok: 0,
    failed: 0,
    last: undefined,
    lastFromRead: false,
    cut: false,
    slowestAnswerMs: 0,
    cutOff: false,
    cutWhileReading: undefined,
    rateLimited: 0,
    rateLimitWaitMs: 0,
    rateLimitKind: undefined,
    foreignRateLimited: 0,
    foreignRateLimitWaitMs: 0,
    foreignRateLimitHint: undefined,
  };
}

/** Adds what one check's requests took to the wait's health. @internal */
export function addStats(health: Health, stats: RequestStats): void {
  health.slowestAnswerMs = Math.max(health.slowestAnswerMs, stats.slowestTryMs);
  health.rateLimited += stats.rateLimited;
  health.rateLimitWaitMs += stats.rateLimitWaitMs;
  if (stats.rateLimitKind) health.rateLimitKind = stats.rateLimitKind;
  health.foreignRateLimited += stats.foreignRateLimited;
  health.foreignRateLimitWaitMs += stats.foreignRateLimitWaitMs;
  if (stats.foreignRateLimitHint) health.foreignRateLimitHint = stats.foreignRateLimitHint;
}

/** The details every wait's TIMEOUT error gives about how QuickInbox answered. @internal */
export function healthDetails(health: Health): Record<string, unknown> {
  const rateLimited = health.rateLimited + health.foreignRateLimited;
  return {
    failedChecks: health.failed,
    lastError: health.last ? { code: health.last.code, message: health.last.message } : undefined,
    slowAnswer: answeredSlowly(health) || undefined,
    slowestAnswerMs: health.slowestAnswerMs > 0 ? Math.round(health.slowestAnswerMs) : undefined,
    rateLimited: rateLimited > 0 ? rateLimited : undefined,
    foreignRateLimited: health.foreignRateLimited > 0 ? health.foreignRateLimited : undefined,
  };
}

/** True when the wait's message says QuickInbox answered slowly. @internal */
export function answeredSlowly(health: Health): boolean {
  return health.cutOff || health.slowestAnswerMs >= SLOW_ANSWER_MS;
}

/** The line of a timeout message about the checks that failed, counting one the time cut. @internal */
export function failedChecksLine(health: Health): string | undefined {
  if (health.failed === 0 || !health.last) return undefined;
  const checks = health.ok + health.failed + (health.cut ? 1 : 0);
  const error = health.last.message.split('\n')[0];
  return health.failed === 1
    ? `1 of ${checks} check${checks === 1 ? '' : 's'} failed, with: ${error}`
    : `${health.failed} of ${checks} checks failed, the last of them with: ${error}`;
}

/**
 * Before a check: the time to keep for it, so a check isn't started that can't end before
 * the deadline. That is as long as one request of the last check took: pauses for 429
 * answers, and the time to read many pages or emails, don't count. @internal
 */
export function roomForCheck(stats: RequestStats): number {
  return Math.max(stats.slowestTryMs, MIN_CHECK_MS);
}

/** Lines for a timeout message about how QuickInbox answered: slow answers and rate limits. @internal */
export function answerLines(health: Health): string[] {
  const lines: string[] = [];
  if (health.cutOff) {
    lines.push('The last check was still waiting for an answer from QuickInbox when the time ran out: QuickInbox answered slowly.');
  } else if (health.slowestAnswerMs >= SLOW_ANSWER_MS) {
    // One slow answer costs about one check: say how few there were only when that mattered.
    // (When no check finished, the message's first line already says so.)
    const checks = health.ok + health.failed;
    lines.push(
      `QuickInbox answered slowly: one request took ${formatDuration(health.slowestAnswerMs)}` +
        (checks === 1 ? ', so there was time for only 1 check.' : '.'),
    );
  }
  const times = (count: number): string => (count === 1 ? 'once' : `${count} times`);
  const paused = (ms: number): string => (ms >= 1000 ? `, and the checks paused ${formatDuration(ms)} for it.` : '.');
  if (health.rateLimited > 0) {
    lines.push(
      `QuickInbox asked to slow down (HTTP 429, too many requests) ${times(health.rateLimited)}${paused(health.rateLimitWaitMs)}` +
        rateLimitAdvice(health.rateLimitKind),
    );
  }
  // Not one of QuickInbox's limits: no advice about those, only who most likely sent it.
  if (health.foreignRateLimited > 0) {
    lines.push(
      'An answer that did not come from the QuickInbox API asked to slow down (HTTP 429, too many requests) ' +
        `${times(health.foreignRateLimited)}${paused(health.foreignRateLimitWaitMs)}` +
        (health.foreignRateLimitHint ? ` ${health.foreignRateLimitHint}` : ''),
    );
  }
  return lines;
}

/** How far one check got, for what a wait whose time ran out says. */
interface CheckProgress {
  /** True once the check's listing ran to its end. */
  listed: boolean;
  /** How many of the listed emails it read. */
  reads: number;
}

/** What a wait knows about the emails it could not read: by id, the first line of the last error, and how often. */
interface ReadTrouble {
  failed: Map<string, { count: number; message: string }>;
  /** Emails that fit, found after an older email that could not be read, until a later check reads them again: see checkOnce. */
  heldBack: Set<string>;
}

function newReadTrouble(): ReadTrouble {
  return { failed: new Map(), heldBack: new Set() };
}

/**
 * One check: lists the address and returns the oldest email that no other wait has
 * returned, passes the filters, and in which `pick` finds what the caller wants.
 *
 * An email QuickInbox can't serve right now (an error that a later try may not get) doesn't
 * stop the check: the newer ones are read too, and the check fails with that error only when
 * none of them is found. The first time an email can't be read, one found after it waits for
 * the next check, so that waits still return the emails in the order they arrived; once it
 * fails again, it no longer keeps the newer ones from being returned.
 */
async function checkOnce<T>(
  watch: Watch,
  state: ListState,
  options: WaitForEmailOptions,
  misses: Map<string, Miss>,
  pick: (email: Email) => { value: T } | { miss: Miss },
  scope: Scope,
  progress: CheckProgress,
  trouble: ReadTrouble,
): Promise<{ email: Email; value: T } | undefined> {
  await listInto(watch, state, scope);
  progress.listed = true;
  /** The first error of this check's reads: the check fails with it when nothing is found. */
  let failure: QuickInboxError | undefined;
  /** An email could not be read for the first time: one found after it waits for the next check. */
  let holdBack = false;
  for (const raw of sortedMine(state)) {
    const id = rawId(raw) as string;
    // Within one wait the answer for an email never changes: check each email once.
    if (misses.has(id)) continue;
    if (state.window.own && watch.preexisting.has(id)) {
      misses.set(id, PREEXISTING_MISS);
      continue;
    }
    const claim = !options.includeSeen;
    if (claim) {
      if (watch.seen.has(id)) {
        misses.set(id, SEEN_MISS);
        continue;
      }
      // Another wait on this inbox is reading it right now: look again at the next check.
      if (watch.claimed.has(id)) continue;
    }
    const early = listMiss(raw, options);
    if (early) {
      misses.set(id, early);
      continue;
    }
    if (claim) watch.claimed.add(id);
    try {
      let email: Email | undefined;
      try {
        email = await loadEmail(watch, id, scope);
      } catch (error) {
        if (isDeadlineError(error) || !isTransient(error)) throw error;
        const before = trouble.failed.get(id);
        trouble.failed.set(id, { count: (before?.count ?? 0) + 1, message: error.message.split('\n')[0] ?? '' });
        if (before === undefined) holdBack = true;
        failure ??= error;
        continue;
      }
      progress.reads++;
      trouble.failed.delete(id);
      // Read again: whether it is held back is up to this check.
      trouble.heldBack.delete(id);
      if (!email) {
        misses.set(id, 'it was deleted before it could be read');
        continue;
      }
      const late = await emailMiss(email, options);
      if (late) {
        misses.set(id, late);
        continue;
      }
      const picked = pick(email);
      if ('miss' in picked) {
        misses.set(id, picked.miss);
        continue;
      }
      if (claim && watch.seen.has(id)) {
        misses.set(id, SEEN_MISS);
        continue;
      }
      if (holdBack) {
        // An older email could not be read yet: it may be the one. Look again at the next check.
        trouble.heldBack.add(id);
        break;
      }
      watch.seen.add(id);
      return { email, value: picked.value };
    } finally {
      if (claim) watch.claimed.delete(id);
    }
  }
  if (failure) throw failure;
  return undefined;
}

/**
 * A wait that the test's own timeout (or a fixture's or hook's) left too little time to check
 * even once: its TIMEOUT says so at once, instead of blaming QuickInbox's answers. `what`: "wait
 * for the email at ...". @internal
 */
export function noTimeToCheck(what: string, timeout: ResolvedTimeout, details: Record<string, unknown>): QuickInboxError {
  const time = timeWords(timeout.limit);
  return new QuickInboxError(
    `Could not ${what}: ${time.who} itself had only ${formatDuration(Math.max(0, timeout.cappedBy ?? 0))} left, too little to check at all. ` +
      `${capitalized(time.tip)}.`,
    { code: 'TIMEOUT', details: { ...details, ...timeoutDetails(timeout) } },
  );
}

/**
 * Checks the namespace until an email to the watched address passes the filters and
 * `pick` finds what the caller wants in it, or the time is up.
 */
async function waitFor<T>(
  watch: Watch,
  options: WaitForEmailOptions,
  wanted: string,
  pick: (email: Email) => { value: T } | { miss: Miss },
): Promise<{ email: Email; value: T }> {
  checkFilters(options);
  checkFlag(options.includeSeen, 'includeSeen');
  const { context } = watch;
  const signal = anySignal(options.signal, context.runtime.signal);
  const timeout = resolveTimeout(context, options.timeout);
  if (timeout.cappedBy !== undefined && timeout.ms < MIN_CHECK_MS) throw noTimeToCheck(`wait for the ${wanted} at ${watch.address}`, timeout, { address: watch.address });
  const started = monotonicNow();
  const deadline = started + timeout.ms;
  const scope: Scope = { deadline: Number.isFinite(deadline) ? deadline : undefined, signal };
  // A `since` is put on QuickInbox's clock. When this machine's clock moved since that was read,
  // it is read again first, inside the wait's own time, and only then is the window fixed.
  let clockRead = options.since === undefined || !context.http.clockStale();
  let state = newListState(windowFor(watch, options.since, started));
  const misses = new Map<string, Miss>();
  const trouble = newReadTrouble();
  const health = newHealth();
  let interval = context.pollInterval;
  // In case the wait times out: near misses from one extra listing, made alongside its last
  // checks so it never makes the wait longer, and stopped when the wait ends.
  const hintFrom = deadline - Math.min(HINT_BUDGET_MS, Math.max(250, timeout.ms / 4));
  const hintStop = new AbortController();
  let hint: Promise<string[]> | undefined;

  try {
    for (;;) {
      const stats = newRequestStats();
      const progress: CheckProgress = { listed: false, reads: 0 };
      try {
        if (!clockRead) {
          await context.http.refreshClock({ ...scope, stats });
          clockRead = true;
          state = newListState(windowFor(watch, options.since, started));
        }
        const found = await checkOnce(watch, state, options, misses, pick, { ...scope, stats }, progress, trouble);
        health.ok++;
        if (found) return found;
      } catch (error) {
        if (isDeadlineError(error)) {
          health.cut = true;
          health.cutOff = wasSlowAnswer(error);
          if (progress.listed) health.cutWhileReading = progress.reads;
          break;
        }
        if (!isTransient(error)) throw error;
        health.failed++;
        health.last = error;
        health.lastFromRead = progress.listed;
      } finally {
        addStats(health, stats);
      }
      const room = roomForCheck(stats);
      const left = deadline - monotonicNow();
      const last = left <= room;
      const pause = last ? 0 : Math.min(pauseBeforeNextCheck(interval, context.http), left - room);
      if (
        hint === undefined &&
        Number.isFinite(deadline) &&
        // The next check starts in the last stretch, or there is none: list alongside it, now.
        (last || monotonicNow() + pause >= hintFrom) &&
        health.ok > 0 &&
        listingAgainHelps(state) &&
        // A slow QuickInbox would make the extra listing slow too: skip it then.
        !answeredSlowly(health)
      ) {
        hint = listNearMisses(watch, state, deadline, anySignal(signal, hintStop.signal));
      }
      if (last) break;
      await sleep(pause, signal);
      interval = nextInterval(interval, context.pollInterval);
    }
    // Every check failed (the last one may have been cut before it could read anything): the
    // problem is reaching QuickInbox, or reading the emails it listed, not the email. Not when the
    // last check's listing got through after a listing failed: QuickInbox answers again, and what
    // arrived is known. Nor when the time ran out while the last check read the listed emails: the
    // timeout says what arrived.
    const listedLast = health.cutWhileReading !== undefined;
    const cutWhileReading = listedLast && ((health.cutWhileReading ?? 0) > 0 || health.cutOff);
    const listingAnswersAgain = listedLast && !health.lastFromRead;
    if (health.ok === 0 && health.last && !cutWhileReading && !listingAnswersAgain) throw health.last;
    throw await timeoutError(watch, options, wanted, timeout, started, state, misses, trouble, health, hint);
  } finally {
    hintStop.abort();
  }
}

/** Addresses in the namespace, among those the wait's own listings saw, that are almost the watched one. */
function seenNearMisses(watch: Watch, state: ListState): string[] {
  return [...state.others].filter((address) => isNearMiss(address, watch)).slice(0, 3);
}

/**
 * True when one extra listing of the whole namespace can show near misses that the wait's own
 * listings could not: they saw no other address (QuickInbox may list only this one), or more
 * than they keep.
 */
function listingAgainHelps(state: ListState): boolean {
  return state.others.size === 0 || state.others.size >= MAX_OTHERS;
}

/**
 * Addresses in the namespace that are almost the watched one, from one extra listing of the
 * whole namespace (a few pages, newest first) made until `until`, the wait's own end: it runs
 * alongside the wait's last checks, so it never makes the wait longer.
 */
async function listNearMisses(watch: Watch, state: ListState, until: number, signal: AbortSignal | undefined): Promise<string[]> {
  const window = state.window;
  const found = new Set<string>();
  try {
    // A few pages, newest first, as long as the time allows: the slip may be among many other emails.
    for (let page = 0, offset = 0; page < HINT_PAGES && found.size < 3; page++) {
      const left = until - monotonicNow();
      if (left < 100) break;
      const response = await watch.context.http.request<{ messages: unknown[]; total?: unknown }>('GET', '/api/business/mail', {
        query: { namespace: watch.namespace.prefix, since: window.sinceSeconds, view: 'list', limit: PAGE_SIZE, offset },
        deadline: until,
        timeout: left,
        signal,
        expect: MAIL_LIST,
      });
      const messages = response.data.messages;
      for (const item of messages) {
        const to = item && typeof item === 'object' ? (item as RawEmail).to : undefined;
        if (typeof to !== 'string' || sameRecipient(to, watch)) continue;
        const address = fullAddress(to);
        if (isNearMiss(address, watch)) found.add(address);
        if (found.size >= 3) break;
      }
      offset += messages.length;
      const total = Number(response.data?.total);
      const more = Number.isFinite(total) ? offset < total : messages.length >= PAGE_SIZE;
      if (messages.length === 0 || !more) break;
    }
  } catch {
    // Only a hint: give what was found before the time ran out.
  }
  return [...found];
}

/** True when `other` looks like a slip for the watched address, not another test's inbox. */
function isNearMiss(other: string, watch: Watch): boolean {
  const at = other.lastIndexOf('@');
  const otherLocal = at === -1 ? other : other.slice(0, at);
  // The watched address's own domain: quickinbox.net for an inbox there in a namespace with a domain of its own.
  const ownDomain = watch.address.slice(watch.address.lastIndexOf('@') + 1);
  const otherDomain = at === -1 ? SHARED_DOMAIN : other.slice(at + 1);
  if (otherLocal === watch.localPart) return otherDomain !== ownDomain;
  const prefix = `${watch.namespace.prefix}.`;
  const ours = watch.localPart.startsWith(prefix) ? watch.localPart.slice(prefix.length) : watch.localPart;
  const theirs = otherLocal.startsWith(prefix) ? otherLocal.slice(prefix.length) : otherLocal;
  if (watch.label !== undefined && theirs === watch.label) return true;
  // The app dropped the end of the address (such as its random part). The other way round,
  // a longer address that starts with ours is most likely another test's inbox. Not when the
  // only difference is more digits at the end ("qa-user-1" for "qa-user-12", "order-4" for
  // "order-42"): those are numbered inboxes of other tests, as below.
  const digitsAdded = /\d$/.test(theirs) && /^\d+$/.test(ours.slice(theirs.length));
  if (theirs.length >= 3 && ours.startsWith(theirs) && !digitsAdded) return true;
  // Ours with a number added ("qa-user-2" for "qa-user"): another worker's inbox.
  if (theirs.startsWith(ours) && /^[-_.]?\d+$/.test(theirs.slice(ours.length))) return false;
  // Addresses that differ only in their numbers, such as one tag per worker ("qa-user-1",
  // "qa-user-2"), are other tests' inboxes: a typo rarely changes just a number.
  if (ours.replace(/\d+/g, '') === theirs.replace(/\d+/g, '')) return false;
  return Math.min(ours.length, theirs.length) >= 4 && editDistance(ours, theirs, 2) <= 2;
}

/** Levenshtein distance, giving up (returning max + 1) once it is clearly above `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const value = Math.min((previous[j] as number) + 1, (current[j - 1] as number) + 1, (previous[j - 1] as number) + cost);
      current.push(value);
      if (value < best) best = value;
    }
    if (best > max) return max + 1;
    previous = current;
  }
  return previous[b.length] as number;
}

const NOT_READ: Miss = 'not read yet: the time ran out first';

function missFor(watch: Watch, id: string, misses: Map<string, Miss>, trouble: ReadTrouble): Miss {
  const miss = misses.get(id);
  if (miss !== undefined) return miss;
  if (watch.seen.has(id)) return 'another wait on this inbox returned it';
  if (watch.claimed.has(id)) return 'another wait on this inbox was reading it';
  const failed = trouble.failed.get(id);
  if (failed) return `could not be read: ${failed.message}`;
  if (trouble.heldBack.has(id)) return 'it fits, but an older email could not be read yet, and the time ran out before the wait could return it';
  return NOT_READ;
}

/**
 * True when a listing of the wait ran to its end, so it is known what arrived: also when the time
 * ran out while the listed emails were read, before that check could finish.
 */
function listedOnce(state: ListState, health: Health): boolean {
  return health.ok > 0 || state.listedUntilSeconds !== undefined;
}

async function timeoutError(
  watch: Watch,
  options: WaitForEmailOptions,
  wanted: string,
  timeout: ResolvedTimeout,
  started: number,
  state: ListState,
  misses: Map<string, Miss>,
  trouble: ReadTrouble,
  health: Health,
  hint: Promise<string[]> | undefined,
): Promise<QuickInboxError> {
  const { http } = watch.context;
  const elapsed = formatDuration(monotonicNow() - started);
  const listed = sortedMine(state).map((raw) => ({ raw, id: rawId(raw) as string }));
  const wasThere = ({ id }: { id: string }): boolean => state.window.own && watch.preexisting.has(id);
  const arrived = listed.filter((item) => !wasThere(item));
  const already = listed.filter(wasThere);
  const describe = ({ raw }: { raw: RawEmail }): string =>
    `${clockTime(receivedLocalMs(http, raw))} "${truncate(String(raw.subject ?? ''), 70)}" from ${senderAddress(raw.from) || 'an unknown sender'}`;
  const lines: string[] = [];
  let near: string[] = [];

  // When the test's own timeout cut the wait, a longer { timeout } can't help: the note at the end says what does.
  const cut = timeout.cappedBy !== undefined;
  const known = listedOnce(state, health);
  if (!known) {
    // No listing ever finished: nothing is known about what arrived.
    lines.push(
      `No check of ${watch.address} finished within ${elapsed}, so it is not known whether the ${wanted}${describeFilters(options)} arrived.`,
      ...answerLines(health),
      'Tips:',
      cut ? '  - Try again shortly.' : `  - Wait longer with ${longerTimeout(timeout.requestedMs)}, and try again shortly.`,
      `  - See every email that arrived in the Mail Viewer: ${WORKSPACE_URL}`,
    );
  } else {
    lines.push(`No ${wanted}${describeFilters(options)} arrived at ${watch.address} within ${elapsed}.`);
    const sinceText = sinceWords(http, state.window, ', when the inbox was made');
    if (arrived.length === 0) {
      lines.push(`Nothing ${already.length > 0 ? 'new ' : ''}has arrived at this address${sinceText}.`);
    } else {
      // Some were never checked: don't say that none fit.
      const allChecked = arrived.every((item) => misses.has(item.id) || watch.seen.has(item.id));
      lines.push(
        `${arrived.length} email${arrived.length === 1 ? '' : 's'} arrived at this address${sinceText}, ` +
          `but none fit${allChecked ? '' : ' or was read in time'}:`,
      );
      for (const item of arrived.slice(-10)) lines.push(`  - ${describe(item)}: ${missFor(watch, item.id, misses, trouble)}`);
      if (arrived.length > 10) lines.push(`  (and ${arrived.length - 10} older ones)`);
    }
    if (already.length > 0) {
      lines.push(
        `${already.length} email${already.length === 1 ? ' was' : 's were'} already at this address when the inbox was made; ` +
          'waits skip those (pass { since } to include them):',
      );
      for (const item of already.slice(-3)) lines.push(`  - ${describe(item)}`);
      if (already.length > 3) lines.push(`  (and ${already.length - 3} older ones)`);
    }
    if (state.heldBackByDeletes !== undefined) {
      lines.push(
        `Emails in namespace "${watch.namespace.prefix}" were deleted so fast while a check read its list that it could not ` +
          `read it whole (it read ${state.heldBackByDeletes}), so an email may have been missed.`,
      );
    }
    if (state.capped) {
      lines.push(
        `Namespace "${watch.namespace.prefix}" has more emails${sinceWords(http, state.window)} than one check reads ` +
          `(it read the newest ${state.cappedAfter}), so an older email may have been missed. Pass a later { since }.`,
      );
    }
    lines.push(...answerLines(health));
    const failedLine = failedChecksLine(health);
    if (failedLine) lines.push(failedLine);
    near = seenNearMisses(watch, state);
    if (near.length === 0 && hint) near = await hint;
    if (near.length > 0) {
      lines.push(`In that time an email went to ${near.join(', ')} in the same namespace. Is the app sending there instead?`);
    }
    lines.push(
      'Tips:',
      '  - Check that your app sends to exactly this address, and that its email provider accepted the message.',
      `  - See every email that arrived in the Mail Viewer: ${WORKSPACE_URL}`,
    );
    if (!cut) lines.push(`  - A slow sender? Wait longer with ${longerTimeout(timeout.requestedMs)}.`);
    // Each listed email is read one by one, and the time ran out before some of them were: not
    // when the one left was the first to read in the last check (it came just before the end).
    const notRead = arrived.filter((item) => missFor(watch, item.id, misses, trouble) === NOT_READ).length;
    if (notRead > 1 || (notRead === 1 && (health.cutWhileReading ?? 0) > 0)) {
      lines.push(
        '  - The time ran out while the emails that arrived were being read, one by one: a later { since }, or a { subject } or ' +
          '{ from } filter (checked on the list, before an email is read), leaves fewer to read.',
      );
    }
    // Nothing new arrived (an earlier wait may have returned what did): the mail may be held back.
    if (arrived.every((item) => watch.seen.has(item.id))) {
      lines.push(
        '  - Many emails sent in a short time? QuickInbox may hold back mail from one sender, or from senders new to the ' +
          'account, for a while: trust the sender on the Namespaces page of the Workspace, or ask support@quickinbox.net for a higher limit.',
        "  - Or the account's email allowance for the month may be used up: see the Usage page of the Workspace. " +
          'Upgrade the plan, or email support@quickinbox.net for more.',
      );
    }
  }
  return new QuickInboxError(lines.join('\n') + cappedNote(timeout), {
    code: 'TIMEOUT',
    details: {
      address: watch.address,
      namespace: watch.namespace.prefix,
      ...timeoutDetails(timeout),
      since: new Date(state.window.sinceLocalMs).toISOString(),
      arrived: arrived.map(({ raw, id }) => ({
        id,
        subject: raw.subject,
        from: senderAddress(raw.from),
        receivedAt: new Date(receivedLocalMs(http, raw)).toISOString(),
        miss: missFor(watch, id, misses, trouble),
      })),
      alreadyThere: already.length > 0 ? already.map(({ id }) => id) : undefined,
      noCheckFinished: !known || undefined,
      ...healthDetails(health),
      tooManyEmails: listCut(state) || undefined,
      nearMisses: near.length ? near : undefined,
    },
  });
}

/** Watches the address for `timeout` ms and throws if a matching email arrives. */
async function expectNone(watch: Watch, options: ExpectNoEmailOptions): Promise<void> {
  checkFilters(options);
  const { context } = watch;
  const requested = checkWaitTimeout(options.timeout) ?? NO_EMAIL_DEFAULT_MS;
  if (!Number.isFinite(requested)) {
    throw new QuickInboxError('expectNoEmail() needs a time to watch: pass { timeout } in milliseconds, more than 0.', {
      code: 'INVALID_ARGUMENT',
    });
  }
  const signal = anySignal(options.signal, context.runtime.signal);
  let timeout = resolveTimeout(context, requested);
  const started = monotonicNow();
  const remaining = context.runtime.remainingMs();
  // The last check starts after the watched time, so it sees everything that arrived in it,
  // and it must end before the test's own timeout.
  const testEnd = remaining === undefined ? Number.POSITIVE_INFINITY : started + remaining - 500;
  let watchEnd = started + timeout.ms;
  if (testEnd - watchEnd < FINAL_ROOM_MS) {
    watchEnd = testEnd - FINAL_ROOM_MS;
    const limit = context.runtime.timeLimit?.();
    if (watchEnd <= started) {
      const time = timeWords(limit);
      throw new QuickInboxError(
        `Could not watch ${watch.address} for ${formatDuration(timeout.requestedMs)}: ${time.who} itself had only ` +
          `${formatDuration(Math.max(0, remaining ?? 0))} left, too little to check at all. ${capitalized(time.tip)}.`,
        { code: 'TIMEOUT', details: { address: watch.address, ...timeoutDetails({ ...timeout, ms: 0, cappedBy: remaining }) } },
      );
    }
    timeout = { ...timeout, ms: watchEnd - started, cappedBy: remaining, limit };
  }
  const finalDeadline = Math.min(watchEnd + FINAL_CHECK_MS, testEnd);
  const scope: Scope = { deadline: finalDeadline, signal };
  // A `since` is put on QuickInbox's clock. When this machine's clock moved since that was read,
  // it is read again first, inside the watched time, and only then is the window fixed: until
  // then, nothing is known to have been checked.
  let clockRead = options.since === undefined || !context.http.clockStale();
  let state = newListState(windowFor(watch, options.since, started));
  const misses = new Map<string, Miss>();
  let lastError: QuickInboxError | undefined;
  let lastFailed = false;
  let interval = context.pollInterval;

  for (;;) {
    const final = monotonicNow() >= watchEnd;
    try {
      if (!clockRead) {
        await context.http.refreshClock(scope);
        clockRead = true;
        state = newListState(windowFor(watch, options.since, started));
      }
      const hit = await findUnexpected(watch, state, options, misses, scope, watchEnd);
      if (hit) throw unexpectedEmail(watch, hit, options);
      // Older emails of the window were not read: passing would claim more than was checked. When
      // emails deleted meanwhile held the listing back, the next check reads the window again.
      if (state.capped || (state.heldBackByDeletes !== undefined && final)) throw tooManyEmails(watch, state);
      lastFailed = false;
      if (final) break;
    } catch (error) {
      if (isDeadlineError(error)) {
        const slow = wasSlowAnswer(error);
        throw new QuickInboxError(
          `Could not finish checking that no email arrives at ${watch.address}: ` +
            (slow ? 'QuickInbox answered too slowly before the time ran out.' : 'the time ran out before the last check could finish.') +
            (lastError ? ` Last error: ${lastError.message.split('\n')[0]}` : '') +
            cappedNote(timeout),
          { code: 'TIMEOUT', details: { address: watch.address, ...timeoutDetails(timeout), slowAnswer: slow || undefined }, cause: lastError },
        );
      }
      if (!isTransient(error)) throw error;
      lastError = error;
      lastFailed = true;
      if (monotonicNow() >= finalDeadline) throw error;
    }
    const now = monotonicNow();
    if (now < watchEnd) {
      await sleep(Math.min(pauseBeforeNextCheck(interval, context.http), watchEnd - now), signal);
    } else if (lastFailed) {
      // The last check failed: try once more after a pause, while there is time.
      await sleep(Math.min(pauseBeforeNextCheck(interval, context.http), Math.max(0, finalDeadline - now - MIN_CHECK_MS)), signal);
    }
    // Otherwise the watched time is over: the last check runs at once.
    interval = nextInterval(interval, context.pollInterval);
  }

  if (timeout.cappedBy !== undefined) {
    const full = formatDuration(timeout.requestedMs);
    // Rounded, a watch cut by a little would read as long as the full time: then in finer units.
    const shown = formatDuration(timeout.ms);
    const checked = shown !== full ? shown : timeout.ms < 10_000 ? `${Math.floor(timeout.ms)} ms` : `${(Math.floor(timeout.ms / 100) / 10).toFixed(1)} s`;
    const time = timeWords(timeout.limit);
    throw new QuickInboxError(
      `Could not watch ${watch.address} for the full ${full}: ${time.who} itself had only ${formatDuration(timeout.cappedBy)} left ` +
        `(the last check runs after the watched time), so only ${checked} were checked. No email arrived in that time, ` +
        `but one could still come. ${capitalized(time.tip)}.`,
      { code: 'TIMEOUT', details: { address: watch.address, ...timeoutDetails(timeout) } },
    );
  }
}

async function findUnexpected(
  watch: Watch,
  state: ListState,
  options: ExpectNoEmailOptions,
  misses: Map<string, Miss>,
  scope: Scope,
  /** The end of the watched time, on monotonicNow(). */
  watchEnd: number,
): Promise<Email | undefined> {
  await listInto(watch, state, scope);
  // On the system clock as it is now, as QuickInbox's clock is known after this listing: a change
  // of this machine's clock (a step, or the machine slept) moves both the same way.
  const watchEndLocal = watchEnd + wallMinusMonotonic();
  for (const raw of sortedMine(state)) {
    const id = rawId(raw) as string;
    if (misses.has(id)) continue;
    // Arrived after the watched time (the last check runs a little later): not this call's business.
    const earliest = watch.context.http.earliestLocalMs(Number(raw.receivedAt));
    if (earliest !== undefined && earliest > watchEndLocal) continue;
    // Emails an earlier wait returned were expected; one a wait is reading now may still be.
    if ((state.window.own && watch.preexisting.has(id)) || watch.seen.has(id) || watch.claimed.has(id)) continue;
    const early = listMiss(raw, options);
    if (early) {
      misses.set(id, early);
      continue;
    }
    const email = await loadEmail(watch, id, scope);
    if (!email) continue;
    const late = await emailMiss(email, options);
    if (late) {
      misses.set(id, late);
      continue;
    }
    if (watch.seen.has(id)) continue;
    return email;
  }
  return undefined;
}

function unexpectedEmail(watch: Watch, email: Email, options: ExpectNoEmailOptions): QuickInboxError {
  return new QuickInboxError(
    `An email${describeFilters(options)} arrived at ${watch.address}, and the test expected none: ` +
      `"${truncate(email.subject, 80)}" from ${email.from || 'an unknown sender'}, received at ${clockTime(email.receivedAt.getTime())}.`,
    {
      code: 'UNEXPECTED_EMAIL',
      details: {
        address: watch.address,
        email: { id: email.id, subject: email.subject, from: email.from, receivedAt: email.receivedAt.toISOString() },
      },
    },
  );
}

/** True when a listing could not read the window whole: too many emails, or emails deleted too fast. */
function listCut(state: ListState): boolean {
  return state.capped || state.heldBackByDeletes !== undefined;
}

/** Too many emails in the window for one listing, or emails deleted so fast that it could not read it whole. */
function tooManyEmails(watch: Watch, state: ListState): QuickInboxError {
  const since = new Date(state.window.sinceLocalMs).toISOString();
  const where = { namespace: watch.namespace.prefix, address: watch.address, since };
  if (!state.capped && state.heldBackByDeletes !== undefined) {
    return new QuickInboxError(
      `Emails in namespace "${watch.namespace.prefix}" were deleted so fast while this package read its list of emails since ${since} ` +
        `that it could not read it whole (${MAX_PAGES} pages, ${state.heldBackByDeletes} emails), so the list for ${watch.address} would be ` +
        'incomplete. Try again once fewer emails are being deleted, or pass a later { since }.',
      { code: 'TOO_MANY_EMAILS', details: { ...where, read: state.heldBackByDeletes, deletedMeanwhile: true } },
    );
  }
  return new QuickInboxError(
    `Namespace "${watch.namespace.prefix}" has more emails since ${since} than this package reads in one go ` +
      `(${MAX_PAGES} pages, ${state.cappedAfter} emails), so the list for ${watch.address} would be incomplete. Pass a later { since }.`,
    { code: 'TOO_MANY_EMAILS', details: { ...where, read: state.cappedAfter } },
  );
}

/**
 * Deletes one email. Returns true when it was deleted (also when an earlier try of this
 * call already did it), false when it was not there.
 * @internal
 */
export async function deleteOne(http: HttpClient, namespace: string, id: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const response = await http.request<{ deleted: boolean }>('DELETE', `/api/business/mail/${encodeURIComponent(id)}`, {
      query: { namespace },
      retry: true,
      signal,
      expect: { wanted: 'the "deleted" field QuickInbox sends', holds: (data) => typeof data.deleted === 'boolean', where: 'DELETE /api/business/mail/:id' },
    });
    const deleted = response.data.deleted;
    // Not there: unless an earlier try of this call may have deleted it already.
    return deleted || response.uncertain;
  } catch (error) {
    if (isQuickInboxError(error, 'NOT_FOUND') && error.details?.notJson !== true) {
      throw new QuickInboxError(
        `QuickInbox did not let this API key delete mail in namespace "${namespace}" (${inParens(serverMessage(error.details?.response) ?? 'HTTP 404')}). ` +
          'Only the person who made the namespace, or a team Owner or Admin, can delete its mail; every team member can read it. ' +
          `Use a key made by one of them, or check that the namespace still exists, at ${WORKSPACE_URL}`,
        { code: 'FORBIDDEN', status: error.status, details: { ...error.details, id }, cause: error },
      );
    }
    throw error;
  }
}

function splitCodeOptions(options: WaitForCodeOptions): { wait: WaitForEmailOptions; code: CodeOptions } {
  const { length, pattern, alphanumeric, ...wait } = options;
  return { wait, code: { length, pattern, alphanumeric } };
}

function splitLinkOptions(options: WaitForLinkOptions): { wait: WaitForEmailOptions; link: LinkOptions } {
  const { match, host, ...wait } = options;
  return { wait, link: { match, host } };
}

/**
 * A real email address for one test, such as `acme7x.signup-kqzmwpta@quickinbox.net`.
 * Make one with `quickinbox.createInbox()` (or use the `inbox` fixture), give the
 * address to your app, then wait for what it sends.
 *
 * Each wait returns the oldest matching email that no earlier wait on this inbox
 * returned, so a test can wait for a welcome email and then a code email in turn.
 * Two waits running at the same time never return the same email.
 */
export class Inbox {
  /** The full email address. */
  readonly address: string;
  /** The namespace (first part of the address) it belongs to. */
  readonly namespace: string;
  /**
   * When the inbox was made, by this machine's clock. On an address you chose (a tag, or
   * `quickinbox.inbox()`), waits skip the emails that were already there then (an email that
   * QuickInbox stamped in that same second, while the inbox was being made, counts as already
   * there); to include them, pass an earlier `since`, such as `Date.now() - 60_000`.
   */
  readonly createdAt: Date;
  readonly #watch: Watch;

  /** @internal Use `quickinbox.createInbox()` or `quickinbox.inbox(address)`. */
  constructor(
    context: ClientContext,
    namespace: NamespaceInfo,
    address: string,
    options: { createdAtMs: number; createdServerMs?: number; label?: string; preexisting?: Iterable<string>; sinceSeconds?: number },
  ) {
    if (!isObject(context) || !isObject(context.http) || !isObject(namespace) || typeof address !== 'string' || !isObject(options) || typeof options.createdAtMs !== 'number') {
      throw madeByThePackage('An Inbox', 'get one with quickinbox.createInbox() or quickinbox.inbox(address)');
    }
    this.#watch = makeWatch(context, namespace, address, options);
    this.address = this.#watch.address;
    this.namespace = namespace.prefix;
    this.createdAt = new Date(options.createdAtMs);
  }

  /** Waits for an email at this address and returns it. */
  waitForEmail(options: WaitForEmailOptions = {}): Promise<Email> {
    const title = `Wait for an email at ${this.address}`;
    const location = callerLocation();
    return this.#track(title, () => this.#waitForEmail(title, options, location));
  }

  async #waitForEmail(title: string, options: WaitForEmailOptions, location: CallerLocation | undefined): Promise<Email> {
    options = optionsOf(options, 'waitForEmail()', '{ timeout: 30_000 }');
    return await this.#watch.context.runtime.step(
      title,
      async () => {
        const { email } = await waitFor(this.#watch, options, 'email', (email) => ({ value: email }));
        return email;
      },
      location,
    );
  }

  /** Waits for an email with a one-time code at this address and returns the code. */
  waitForCode(options: WaitForCodeOptions = {}): Promise<string> {
    const title = `Wait for a one-time code at ${this.address}`;
    const location = callerLocation();
    return this.#track(title, () => this.#waitForCode(title, options, location));
  }

  async #waitForCode(title: string, options: WaitForCodeOptions, location: CallerLocation | undefined): Promise<string> {
    const { wait, code } = splitCodeOptions(optionsOf(options, 'waitForCode()', '{ timeout: 30_000 }'));
    checkCodeOptions(code);
    return await this.#watch.context.runtime.step(
      title,
      async () => {
        const { value } = await waitFor<string>(this.#watch, wait, 'email with a one-time code', (email) => {
          const found = email.findCode(code);
          return found === null ? { miss: email.codeMissReason(code) } : { value: found };
        });
        return value;
      },
      location,
    );
  }

  /** Waits for an email with a verification, sign-in or reset link at this address and returns the link. */
  waitForLink(options: WaitForLinkOptions = {}): Promise<string> {
    const title = `Wait for a link at ${this.address}`;
    const location = callerLocation();
    return this.#track(title, () => this.#waitForLink(title, options, location));
  }

  async #waitForLink(title: string, options: WaitForLinkOptions, location: CallerLocation | undefined): Promise<string> {
    const { wait, link } = splitLinkOptions(optionsOf(options, 'waitForLink()', '{ timeout: 30_000 }'));
    checkLinkOptions(link);
    const wanted = link.match !== undefined || link.host !== undefined ? 'email with a matching link' : 'email with a verification or sign-in link';
    return await this.#watch.context.runtime.step(
      title,
      async () => {
        const { value } = await waitFor<string>(this.#watch, wait, wanted, (email) => {
          const found = email.findLink(link);
          return found === null ? { miss: email.linkMissReason(link) } : { value: found };
        });
        return value;
      },
      location,
    );
  }

  /**
   * Watches this address for `timeout` milliseconds (default 5000) and fails with
   * UNEXPECTED_EMAIL if an email arrives that no earlier wait returned, for example a
   * second welcome email. Filters narrow down which emails count.
   *
   * If the test's own timeout leaves less time than asked, this fails with TIMEOUT
   * instead of passing after a shorter check. When the namespace received more email in the
   * time checked than one check reads, it fails with TOO_MANY_EMAILS instead of passing:
   * pass a later `since`.
   */
  expectNoEmail(options: ExpectNoEmailOptions = {}): Promise<void> {
    const title = `Check that no email arrives at ${this.address}`;
    const location = callerLocation();
    return this.#track(title, () => this.#expectNoEmail(title, options, location));
  }

  async #expectNoEmail(title: string, options: ExpectNoEmailOptions, location: CallerLocation | undefined): Promise<void> {
    options = optionsOf(options, 'expectNoEmail()', '{ timeout: 5000 }');
    return await this.#watch.context.runtime.step(title, async () => await expectNone(this.#watch, options), location);
  }

  /**
   * The emails that have arrived at this address since the inbox was made, oldest first.
   * Pass `since` for older ones too.
   */
  async getEmails(options: { since?: Date | number; signal?: AbortSignal } = {}): Promise<Email[]> {
    options = optionsOf(options, 'getEmails()', '{ since: Date.now() - 60_000 }');
    const watch = this.#watch;
    const started = monotonicNow();
    // A `since` is put on QuickInbox's clock: read it again first if this machine's clock moved.
    if (options.since !== undefined) await watch.context.http.refreshClock({ signal: options.signal });
    const window = windowFor(watch, options.since, started);
    const scope: Scope = { signal: options.signal };
    const state = newListState(window);
    await listInto(watch, state, scope);
    if (listCut(state)) throw tooManyEmails(watch, state);
    const emails: Email[] = [];
    for (const raw of sortedMine(state)) {
      const id = rawId(raw) as string;
      if (window.own && watch.preexisting.has(id)) continue;
      const email = await loadEmail(watch, id, scope);
      if (email) emails.push(email);
    }
    return emails;
  }

  /**
   * Deletes the emails this inbox has received (since it was made) from QuickInbox, and
   * returns how many were deleted. Pass `since` to delete older emails at this address
   * too, for example `{ since: Date.now() - 24 * 3600_000 }` for a fixed address.
   *
   * Only the person who made the namespace, or a team Owner or Admin, can delete its mail
   * with their key; for other keys this throws FORBIDDEN.
   */
  async deleteEmails(options: { since?: Date | number; signal?: AbortSignal } = {}): Promise<number> {
    options = optionsOf(options, 'deleteEmails()', '{ since: Date.now() - 60_000 }');
    const watch = this.#watch;
    const started = monotonicNow();
    if (options.since !== undefined) await watch.context.http.refreshClock({ signal: options.signal });
    const window = windowFor(watch, options.since, started);
    const signal = options.signal;
    const state = newListState(window);
    await listInto(watch, state, { signal });
    if (listCut(state)) throw tooManyEmails(watch, state);
    let deleted = 0;
    for (const raw of sortedMine(state)) {
      const id = rawId(raw) as string;
      if (window.own && watch.preexisting.has(id)) continue;
      if (await deleteOne(watch.context.http, this.namespace, id, signal)) deleted++;
      watch.cache.delete(id);
    }
    return deleted;
  }

  #track<T>(title: string, start: () => Promise<T>): Promise<T> {
    return trackWait(this.#watch.context.runtime, title, start);
  }

  toString(): string {
    return this.address;
  }

  toJSON(): Record<string, unknown> {
    return { address: this.address, namespace: this.namespace, createdAt: this.createdAt.toISOString() };
  }
}

/**
 * Makes an Inbox. For an address the caller chose (a tag, or `quickinbox.inbox()`), it
 * first notes the emails already there, so waits skip them.
 * @internal
 */
export async function openInbox(
  context: ClientContext,
  namespace: NamespaceInfo,
  address: string,
  options: { label?: string; chosenAddress: boolean },
): Promise<Inbox> {
  // This machine's clock moved since QuickInbox's was read: read it again, or the inbox's
  // window would start in QuickInbox's past or future. When QuickInbox can't be reached for
  // it, making the inbox fails, as when its namespace can't be looked up.
  await context.http.refreshClock();
  const createdAtMs = Date.now();
  if (!options.chosenAddress) return new Inbox(context, namespace, address, { createdAtMs, label: options.label });
  // The window is worked out once: the listing below may change what is known of
  // QuickInbox's clock, and the inbox must look at exactly the window that was listed.
  const watch = makeWatch(context, namespace, address, { createdAtMs });
  const state = newListState(windowFor(watch, undefined));
  await listInto(watch, state, {});
  // An email QuickInbox stamped surely after the inbox was made came while the listing ran: it
  // was not already there, so the waits take it. One stamped in the same second as the inbox
  // was made may be either, and counts as already there.
  const preexisting = [...state.mine]
    .filter(([, raw]) => !cameSurelyAfter(context.http, Number(raw.receivedAt), createdAtMs))
    .map(([id]) => id);
  return new Inbox(context, namespace, address, {
    createdAtMs,
    createdServerMs: watch.createdServerMs,
    label: options.label,
    preexisting,
    sinceSeconds: watch.sinceSeconds,
  });
}

function makeWatch(
  context: ClientContext,
  namespace: NamespaceInfo,
  address: string,
  options: { createdAtMs: number; createdServerMs?: number; label?: string; preexisting?: Iterable<string>; sinceSeconds?: number },
): Watch {
  const clean = address.trim().toLowerCase();
  const at = clean.lastIndexOf('@');
  return {
    context,
    namespace,
    address: clean,
    localPart: at === -1 ? clean : clean.slice(0, at),
    // As QuickInbox stores it: an address on its own domain is kept as the part before the @,
    // also in a namespace with a domain of its own.
    apiTo: apiToValue(clean, at === -1 ? namespace.domain : clean.slice(at + 1)),
    createdAtMs: options.createdAtMs,
    createdServerMs: options.createdServerMs ?? context.http.earliestServerMs(options.createdAtMs),
    sinceSeconds: options.sinceSeconds ?? context.http.earliestServerSecond(options.createdAtMs) - CLOCK_SLACK_SECONDS,
    label: options.label,
    preexisting: new Set(options.preexisting ?? []),
    seen: new Set(),
    claimed: new Set(),
    cache: new Map(),
  };
}
