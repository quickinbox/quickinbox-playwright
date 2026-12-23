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
import { QuickInboxError, isQuickInboxError } from './errors.js';
import {
  checkCodeOptions,
  checkLinkOptions,
  codeTips,
  extractLinks,
  findCode,
  footerOnHostNote,
  hostMatches,
  pickLink,
  unreadSchemelessLinks,
  type CodeOptions,
  type LinkInfo,
  type LinkOptions,
} from './extract.js';
import { isDeadlineError, newRequestStats, wasSlowAnswer, type HttpClient, type RequestStats } from './http.js';
import {
  addStats,
  answerLines,
  beforeCallerSince,
  cameSurelyAfter,
  failedChecksLine,
  healthDetails,
  newHealth,
  noTimeToCheck,
  roomForCheck,
  sinceWords,
  type Health,
} from './inbox.js';
import { callerLocation, type CallerLocation } from './location.js';
import {
  anySignal,
  checkMatcher,
  checkFlag,
  checkSmsId,
  clockTime,
  describeKind,
  describeMatcher,
  formatDuration,
  isObject,
  knownServerTime,
  longerTimeout,
  madeByThePackage,
  matchesText,
  monotonicNow,
  optionsOf,
  readEnv,
  rememberServerTime,
  sleep,
  toEpochMs,
  truncate,
  type TextMatcher,
} from './util.js';

export const SMS_PAGE_URL = 'https://quickinbox.net/business-sms';

/** A phone number as the QuickInbox API lists it. */
export interface RawPhoneNumber {
  id: number;
  phone_number?: string;
  package_code?: string;
  monthly_quota?: number;
  used_this_period?: number;
  status?: string;
  created_at?: number;
  message_count?: number;
  last_message_at?: number | null;
}

/** A text message as the QuickInbox API lists it. */
export interface RawSms {
  id: number | string;
  from_number?: string;
  body?: string;
  /** Unix time in seconds. */
  received_at?: number;
}

/** One of your QuickInbox phone numbers. */
export interface PhoneNumberInfo {
  id: number;
  /** The number in international format, for example +15551234567. */
  number: string;
  /** "active" numbers receive text messages; released ones don't. */
  status: string;
  monthlyQuota: number | undefined;
  usedThisPeriod: number | undefined;
  messageCount: number | undefined;
  /** When the number was added to the account. */
  createdAt: Date | undefined;
}

/** How many of a number's newest messages QuickInbox lists. Messages don't name it: it may change. @internal */
export const LISTED_MESSAGES = 200;
const CLOCK_SLACK_SECONDS = 5;
const CALLER_SINCE_SLACK_SECONDS = 1;
const MIN_CHECK_MS = 100;
/** Text messages are checked at most every 2 seconds. */
const MIN_SMS_INTERVAL_MS = 2000;
const SEEN_MISS = 'an earlier wait already returned it (pass includeSeen: true to get it again)';
const PREEXISTING_MISS = 'it was already there when this phone was set up for the test (pass { since } to include older messages)';
const CODE_HINT_SHORT = 'for codes with letters pass { alphanumeric: true }, for another length { length }, or give a { pattern }';

function toInfo(raw: RawPhoneNumber): PhoneNumberInfo {
  const created = Number(raw.created_at);
  return {
    id: Number(raw.id),
    number: String(raw.phone_number ?? ''),
    status: String(raw.status ?? 'unknown'),
    monthlyQuota: raw.monthly_quota ?? undefined,
    usedThisPeriod: raw.used_this_period ?? undefined,
    messageCount: raw.message_count ?? undefined,
    createdAt: Number.isFinite(created) && created > 0 ? new Date(created * 1000) : undefined,
  };
}

function digitsOf(number: string): string {
  return number.replace(/\D/g, '');
}

/** One text message received on a QuickInbox number. */
export class SmsMessage {
  /** QuickInbox's id for this message. */
  readonly id: string;
  /** The number it was sent to. */
  readonly to: string;
  /** The sender: a phone number or a short name. */
  readonly from: string;
  /** The text of the message. */
  readonly body: string;
  /** When QuickInbox received it, by this machine's clock: pass it as `since` to look from then on. */
  readonly receivedAt: Date;
  #links: LinkInfo[] | undefined;
  #unread: LinkInfo[] | undefined;

  /** @internal */
  constructor(raw: RawSms, to: string, http?: HttpClient) {
    if (!isObject(raw)) throw madeByThePackage('An SmsMessage', 'get text messages from a phone, with phone.waitForSms() or phone.getMessages()');
    this.id = String(raw.id);
    this.to = to;
    this.from = String(raw.from_number ?? '');
    this.body = String(raw.body ?? '');
    const receivedMs = (Number(raw.received_at) || 0) * 1000;
    this.receivedAt = new Date(http ? http.toLocalMs(receivedMs) : receivedMs);
    rememberServerTime(this.receivedAt, receivedMs);
  }

  /** The one-time code in the message, or null. Same as findCode() with no options. */
  get code(): string | null {
    return this.findCode();
  }

  /**
   * The one-time code (OTP) in the message, or null when it has none. The options are those of
   * an email's findCode(): an exact `length`, codes with letters (`alphanumeric`), or your own `pattern`.
   */
  findCode(options: CodeOptions = {}): string | null {
    return findCode([{ text: this.body, kind: 'body' }], optionsOf(options, 'findCode()', '{ length: 6 }'));
  }

  /** The one-time code in the message. Throws a clear error when it has none. */
  getCode(options: CodeOptions = {}): string {
    options = optionsOf(options, 'getCode()', '{ length: 6 }');
    const code = this.findCode(options);
    if (code !== null) return code;
    throw new QuickInboxError(
      `No one-time code found in the text message from ${this.from || 'an unknown sender'}: "${truncate(this.body, 200)}". ` +
        codeTips(options, '/code (\\w+)/'),
      { code: 'CODE_NOT_FOUND', details: { smsId: this.id } },
    );
  }

  /**
   * Every link in the message: http(s) addresses or, in a message without any, links written
   * without http(s):// ("www.example.com/m/x", "bit.ly/3xYz9Q"), as https:// addresses. In a
   * message that has http(s) addresses, `{ match }` and `{ host }` can still pick a link written
   * without http(s):// (see findLink).
   */
  get links(): string[] {
    return this.#linkInfo().map((link) => link.url);
  }

  /** The verification or sign-in link in the message, or null. Same as findLink() with no options. */
  get link(): string | null {
    return this.findLink();
  }

  /**
   * The link a test most likely wants (verify, confirm, sign in, reset, invite...); null when
   * none fits. With `match`: the first link that matches it (on `host`, if given too). With
   * `host`: the link on that host that most looks like a verification link, else the first one
   * on it that isn't a footer or social link (a social link only when nothing else is there;
   * never a footer link). Without either: the link that most looks like a verification link,
   * else the only link in the message that isn't a footer or social link. With `match` or
   * `host`, when none of those links fits, a link written without http(s):// counts too in a
   * message that has http(s) addresses ("bit.ly/3xYz9Q" next to a help link), as an https://
   * address.
   */
  findLink(options: LinkOptions = {}): string | null {
    options = optionsOf(options, 'findLink()', "{ host: 'app.example' }");
    const picked = pickLink(this.#linkInfo(), options);
    if (picked !== null || (options.match === undefined && options.host === undefined)) return picked?.url ?? null;
    return pickLink(this.#unreadLinks(), options)?.url ?? null;
  }

  /** Like findLink(), but throws a clear error, listing the links it saw, when none fits. */
  getLink(options: LinkOptions = {}): string {
    options = optionsOf(options, 'getLink()', "{ host: 'app.example' }");
    const link = this.findLink(options);
    if (link !== null) return link;
    const links = this.links;
    const host = options.host;
    const onHost = host === undefined ? 0 : links.filter((url) => hostMatches(url, host)).length;
    throw new QuickInboxError(
      `No ${options.match !== undefined || options.host !== undefined ? 'matching ' : ''}link found in the text message from ` +
        `${this.from || 'an unknown sender'}: "${truncate(this.body, 200)}". ` +
        (links.length === 0
          ? 'It has no link at all (a link starts with http://, https:// or www., or is a domain with a common ending and a path, such as bit.ly/3xYz9Q).'
          : `Its links: ${links.slice(0, 5).join(', ')}${links.length > 5 ? ', ...' : ''}. ` +
            this.#unreadNote('. ') +
            (options.match === undefined && options.host !== undefined && onHost > 0
              ? // Links on the host, and none picked: { host } alone takes none that looks like a footer link.
                `${footerOnHostNote(onHost, options.host, true)}: pass { match } to pick one.`
              : options.match !== undefined || options.host !== undefined
                ? // What was passed fits none of them: say so, rather than ask for what was just given.
                  `None of them fits the ${[options.match !== undefined ? '{ match }' : '', options.host !== undefined ? '{ host }' : ''].filter(Boolean).join(' and ')} you passed.`
                : 'Pass { match } or { host } to pick one.')),
      { code: 'LINK_NOT_FOUND', details: { smsId: this.id, links } },
    );
  }

  /** @internal Why findCode() found nothing, for a wait's timeout message. */
  codeMissReason(options: CodeOptions = {}): string {
    options ??= {};
    // { alphanumeric: false } is the default, so it asks for nothing special: the tips still apply.
    const custom = options.pattern !== undefined || options.length !== undefined || options.alphanumeric === true;
    return custom ? 'no one-time code of the kind asked for in it' : `no one-time code found in it (${CODE_HINT_SHORT})`;
  }

  /** @internal Why findLink() found nothing, for a wait's timeout message. */
  linkMissReason(options: LinkOptions = {}): string {
    options ??= {};
    const count = this.links.length;
    if (count === 0) return 'no link in it (a link starts with http://, https:// or www., or is a domain with a common ending and a path, such as bit.ly/3xYz9Q)';
    const custom = options.match !== undefined || options.host !== undefined;
    const what = custom ? 'no matching link' : 'no verification or sign-in link';
    const host = options.host;
    const unread = this.#unreadNote('', '; ');
    if (host !== undefined && options.match === undefined) {
      const on = this.links.filter((url) => hostMatches(url, host)).length;
      if (on === 0) return `${what} in it: it has no link on ${host} (${count} other${count === 1 ? '' : 's'})${unread}`;
      // Links on the host, and none picked: { host } alone takes none that looks like a footer link.
      return `${what} in it: ${footerOnHostNote(on, host)}: pass { match } to pick one${unread}`;
    }
    return `${what} in it: it has ${count} other link${count === 1 ? '' : 's'}${custom ? '' : '; pass { match } or { host } to pick one'}${unread}`;
  }

  #linkInfo(): LinkInfo[] {
    if (this.#links === undefined) this.#links = extractLinks({ text: this.body });
    return this.#links;
  }

  /** Links written without http(s):// that a message with http(s) links doesn't list (see findLink). */
  #unreadLinks(): LinkInfo[] {
    if (this.#unread === undefined) this.#unread = unreadSchemelessLinks(this.body);
    return this.#unread;
  }

  /** What an error says of those links: nothing when there are none. */
  #unreadNote(end: string, start = ''): string {
    const unread = this.#unreadLinks();
    if (unread.length === 0) return '';
    const shown = unread.slice(0, 5).map((link) => link.url.replace(/^https:\/\//, ''));
    const one = unread.length === 1;
    return (
      `${start}${start ? 'it' : 'It'} also has ${one ? 'a link' : 'links'} written without http(s):// (${shown.join(', ')}${unread.length > 5 ? ', ...' : ''}), ` +
      `which count${one ? 's' : ''} only for { match } or { host } in a message with http(s) links${end}`
    );
  }

  toJSON(): Record<string, unknown> {
    return { id: this.id, to: this.to, from: this.from, body: this.body, receivedAt: this.receivedAt.toISOString(), code: this.code };
  }
}

/** Filters and limits for waiting on a text message. Every filter that is set must match. */
export interface WaitForSmsOptions {
  /** The sender contains this text (any case) or matches this regular expression. */
  from?: TextMatcher;
  /** The message contains this text (any case) or matches this regular expression. */
  body?: TextMatcher;
  /** Your own check: return true for the message you want. */
  filter?: (sms: SmsMessage) => boolean | Promise<boolean>;
  /**
   * How long to wait, in milliseconds. Default: the client's timeout (60 s). 0 means no limit
   * of its own. Inside a Playwright test a wait never runs past the test's own timeout.
   */
  timeout?: number;
  /**
   * Only messages received at or after this time: a Date, or a time in milliseconds such as
   * Date.now(). Default: when this Phone was made; messages that were already on the number
   * then are skipped too, unless you pass `since`.
   *
   * It is exact to about 2 seconds (a little more when QuickInbox answers slowly): QuickInbox
   * stamps messages in whole seconds, and its clock is measured over the network, so a message
   * from just before `since` can still count. To get
   * the code of a second text (after a resend), wait for the first one first: a later wait skips it.
   *
   * A time you make is read on this machine's clock as it is when the call starts, so take it
   * right before the action; a text's or email's `receivedAt`, passed as it is, stays exact
   * even when this machine's clock changes. A time later than the call's start counts as its
   * start.
   */
  since?: Date | number;
  /** Also give a message that an earlier wait on this Phone already gave. Default false. */
  includeSeen?: boolean;
  /** Cancels the wait. */
  signal?: AbortSignal;
}

interface Scope {
  deadline?: number;
  signal?: AbortSignal;
  stats?: RequestStats;
}

interface SmsWindow {
  /** Start, in seconds on QuickInbox's clock. */
  sinceSeconds: number;
  /** Start, on this machine's clock, as it was given (or when the phone was set up). */
  sinceLocalMs: number;
  /** The start on QuickInbox's clock (the earliest it can be), fixed when the call began. */
  sinceServerMs?: number;
  own: boolean;
}


function isTransient(error: unknown): error is QuickInboxError {
  if (!isQuickInboxError(error)) return false;
  if (error.code === 'RATE_LIMITED') return error.details?.reason !== 'allowance';
  if (error.code === 'NETWORK_ERROR') return error.details?.redirect !== true;
  return error.code === 'SERVER_ERROR';
}

/**
 * One of your QuickInbox phone numbers, ready for a test: give `number` to your
 * app, then wait for the text message it sends.
 *
 * A number is shared by every test that uses it, in every worker, project and CI job:
 * SMS tests must not run at the same time (see the README).
 */
export class Phone {
  readonly id: number;
  /** The number in international format, for example +15551234567. */
  readonly number: string;
  /**
   * When this Phone was made, by this machine's clock. Waits only look at messages from then on,
   * and skip the ones that were already on the number then (a text that QuickInbox stamped in
   * that same second, while the phone was being set up, counts as already there).
   */
  readonly createdAt: Date;
  readonly #context: ClientContext;
  readonly #sinceSeconds: number;
  /** When this phone was set up, on QuickInbox's clock (the earliest it can be); undefined while its clock is not known. */
  readonly #createdServerMs: number | undefined;
  readonly #preexisting: Set<string>;
  readonly #seen = new Set<string>();
  readonly #claimed = new Set<string>();

  /** @internal Use `quickinbox.sms.getPhone()`. */
  constructor(context: ClientContext, info: PhoneNumberInfo, createdAtMs: number, preexisting: Iterable<string> = []) {
    if (!isObject(context) || !isObject(context.http) || !isObject(info) || typeof createdAtMs !== 'number') {
      throw madeByThePackage('A Phone', 'get one with quickinbox.sms.getPhone()');
    }
    this.#context = context;
    this.id = info.id;
    this.number = info.number;
    this.createdAt = new Date(createdAtMs);
    this.#sinceSeconds = context.http.earliestServerSecond(createdAtMs) - CLOCK_SLACK_SECONDS;
    this.#createdServerMs = context.http.earliestServerMs(createdAtMs);
    this.#preexisting = new Set(preexisting);
  }

  /**
   * Messages received on this number since this Phone was made, oldest first. Pass `since`
   * for older ones (QuickInbox lists only the newest messages of each number).
   */
  async getMessages(options: { since?: Date | number; signal?: AbortSignal } = {}): Promise<SmsMessage[]> {
    options = optionsOf(options, 'getMessages()', '{ since: Date.now() - 60_000 }');
    const started = monotonicNow();
    // A `since` is put on QuickInbox's clock: read it again first if this machine's clock moved.
    if (options.since !== undefined) await this.#context.http.refreshClock({ signal: options.signal });
    const window = this.#window(options.since, started);
    const messages = await this.#list(window, { signal: options.signal });
    return window.own ? messages.filter((sms) => !this.#preexisting.has(sms.id)) : messages;
  }

  /**
   * @internal Makes a Phone and notes the messages already on the number, so its waits skip
   * them. The listing uses the phone's own window, worked out once: the answer may change
   * what is known of QuickInbox's clock.
   */
  static async open(context: ClientContext, info: PhoneNumberInfo, createdAtMs: number): Promise<Phone> {
    const phone = new Phone(context, info, createdAtMs);
    const messages = await phone.#list(phone.#window(undefined), {});
    // A text QuickInbox stamped surely after the phone was made came while the listing ran: it
    // was not already there, so the waits take it. One stamped in the same second as the phone
    // was made may be either, and counts as already there.
    for (const sms of messages) {
      const at = knownServerTime(sms.receivedAt);
      if (at === undefined || !cameSurelyAfter(context.http, Math.floor(at / 1000), createdAtMs)) phone.#preexisting.add(sms.id);
    }
    return phone;
  }

  /** `started`: when the call began, on the monotonic clock (default: now). */
  #window(since: Date | number | undefined, started = monotonicNow()): SmsWindow {
    if (since === undefined) {
      return { sinceSeconds: this.#sinceSeconds, sinceLocalMs: this.createdAt.getTime(), sinceServerMs: this.#createdServerMs, own: true };
    }
    if (!(since instanceof Date) && typeof since !== 'number') {
      throw new QuickInboxError('"since" must be a Date or a time in milliseconds (like Date.now()).', { code: 'INVALID_ARGUMENT' });
    }
    const givenMs = toEpochMs(since, 'since');
    const { http } = this.#context;
    // A text's or email's receivedAt, unchanged: QuickInbox's own time for it is known exactly.
    const known = knownServerTime(since);
    if (known !== undefined) return { sinceSeconds: Math.floor(known / 1000) - CALLER_SINCE_SLACK_SECONDS, sinceLocalMs: givenMs, sinceServerMs: known, own: false };
    // Later than the call's start counts as its start, read on this machine's clock as it is now:
    // after that clock stepped back, a `since` taken before the step would otherwise hide what is
    // still to come.
    const localMs = Math.min(givenMs, Date.now() - (monotonicNow() - started));
    return {
      sinceSeconds: http.earliestServerSecond(localMs) - CALLER_SINCE_SLACK_SECONDS,
      sinceLocalMs: localMs,
      sinceServerMs: http.earliestServerMs(localMs),
      own: false,
    };
  }

  async #list(window: SmsWindow, scope: Scope): Promise<SmsMessage[]> {
    const where = `GET /api/business/sms/numbers/${this.id}/messages`;
    const { http } = this.#context;
    const response = await http.request<{ messages: unknown[] }>('GET', `/api/business/sms/numbers/${this.id}/messages`, {
      query: { since: window.sinceSeconds },
      retry: true,
      deadline: scope.deadline,
      signal: scope.signal,
      stats: scope.stats,
      expect: { wanted: 'a list of text messages', holds: (data) => Array.isArray(data.messages), where },
    });
    const list = response.data.messages;
    // A `since` the caller gives is asked from a second earlier (the clocks differ): drop
    // what surely came before it. A message in the same second as `since` stays.
    return (list as unknown[])
      .filter((raw): raw is RawSms => isObject(raw) && (typeof raw.id === 'number' || typeof raw.id === 'string'))
      .filter((raw) => Number(raw.received_at ?? 0) >= window.sinceSeconds && !beforeCallerSince(http, window, Number(raw.received_at ?? 0)))
      .sort((a, b) => Number(a.received_at ?? 0) - Number(b.received_at ?? 0) || Number(a.id) - Number(b.id))
      .map((raw) => new SmsMessage(raw, this.number, this.#context.http));
  }

  /** Waits for a text message on this number and returns it. */
  waitForSms(options: WaitForSmsOptions = {}): Promise<SmsMessage> {
    const title = `Wait for a text message to ${this.number}`;
    const location = callerLocation();
    return this.#track(title, () => this.#waitForSms(title, options, location));
  }

  async #waitForSms(title: string, options: WaitForSmsOptions, location: CallerLocation | undefined): Promise<SmsMessage> {
    options = optionsOf(options, 'waitForSms()', '{ timeout: 30_000 }');
    return await this.#context.runtime.step(
      title,
      async () => {
        const { sms } = await this.#wait(options, 'text message', (sms) => ({ value: sms }));
        return sms;
      },
      location,
    );
  }

  /** Waits for a text message with a one-time code and returns the code. */
  waitForCode(options: WaitForSmsOptions & CodeOptions = {}): Promise<string> {
    const title = `Wait for a one-time code sent to ${this.number}`;
    const location = callerLocation();
    return this.#track(title, () => this.#waitForCode(title, options, location));
  }

  async #waitForCode(title: string, options: WaitForSmsOptions & CodeOptions, location: CallerLocation | undefined): Promise<string> {
    const { length, pattern, alphanumeric, ...wait } = optionsOf(options, 'waitForCode()', '{ timeout: 30_000 }');
    const code = { length, pattern, alphanumeric };
    checkCodeOptions(code);
    return await this.#context.runtime.step(
      title,
      async () => {
        const { value } = await this.#wait<string>(wait, 'text message with a one-time code', (sms) => {
          const found = sms.findCode(code);
          return found === null ? { miss: sms.codeMissReason(code) } : { value: found };
        });
        return value;
      },
      location,
    );
  }

  /** Waits for a text message with a link and returns the link. */
  waitForLink(options: WaitForSmsOptions & LinkOptions = {}): Promise<string> {
    const title = `Wait for a link sent to ${this.number}`;
    const location = callerLocation();
    return this.#track(title, () => this.#waitForLink(title, options, location));
  }

  async #waitForLink(title: string, options: WaitForSmsOptions & LinkOptions, location: CallerLocation | undefined): Promise<string> {
    const { match, host, ...wait } = optionsOf(options, 'waitForLink()', '{ timeout: 30_000 }');
    const link = { match, host };
    checkLinkOptions(link);
    // As for emails: with { match } or { host }, texts with other links may have come.
    const wanted = match !== undefined || host !== undefined ? 'text message with a matching link' : 'text message with a verification or sign-in link';
    return await this.#context.runtime.step(
      title,
      async () => {
        const { value } = await this.#wait<string>(wait, wanted, (sms) => {
          const found = sms.findLink(link);
          return found === null ? { miss: sms.linkMissReason(link) } : { value: found };
        });
        return value;
      },
      location,
    );
  }

  /** Deletes one message from QuickInbox. Returns false when it was already gone. */
  async deleteMessage(id: string | number, options: { signal?: AbortSignal } = {}): Promise<boolean> {
    options = optionsOf(options, 'deleteMessage()', '{ signal }');
    const smsId = checkSmsId(id);
    const { http } = this.#context;
    const response = await http.request<{ error?: unknown; deleted?: unknown }>(
      'DELETE',
      `/api/business/sms/numbers/${this.id}/messages/${smsId}`,
      {
        retry: true,
        acceptStatuses: [404],
        signal: options.signal,
        expect: {
          wanted: 'the "deleted": true QuickInbox sends',
          holds: (data) => data.deleted === true,
          where: 'DELETE /api/business/sms/numbers/:id/messages/:id',
        },
      },
    );
    if (response.status !== 404) return true;
    const said = typeof response.data?.error === 'string' ? response.data.error : '';
    // "Message not found." means it was already gone; anything else (the number) is a real problem.
    if (/message not found/i.test(said)) return response.uncertain;
    throw new QuickInboxError(`QuickInbox could not delete text message ${smsId} on ${this.number}: ${said || 'HTTP 404'}`, {
      code: 'NOT_FOUND',
      status: 404,
      details: { numberId: this.id, smsId, response: response.data },
    });
  }

  async #wait<T>(
    options: WaitForSmsOptions,
    wanted: string,
    pick: (sms: SmsMessage) => { value: T } | { miss: string },
  ): Promise<{ sms: SmsMessage; value: T }> {
    checkMatcher(options.from, 'from');
    checkMatcher(options.body, 'body');
    checkFlag(options.includeSeen, 'includeSeen');
    if (options.filter !== undefined && typeof options.filter !== 'function') {
      throw new QuickInboxError('"filter" must be a function that gets the text message and returns true or false.', {
        code: 'INVALID_ARGUMENT',
      });
    }
    const context = this.#context;
    const signal = anySignal(options.signal, context.runtime.signal);
    const timeout = resolveTimeout(context, options.timeout);
    if (timeout.cappedBy !== undefined && timeout.ms < MIN_CHECK_MS) throw noTimeToCheck(`wait for the ${wanted} on ${this.number}`, timeout, { number: this.number });
    const started = monotonicNow();
    const deadline = started + timeout.ms;
    const scope: Scope = { deadline: Number.isFinite(deadline) ? deadline : undefined, signal };
    // A `since` is put on QuickInbox's clock. When this machine's clock moved since that was read,
    // it is read again first, inside the wait's own time, and only then is the window fixed.
    let clockRead = options.since === undefined || !context.http.clockStale();
    let window = this.#window(options.since, started);
    const misses = new Map<string, string>();
    const health = newHealth();
    const base = Math.max(context.pollInterval, MIN_SMS_INTERVAL_MS);
    let interval = base;
    let latest: SmsMessage[] = [];

    for (;;) {
      const stats = newRequestStats();
      try {
        if (!clockRead) {
          await context.http.refreshClock({ ...scope, stats });
          clockRead = true;
          window = this.#window(options.since, started);
        }
        latest = await this.#list(window, { ...scope, stats });
        health.ok++;
        const found = await this.#pickFrom(latest, window, options, misses, pick);
        if (found) return found;
      } catch (error) {
        if (isDeadlineError(error)) {
          health.cut = true;
          health.cutOff = wasSlowAnswer(error);
          break;
        }
        if (!isTransient(error)) throw error;
        health.failed++;
        health.last = error;
      } finally {
        addStats(health, stats);
      }
      const room = roomForCheck(stats);
      const left = deadline - monotonicNow();
      if (left <= room) break;
      const pause = pauseBeforeNextCheck(interval, context.http);
      await sleep(Math.min(pause, left - room), signal);
      interval = nextInterval(interval, base);
    }
    if (health.ok === 0 && health.last) throw health.last;
    throw this.#timeoutError(wanted, options, timeout, started, window, latest, misses, health);
  }

  async #pickFrom<T>(
    messages: SmsMessage[],
    window: SmsWindow,
    options: WaitForSmsOptions,
    misses: Map<string, string>,
    pick: (sms: SmsMessage) => { value: T } | { miss: string },
  ): Promise<{ sms: SmsMessage; value: T } | undefined> {
    for (const sms of messages) {
      if (misses.has(sms.id)) continue;
      if (window.own && this.#preexisting.has(sms.id)) {
        misses.set(sms.id, PREEXISTING_MISS);
        continue;
      }
      const claim = !options.includeSeen;
      if (claim) {
        if (this.#seen.has(sms.id)) {
          misses.set(sms.id, SEEN_MISS);
          continue;
        }
        if (this.#claimed.has(sms.id)) continue;
        this.#claimed.add(sms.id);
      }
      try {
        let miss: string | undefined;
        if (options.from !== undefined && !matchesText(sms.from, options.from)) miss = `sender doesn't match ${describeMatcher(options.from)}`;
        else if (options.body !== undefined && !matchesText(sms.body, options.body)) miss = `text doesn't match ${describeMatcher(options.body)}`;
        else if (options.filter && !(await options.filter(sms))) miss = 'your filter returned false';
        if (miss === undefined) {
          const picked = pick(sms);
          if ('value' in picked) {
            if (claim && this.#seen.has(sms.id)) {
              misses.set(sms.id, SEEN_MISS);
              continue;
            }
            this.#seen.add(sms.id);
            return { sms, value: picked.value };
          }
          miss = picked.miss;
        }
        misses.set(sms.id, miss);
      } finally {
        if (claim) this.#claimed.delete(sms.id);
      }
    }
    return undefined;
  }

  #timeoutError(
    wanted: string,
    options: WaitForSmsOptions,
    timeout: ResolvedTimeout,
    started: number,
    window: SmsWindow,
    latest: SmsMessage[],
    misses: Map<string, string>,
    health: Health,
  ): QuickInboxError {
    const filters = [
      options.from !== undefined ? `from ${describeMatcher(options.from)}` : '',
      options.body !== undefined ? `text ${describeMatcher(options.body)}` : '',
      options.filter ? 'your filter' : '',
    ].filter(Boolean);
    const filterText = filters.length ? ` (${filters.join(', ')})` : '';
    const elapsed = formatDuration(monotonicNow() - started);
    const missOf = (sms: SmsMessage): string =>
      misses.get(sms.id) ?? (this.#seen.has(sms.id) ? 'another wait returned it' : 'not checked yet: the time ran out first');
    const wasThere = (sms: SmsMessage): boolean => window.own && this.#preexisting.has(sms.id);
    const arrived = latest.filter((sms) => !wasThere(sms));
    const already = latest.filter(wasThere);
    const lines: string[] = [];
    if (health.ok === 0) {
      // No listing ever finished: nothing is known about what arrived.
      lines.push(
        `No check of ${this.number} finished within ${elapsed}, so it is not known whether the ${wanted}${filterText} arrived.`,
        ...answerLines(health),
        'Tips:',
        // When the test's own timeout cut the wait, a longer { timeout } can't help: the note at the end says what does.
        timeout.cappedBy !== undefined ? '  - Try again shortly.' : `  - Wait longer with ${longerTimeout(timeout.requestedMs)}, and try again shortly.`,
        `  - See the messages on the SMS page: ${SMS_PAGE_URL}`,
      );
    } else {
      lines.push(`No ${wanted}${filterText} arrived at ${this.number} within ${elapsed}.`);
      const sinceText = sinceWords(this.#context.http, window, ', when this phone was set up for the test');
      if (arrived.length === 0) {
        lines.push(`No ${already.length > 0 ? 'new ' : ''}text message has arrived on this number${sinceText}.`);
      } else {
        // With a since at or before 1970 the window is every text QuickInbox lists: no start time.
        lines.push(`${arrived.length} message${arrived.length === 1 ? '' : 's'} arrived${sinceText || ' on this number'}, but none fit:`);
        for (const sms of arrived.slice(-10)) {
          lines.push(`  - ${clockTime(sms.receivedAt.getTime())} from ${sms.from}: "${truncate(sms.body, 60)}": ${missOf(sms)}`);
        }
        if (arrived.length > 10) lines.push(`  (and ${arrived.length - 10} older ones)`);
      }
      if (already.length > 0) {
        lines.push(
          `${already.length} message${already.length === 1 ? ' was' : 's were'} already on the number when this phone was set up; ` +
            'waits skip those (pass { since } to include them):',
        );
        for (const sms of already.slice(-3)) lines.push(`  - ${clockTime(sms.receivedAt.getTime())} from ${sms.from}: "${truncate(sms.body, 60)}"`);
        if (already.length > 3) lines.push(`  (and ${already.length - 3} older ones)`);
      }
      if (latest.length >= LISTED_MESSAGES) lines.push('QuickInbox lists only the newest messages of a number, so an older one may not show here.');
      const failedLine = failedChecksLine(health);
      if (failedLine) lines.push(failedLine);
      lines.push(
        ...answerLines(health),
        'Tips:',
        `  - Check that your app sends to exactly ${this.number}, in international format.`,
        `  - See the messages on the SMS page: ${SMS_PAGE_URL}`,
      );
      if (timeout.cappedBy === undefined) lines.push(`  - Text messages can take a minute: wait longer with ${longerTimeout(timeout.requestedMs)}.`);
      // Nothing new arrived (an earlier wait may have returned what did): the text may not have been kept.
      if (arrived.every((sms) => this.#seen.has(sms.id))) {
        lines.push(
          '  - Many texts from one sender in a short time, or a sender new to the account? QuickInbox keeps only so many of ' +
            "those, and texts over its limits are not kept, so they won't arrive later: trust a new sender on the SMS page, " +
            'and ask support@quickinbox.net if you need more texts an hour from one sender.',
          "  - Or the account's texts for the month may be used up: QuickInbox keeps no texts past that either. See what is left " +
            'on the SMS page, and add an SMS package or upgrade the plan, or email support@quickinbox.net for more.',
        );
      }
    }
    return new QuickInboxError(lines.join('\n') + cappedNote(timeout), {
      code: 'TIMEOUT',
      details: {
        number: this.number,
        numberId: this.id,
        ...timeoutDetails(timeout),
        since: new Date(window.sinceLocalMs).toISOString(),
        received: arrived.map((sms) => ({ ...sms.toJSON(), miss: missOf(sms) })),
        alreadyThere: already.length > 0 ? already.map((sms) => sms.id) : undefined,
        noCheckFinished: health.ok === 0 || undefined,
        ...healthDetails(health),
      },
    });
  }

  #track<T>(title: string, start: () => Promise<T>): Promise<T> {
    return trackWait(this.#context.runtime, title, start);
  }

  toString(): string {
    return this.number;
  }

  toJSON(): Record<string, unknown> {
    return { id: this.id, number: this.number, createdAt: this.createdAt.toISOString() };
  }
}

/**
 * The number or id given to getPhone(): undefined when none was given (also for null or a blank
 * string), so the default number is used.
 */
function phoneWanted(value: unknown): string | number | undefined {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  const hint = isObject(value) && ('number' in value || 'id' in value) ? " Pass info.number or info.id, not the number's info itself." : '';
  throw new QuickInboxError(`getPhone() takes a phone number such as "+15551234567" or its id, got ${describeKind(value)}.${hint}`, {
    code: 'INVALID_ARGUMENT',
  });
}

/** Text messages: your QuickInbox phone numbers and what they receive. */
export class SmsClient {
  readonly #context: () => Promise<ClientContext>;
  readonly #defaultNumber: () => string | undefined;

  /** @internal */
  constructor(context: () => Promise<ClientContext>, defaultNumber: () => string | undefined = () => undefined) {
    if (typeof context !== 'function' || typeof defaultNumber !== 'function') throw madeByThePackage('An SmsClient', 'use quickinbox.sms of a new QuickInbox()');
    this.#context = context;
    this.#defaultNumber = defaultNumber;
  }

  /** Every phone number on your account, active or not, oldest first. */
  async listNumbers(): Promise<PhoneNumberInfo[]> {
    const context = await this.#context();
    try {
      const response = await context.http.request<{ numbers: unknown[] }>('GET', '/api/business/sms/numbers', {
        retry: true,
        expect: { wanted: 'a list of phone numbers', holds: (data) => Array.isArray(data.numbers) },
      });
      return response.data.numbers
        .filter((raw): raw is RawPhoneNumber => isObject(raw) && raw.id !== undefined)
        .map(toInfo)
        .sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0) || a.id - b.id);
    } catch (error) {
      if (isQuickInboxError(error, 'FORBIDDEN') && error.details?.notJson !== true) {
        throw new QuickInboxError(
          `${error.message}\nSMS needs a team-wide API key made in a team you own (phone numbers belong to a person, not to a team); ` +
            'a key limited to some namespaces can only read their mail. Make such a key in the Workspace: API Keys, Create API key, with Namespace access on "Any namespace".',
          { code: 'FORBIDDEN', status: error.status, details: error.details, cause: error },
        );
      }
      throw error;
    }
  }

  /**
   * A phone number ready for a test. Pass a number ("+15551234567") or its id; by default (also
   * for null or a blank string) it uses the client's `phoneNumber` option, then
   * QUICKINBOX_PHONE_NUMBER, then your oldest active number. An old id of a number that was
   * released and claimed again still picks that number. When the number isn't on the account or
   * can't receive texts, the NO_PHONE_NUMBER error says which setting it came from.
   */
  async getPhone(numberOrId?: string | number | null): Promise<Phone> {
    const given = phoneWanted(numberOrId);
    const context = await this.#context();
    const numbers = await this.listNumbers();
    const option = given === undefined ? this.#defaultNumber() : undefined;
    const wanted = given ?? option ?? readEnv('QUICKINBOX_PHONE_NUMBER');
    // Where a number that wasn't passed here came from, for the errors: a test that only uses the
    // phone fixture needs to know which setting to check.
    const source = given !== undefined ? undefined : option !== undefined ? 'the phoneNumber option' : 'QUICKINBOX_PHONE_NUMBER';
    const check =
      source === undefined ? '' : source === 'QUICKINBOX_PHONE_NUMBER'
        ? ' Check QUICKINBOX_PHONE_NUMBER, or unset it to use your oldest active number.'
        : ' Check the phoneNumber option, or leave it out to use your oldest active number.';
    const active = numbers.filter((n) => n.status === 'active');
    let chosen: PhoneNumberInfo | undefined;
    if (wanted !== undefined) {
      const wantedText = String(wanted).trim();
      const matches = numbers.filter(
        (n) => String(n.id) === wantedText || (digitsOf(wantedText) !== '' && digitsOf(n.number) === digitsOf(wantedText)),
      );
      // The same number can be listed twice: an old released row and the active one, under a new
      // id. An old id matches only the released row: the number itself is still the active one's.
      chosen =
        matches.find((n) => n.status === 'active') ??
        active.find((n) => matches.some((m) => digitsOf(m.number) !== '' && digitsOf(m.number) === digitsOf(n.number))) ??
        matches[0];
      if (!chosen) {
        throw new QuickInboxError(
          `The phone number or id "${wantedText}"${source ? ` (from ${source})` : ''} is not on this QuickInbox account. ` +
            (numbers.length ? `Its numbers are: ${numbers.map((n) => `${n.number} (${n.status})`).join(', ')}.` : 'It has no numbers yet.') +
            `${check} See them at ${SMS_PAGE_URL}`,
          { code: 'NO_PHONE_NUMBER', details: { wanted: wantedText } },
        );
      }
      if (chosen.status !== 'active') {
        const byId = String(chosen.id) === wantedText && digitsOf(chosen.number) !== digitsOf(wantedText);
        const about = [byId ? `id ${chosen.id}` : '', source ? `from ${source}` : ''].filter(Boolean).join(', ');
        throw new QuickInboxError(
          `The phone number ${chosen.number}${about ? ` (${about})` : ''} is ${chosen.status}, so it can't receive text messages.${check} See ${SMS_PAGE_URL}`,
          { code: 'NO_PHONE_NUMBER', details: { number: chosen.number, status: chosen.status } },
        );
      }
    } else {
      chosen = active[0];
      if (!chosen) {
        throw new QuickInboxError(
          'This QuickInbox account has no active phone number, so it cannot receive text messages. ' +
            `Every paid plan includes a real number for SMS testing: claim yours at ${SMS_PAGE_URL} ` +
            '(email testing works on the Free plan without one).',
          { code: 'NO_PHONE_NUMBER', details: { numbers: numbers.map((n) => ({ number: n.number, status: n.status })) } },
        );
      }
    }
    return Phone.open(context, chosen, Date.now());
  }
}
