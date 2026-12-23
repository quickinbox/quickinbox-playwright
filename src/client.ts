import { plainRuntime, trackWait, type ClientContext, type Runtime } from './context.js';
import { Email, SHARED_DOMAIN, type RawEmail } from './email.js';
import { QuickInboxError, isQuickInboxError } from './errors.js';
import { DEFAULT_BASE_URL, HttpClient, NAMESPACE_LIST, SIGNUP_URL, WORKSPACE_URL, resetClockReadings, type AnswerCheck } from './http.js';
import { ONE_EMAIL, deleteOne, openInbox, type Inbox, type NamespaceInfo } from './inbox.js';
import { SmsClient } from './sms.js';
import {
  MAX_TIMER_MS,
  anySignal,
  checkEmailId,
  checkMs,
  checkWaitTimeout,
  capitalized,
  describeKind,
  fingerprint,
  formatDuration,
  isObject,
  monotonicNow,
  optionsOf,
  randomLetters,
  readEnv,
  sleep,
  slugify,
  timeInTest,
  timeWords,
} from './util.js';

export { DEFAULT_BASE_URL };

/** Settings for a QuickInbox client. Every one is optional. */
export interface QuickInboxOptions {
  /** Your API key. Default: the QUICKINBOX_API_KEY environment variable. */
  apiKey?: string;
  /**
   * The namespace to make addresses in (the first part of the address).
   * Default: the QUICKINBOX_NAMESPACE environment variable, else your first active namespace
   * on quickinbox.net (else your first active one on your own domain).
   */
  namespace?: string;
  /**
   * The phone number ("+15551234567"), or its id (as `sms.listNumbers()` gives it), that the
   * `phone` fixture and `sms.getPhone()` use.
   * Default: the QUICKINBOX_PHONE_NUMBER environment variable, else your oldest active number.
   */
  phoneNumber?: string | number;
  /** Default: the QUICKINBOX_BASE_URL environment variable, else https://quickinbox.net */
  baseUrl?: string;
  /**
   * How long a wait for an email or SMS may take, in milliseconds. Default 60000. 0 means no
   * limit of its own. Inside a Playwright test a wait never runs past the test's own timeout.
   */
  timeout?: number;
  /** First pause between two checks for new mail, in milliseconds. Default 1000 (at least 200). */
  pollInterval?: number;
  /** Time limit for one API request, in milliseconds. Default 30000 (at least 100). */
  requestTimeout?: number;
  /** A fetch function to use instead of the global one (for proxies or tests). */
  fetch?: typeof fetch;
}

/** Choices for a new inbox. */
export interface CreateInboxOptions {
  /**
   * Words to show in the address, such as the test name: "Sign up works" gives
   * `acme7x.sign-up-works-kqzmwpta@quickinbox.net`. A random part is always added.
   */
  label?: string;
  /**
   * The exact part after `<namespace>.`, with no random part: the same tag gives the same
   * address every run. Letters, digits, dots, dashes and underscores, starting and ending with
   * a letter or digit, with no two dots in a row; it is used in lower case, and with the
   * namespace it must fit the 64 characters email allows before the @. Every test, worker,
   * project and CI job that uses the tag shares the address, so only one may use it at a time;
   * waits skip the emails that were already there when the inbox was made. Retries and the
   * next run use the address too, so an email that an earlier attempt's app sent late can reach
   * a later attempt's wait: for tests with retries, use a `label`, or filter on something only
   * that attempt's email has.
   */
  tag?: string;
}

/** Choices for sending an email. */
export interface SendEmailOptions {
  to: string;
  subject: string;
  text?: string;
  html?: string;
  /**
   * An address in one of your namespaces. Default (also for null or a blank string):
   * `<namespace>.sender@<its domain>`.
   */
  from?: string | null;
  /** Cancels the call (an email that already left is not called back). */
  signal?: AbortSignal;
}

export interface SendEmailResult {
  from: string;
  to: string;
  subject: string;
  /** True when QuickInbox accepted the email for sending a moment later (HTTP 202). */
  queued: boolean;
}

/** A TOTP code, as an authenticator app would show it. */
export interface TotpCode {
  code: string;
  /** When the code stops working, by this machine's clock. */
  expiresAt: Date;
}

/**
 * The Base32 secret (as a string or `{ secret }`), for 6-digit, 30-second codes (SHA1), or `{ id }`
 * of an authenticator saved in QuickInbox, for any other settings.
 */
export type TotpSource = string | { secret: string } | { id: number | string };

/**
 * One namespace lookup per fetch function, base URL, API key and namespace choice, shared by
 * the clients in the process that use the same fetch (so a stub fetch never feeds a real client).
 */
let namespaceCache = new WeakMap<object, Map<string, Promise<NamespaceInfo>>>();

/**
 * Forgets every remembered namespace lookup and clock reading. For tests of this package.
 * @internal
 */
export function resetQuickInboxCaches(): void {
  namespaceCache = new WeakMap();
  resetClockReadings();
}

const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/** Checks the base URL and returns its origin: https only (http only for this machine), no path. */
function parseBaseUrl(value: string, source: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new QuickInboxError(`The QuickInbox base URL from ${source} is not a valid URL. Use https://quickinbox.net (or leave it unset).`, {
      code: 'INVALID_ARGUMENT',
    });
  }
  const problems: string[] = [];
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOST.test(url.hostname))) {
    problems.push(
      url.protocol === 'http:' ? 'it must start with https:// (over http the API key would travel unencrypted)' : 'it must start with https://',
    );
  }
  if (url.username || url.password) problems.push('it must not hold a user name or password');
  if (url.search || url.hash) problems.push('it must not have a ? or # part');
  if (url.pathname !== '/' && url.pathname !== '') problems.push('it must not have a path: only the address, like https://quickinbox.net');
  if (problems.length > 0) {
    const shown = url.username || url.password ? `${url.protocol}//${url.host}` : url.origin === 'null' ? value : `${url.origin}${url.pathname}`;
    throw new QuickInboxError(`The QuickInbox base URL from ${source} (${shown}) can't be used: ${problems.join('; ')}.`, {
      code: 'INVALID_ARGUMENT',
    });
  }
  return url.origin;
}

function toNamespace(raw: unknown): NamespaceInfo | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.prefix !== 'string' || r.prefix === '') return undefined;
  return {
    id: Number(r.id),
    prefix: r.prefix.toLowerCase(),
    domain: typeof r.domain === 'string' && r.domain !== '' ? r.domain.toLowerCase() : SHARED_DOMAIN,
    status: typeof r.status === 'string' ? r.status : 'active',
  };
}

/** The longest the lookup for a refused Free plan send's hint may take: the refusal is not held up longer. */
const SEND_HINT_LOOKUP_MS = 5_000;

/**
 * A Free plan send refused because it went to a namespace of yours that has a domain of its own,
 * at that domain or at quickinbox.net: QuickInbox's words don't say that this is why, so this adds
 * it, and where such a send can go. Any other error is given back as it is.
 */
async function freeSendHint(error: unknown, to: string, namespaces: () => Promise<NamespaceInfo[]>): Promise<unknown> {
  if (!isQuickInboxError(error, 'FORBIDDEN') || error.details?.notJson === true) return error;
  const answer = error.details?.response as { upgradeRequired?: unknown } | undefined;
  if (answer?.upgradeRequired !== true) return error;
  const address = to.trim().toLowerCase();
  const at = address.lastIndexOf('@');
  const local = address.slice(0, Math.max(0, at));
  const domain = address.slice(at + 1);
  // QuickInbox files mail by the part before the first dot, and on a domain of your own, an
  // address that is just the prefix too.
  const dot = local.indexOf('.');
  const prefix = dot > 0 ? local.slice(0, dot) : domain === SHARED_DOMAIN ? '' : local;
  if (at < 1 || prefix === '') return error;
  let all: NamespaceInfo[];
  try {
    all = await namespaces();
  } catch {
    return error;
  }
  const own = all.find((ns) => ns.prefix === prefix);
  if (own === undefined || own.domain === SHARED_DOMAIN || (domain !== SHARED_DOMAIN && domain !== own.domain)) return error;
  const plain = all.find((ns) => ns.domain === SHARED_DOMAIN && ns.status === 'active');
  const instead = plain
    ? `Send to an address such as ${plain.prefix}.qa@${SHARED_DOMAIN} instead.`
    : `All your namespaces have one: add a namespace that has none in the Workspace (${WORKSPACE_URL}), and send to its addresses.`;
  return new QuickInboxError(
    `${error.message}\n"${prefix}" is your namespace, but it has a domain of its own (${own.domain}): on the Free plan, emails go only to ` +
      `the ${SHARED_DOMAIN} addresses of your namespaces that have none. ${instead}`,
    { code: 'FORBIDDEN', status: error.status, details: error.details, cause: error },
  );
}

/** A tag: letters, digits, dots, dashes and underscores, a letter or digit at each end, and no two dots in a row (mail servers refuse those). */
const TAG = /^(?!.*\.\.)[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;

/**
 * The QuickInbox client: real inboxes for tests, emails, text messages and
 * authenticator codes. Works with or without Playwright.
 *
 * @example
 * const quickinbox = new QuickInbox(); // reads QUICKINBOX_API_KEY
 * const inbox = await quickinbox.createInbox();
 * // ...make your app send an email to inbox.address...
 * const code = await inbox.waitForCode();
 */
export class QuickInbox {
  /** Text messages: phone numbers and what they receive. */
  readonly sms: SmsClient;
  readonly #options: QuickInboxOptions;
  readonly #runtime: Runtime;
  readonly #callBudgetMs: number | undefined;
  readonly #random: (() => number) | undefined;
  readonly #timeout: number;
  #context: ClientContext | undefined;
  /** The fetch function this client's requests use, chosen once with its context. */
  #fetchIdentity: object | undefined;
  /** A fingerprint of the API key this client's requests use, read once with its context. */
  #keyFingerprint = '';

  /**
   * @param options Settings; every one is optional.
   * @param internal Used by the Playwright fixtures (and by this package's own tests).
   */
  constructor(options: QuickInboxOptions = {}, internal: { runtime?: Runtime; callBudgetMs?: number; random?: () => number } = {}) {
    // Left out, or null from plain JavaScript: none.
    internal ??= {};
    if (typeof options === 'string') {
      throw new QuickInboxError('new QuickInbox() takes its options as an object: pass the API key as { apiKey }, or set QUICKINBOX_API_KEY.', {
        code: 'INVALID_ARGUMENT',
      });
    }
    options = optionsOf(options, 'new QuickInbox()', "{ namespace: 'my-app' }");
    this.#timeout = checkWaitTimeout(options.timeout, 'timeout') ?? 60_000;
    // A timer can't hold more than about 24.8 days: a longer pause or request time would end at once.
    checkMs(options.pollInterval, 'pollInterval', 0, MAX_TIMER_MS);
    checkMs(options.requestTimeout, 'requestTimeout', 100, MAX_TIMER_MS);
    for (const name of ['apiKey', 'namespace', 'baseUrl'] as const) {
      const value = options[name];
      if (value !== undefined && typeof value !== 'string') {
        throw new QuickInboxError(`"${name}" must be a string.`, { code: 'INVALID_ARGUMENT' });
      }
    }
    const phoneNumber: unknown = options.phoneNumber;
    if (phoneNumber !== undefined && typeof phoneNumber !== 'string' && !(typeof phoneNumber === 'number' && Number.isSafeInteger(phoneNumber) && phoneNumber >= 0)) {
      const hint = isObject(phoneNumber) && ('number' in phoneNumber || 'id' in phoneNumber) ? " Pass info.number or info.id, not the number's info itself." : '';
      throw new QuickInboxError(`"phoneNumber" must be a phone number such as "+15551234567", or its id, got ${describeKind(phoneNumber)}.${hint}`, {
        code: 'INVALID_ARGUMENT',
      });
    }
    if (options.fetch !== undefined && typeof options.fetch !== 'function') {
      throw new QuickInboxError('"fetch" must be a function, like the global fetch.', { code: 'INVALID_ARGUMENT' });
    }
    this.#options = { ...options };
    this.#runtime = internal.runtime ?? plainRuntime;
    this.#callBudgetMs = internal.callBudgetMs;
    this.#random = internal.random;
    this.sms = new SmsClient(
      async () => this.#ctx(),
      () => {
        const chosen = this.#options.phoneNumber;
        return chosen === undefined ? undefined : String(chosen).trim() || undefined;
      },
    );
  }

  #apiKey(): { key: string | undefined; source: string } {
    const own = this.#options.apiKey?.trim();
    if (own) return { key: own, source: 'the apiKey option' };
    return { key: readEnv('QUICKINBOX_API_KEY'), source: 'QUICKINBOX_API_KEY' };
  }

  async #ctx(): Promise<ClientContext> {
    if (this.#context) return this.#context;
    const { key: apiKey, source: apiKeySource } = this.#apiKey();
    if (!apiKey) {
      throw new QuickInboxError(
        'No QuickInbox API key. Set the QUICKINBOX_API_KEY environment variable (or pass { apiKey }).\n' +
          `No account yet? Sign up free in a minute at ${SIGNUP_URL}\n` +
          `then make a key in the Workspace (${WORKSPACE_URL}): API Keys, Create API key.`,
        { code: 'MISSING_API_KEY' },
      );
    }
    // A key with spaces, line breaks or other odd characters can't go in a header: say so
    // without printing it.
    if (!/^[\x21-\x7e]+$/.test(apiKey)) {
      throw new QuickInboxError(
        `The QuickInbox API key from ${apiKeySource} has characters an API key can't have (a space, a line break, or a letter outside A to Z). ` +
          `Copy it again from the Workspace (${WORKSPACE_URL}): keys start with "qk_live_", followed by letters and digits.`,
        { code: 'INVALID_API_KEY' },
      );
    }
    const fetchFn = this.#options.fetch ?? globalThis.fetch;
    if (typeof fetchFn !== 'function') {
      throw new QuickInboxError('This Node.js has no fetch(). Use Node.js 20 or newer, or pass { fetch }.', { code: 'INVALID_ARGUMENT' });
    }
    this.#fetchIdentity = fetchFn;
    this.#keyFingerprint = fingerprint(apiKey);
    const ownBase = this.#options.baseUrl?.trim();
    const envBase = readEnv('QUICKINBOX_BASE_URL');
    const baseUrlSource = ownBase ? 'the baseUrl option' : envBase ? 'QUICKINBOX_BASE_URL' : undefined;
    const baseUrl = parseBaseUrl(ownBase || envBase || DEFAULT_BASE_URL, baseUrlSource ?? 'the default');
    const runtime = this.#runtime;
    this.#context = {
      http: new HttpClient({
        apiKey,
        apiKeySource,
        baseUrl,
        baseUrlSource,
        requestTimeout: this.#options.requestTimeout ?? 30_000,
        fetch: fetchFn.bind(globalThis),
        fetchIdentity: fetchFn,
        remainingMs: () => runtime.remainingMs(),
        timeLimit: () => runtime.timeLimit?.(),
        callBudgetMs: this.#callBudgetMs,
        random: this.#random,
      }),
      timeout: this.#timeout,
      pollInterval: Math.max(200, this.#options.pollInterval ?? 1000),
      runtime,
    };
    return this.#context;
  }

  /** Every namespace this API key can use. */
  async listNamespaces(): Promise<NamespaceInfo[]> {
    const { http } = await this.#ctx();
    const response = await http.request<{ namespaces: unknown[] }>('GET', '/api/business/namespaces', { retry: true, expect: NAMESPACE_LIST });
    return response.data.namespaces.map(toNamespace).filter((ns): ns is NamespaceInfo => ns !== undefined);
  }

  /** The namespace new inboxes go in (looked up once, then remembered). */
  async getNamespace(): Promise<NamespaceInfo> {
    await this.#ctx();
    const own = this.#options.namespace?.trim();
    const env = readEnv('QUICKINBOX_NAMESPACE');
    const wanted = (own || env)?.toLowerCase();
    const source = own ? 'the namespace option' : 'QUICKINBOX_NAMESPACE';
    // Kept per fetch function: the one this client's requests go through, so a stub fetch
    // set up later (for another client) never hands this one its namespaces.
    const fetchIdentity = this.#fetchIdentity as object;
    let perFetch = namespaceCache.get(fetchIdentity);
    if (!perFetch) {
      perFetch = new Map();
      namespaceCache.set(fetchIdentity, perFetch);
    }
    // The key the requests go out with, read when the context was made: QUICKINBOX_API_KEY set
    // to another key since then is not this client's, so it must not file this lookup under it.
    const key = `${(this.#context as ClientContext).http.baseUrl}|${this.#keyFingerprint}|${wanted ?? ''}`;
    let pending = perFetch.get(key);
    if (!pending) {
      pending = this.#pickNamespace(wanted, source);
      perFetch.set(key, pending);
      // A failed lookup is not remembered, so the next call tries again.
      const cache = perFetch;
      pending.catch(() => cache.delete(key));
    }
    return pending;
  }

  async #pickNamespace(wanted: string | undefined, source: string): Promise<NamespaceInfo> {
    const all = await this.listNamespaces();
    if (wanted !== undefined) {
      const found = all.find((ns) => ns.prefix === wanted);
      if (!found) {
        throw new QuickInboxError(
          `The namespace "${wanted}" (from ${source}) is not on this API key's account. ` +
            (all.length ? `Namespaces it can use: ${all.map((ns) => ns.prefix).join(', ')}.` : 'The key sees no namespaces.') +
            ` Check ${source}, or see your namespaces at ${WORKSPACE_URL}`,
          { code: 'NO_NAMESPACE', details: { wanted, available: all.map((ns) => ns.prefix) } },
        );
      }
      if (found.status !== 'active') {
        throw new QuickInboxError(
          `The namespace "${found.prefix}" (from ${source}) is turned off, so it receives no email. Turn it on at ${WORKSPACE_URL}`,
          { code: 'NO_NAMESPACE', details: { namespace: found.prefix, status: found.status } },
        );
      }
      return found;
    }
    const active = all.filter((ns) => ns.status === 'active');
    const chosen = active.find((ns) => ns.domain === SHARED_DOMAIN) ?? active[0];
    if (!chosen) {
      throw new QuickInboxError(
        all.length
          ? `Every namespace on this account is turned off (${all.map((ns) => ns.prefix).join(', ')}). Turn one on at ${WORKSPACE_URL}`
          : `This QuickInbox account has no namespace yet. Create one (free) at ${WORKSPACE_URL}`,
        { code: 'NO_NAMESPACE', details: { available: all.map((ns) => ({ prefix: ns.prefix, status: ns.status })) } },
      );
    }
    return chosen;
  }

  /**
   * A new, empty inbox with its own real address. Nothing is registered: any
   * address in your namespace receives mail, so this is instant. It asks QuickInbox only to look
   * up the namespace (once per key), to note the emails already at an address you chose (a
   * `tag`), and to read QuickInbox's clock again after this machine's clock moved (a time sync,
   * or a machine that slept); when one of those can't be done, it fails.
   */
  async createInbox(options: CreateInboxOptions = {}): Promise<Inbox> {
    options = optionsOf(options, 'createInbox()', "{ label: 'signup' }");
    if (options.label !== undefined && typeof options.label !== 'string') {
      throw new QuickInboxError('"label" must be a string.', { code: 'INVALID_ARGUMENT' });
    }
    if (options.tag !== undefined && typeof options.tag !== 'string') {
      throw new QuickInboxError('"tag" must be a string.', { code: 'INVALID_ARGUMENT' });
    }
    const context = await this.#ctx();
    const ns = await this.getNamespace();
    let tag: string;
    let label: string | undefined;
    if (options.tag !== undefined) {
      tag = options.tag.trim().toLowerCase();
      if (!TAG.test(tag)) {
        throw new QuickInboxError(
          `The tag "${options.tag}" can't be used in an email address. Use letters, digits, dots, dashes and underscores, starting and ending with a letter or digit, with no two dots in a row.`,
          { code: 'INVALID_ARGUMENT' },
        );
      }
    } else {
      label = slugify(options.label ?? '', 24) || undefined;
      tag = label ? `${label}-${randomLetters(8)}` : randomLetters(10);
    }
    // QuickInbox files mail by the part before the first dot, on its own domain and on yours.
    const local = `${ns.prefix}.${tag}`;
    if (local.length > 64) {
      throw new QuickInboxError(`The address part "${local}" is longer than the 64 characters email allows. Use a shorter tag.`, {
        code: 'INVALID_ARGUMENT',
      });
    }
    return openInbox(context, ns, `${local}@${ns.domain}`, { label, chosenAddress: options.tag !== undefined });
  }

  /**
   * An inbox for an address you already use (one in your namespace). Waits on it skip the
   * emails that are already there; pass `since` to a wait for older ones. In a namespace with a
   * domain of its own, its addresses on quickinbox.net count too (`acme7x.qa@quickinbox.net`):
   * QuickInbox files mail there by the part before the first dot as well.
   */
  async inbox(address: string): Promise<Inbox> {
    if (typeof address !== 'string') {
      throw new QuickInboxError('inbox() needs the email address as a string.', { code: 'INVALID_ARGUMENT' });
    }
    const context = await this.#ctx();
    const ns = await this.getNamespace();
    const clean = address.trim().toLowerCase();
    const at = clean.lastIndexOf('@');
    const domain = at === -1 ? '' : clean.slice(at + 1);
    const local = at === -1 ? clean : clean.slice(0, at);
    const prefix = `${ns.prefix}.`;
    // On QuickInbox's own domain too: it files mail there by the part before the first dot,
    // whatever domain the namespace has. The bare namespace name is an address only on the namespace's own domain.
    const inNamespace =
      (domain === ns.domain || domain === SHARED_DOMAIN) &&
      ((local.startsWith(prefix) && local.length > prefix.length) || (domain !== SHARED_DOMAIN && local === ns.prefix));
    if (!inNamespace) {
      const looks = ns.domain === SHARED_DOMAIN ? `${ns.prefix}.anything@${ns.domain}` : `${ns.prefix}.anything@${ns.domain} or ${ns.prefix}.anything@${SHARED_DOMAIN}`;
      throw new QuickInboxError(
        `"${address}" is not an address in the namespace "${ns.prefix}": its addresses look like ${looks}. ` +
          'To read another namespace, pass { namespace } to the client.',
        { code: 'INVALID_ARGUMENT' },
      );
    }
    return openInbox(context, ns, clean, { chosenAddress: true });
  }

  /** One email by its id (`email.id`). */
  async getEmail(id: string): Promise<Email> {
    const emailId = checkEmailId(id);
    const context = await this.#ctx();
    const ns = await this.getNamespace();
    const response = await context.http.request<{ message: RawEmail }>('GET', `/api/business/mail/${encodeURIComponent(emailId)}`, {
      query: { namespace: ns.prefix },
      retry: true,
      expect: ONE_EMAIL,
    });
    return new Email(response.data.message, { namespace: ns.prefix, http: context.http });
  }

  /**
   * Deletes one email (by `email.id`). Returns false when it was already gone.
   * Only the person who made the namespace, or a team Owner or Admin, can delete its mail
   * with their key; for other keys this throws FORBIDDEN.
   */
  async deleteEmail(id: string): Promise<boolean> {
    const emailId = checkEmailId(id);
    const context = await this.#ctx();
    const ns = await this.getNamespace();
    return deleteOne(context.http, ns.prefix, emailId);
  }

  /**
   * Sends an email from one of your namespaces. On the Free plan it goes only to the
   * quickinbox.net addresses of your namespaces that have no domain of their own (handy for
   * testing), with a monthly allowance; an Email Send pack you still have lets it go to any
   * address.
   * It is sent once: a network error is never retried, so it can't go out twice.
   */
  async sendEmail(options: SendEmailOptions): Promise<SendEmailResult> {
    if (!options || typeof options !== 'object') {
      throw new QuickInboxError('sendEmail needs { to, subject, text or html }.', { code: 'INVALID_ARGUMENT' });
    }
    if (typeof options.to !== 'string' || options.to.trim() === '' || typeof options.subject !== 'string') {
      throw new QuickInboxError('sendEmail needs "to" (an address) and "subject" (a string).', { code: 'INVALID_ARGUMENT' });
    }
    for (const name of ['from', 'text', 'html'] as const) {
      const value: unknown = options[name];
      if (value !== undefined && value !== null && typeof value !== 'string') {
        throw new QuickInboxError(`sendEmail() takes "${name}" as a string, got ${describeKind(value)}.`, { code: 'INVALID_ARGUMENT' });
      }
    }
    if (!options.text && !options.html) {
      throw new QuickInboxError('sendEmail needs text or html.', { code: 'INVALID_ARGUMENT' });
    }
    const context = await this.#ctx();
    let from = options.from;
    if (from === undefined || from === null || from.trim() === '') {
      const ns = await this.getNamespace();
      // The Send API finds the namespace from the part of `from` before the first dot.
      from = `${ns.prefix}.sender@${ns.domain}`;
    }
    const body = { from, to: options.to, subject: options.subject, text: options.text, html: options.html };
    const response = await context.http
      .request<{ ok?: unknown; from?: string; to?: string; subject?: string; queued?: boolean }>(
        'POST',
        '/api/business/mail/send',
        // QuickInbox says "ok": true once it has taken the email. Without it, the answer came from
        // something else, and says nothing about whether the email went out.
        { body, signal: options.signal, expect: { wanted: 'the "ok": true QuickInbox sends', holds: (data) => data.ok === true } },
      )
      .catch(async (error: unknown) => {
        throw await freeSendHint(error, options.to, async () => {
          // One try, given a few seconds at most, and never past the test's own time.
          const testLeft = context.runtime.remainingMs();
          const lookupMs = Math.min(SEND_HINT_LOOKUP_MS, testLeft === undefined ? Infinity : timeInTest(testLeft));
          const listed = await context.http.request<{ namespaces?: unknown }>('GET', '/api/business/namespaces', {
            signal: options.signal,
            anyOwnAnswer: true,
            deadline: monotonicNow() + lookupMs,
            expect: NAMESPACE_LIST,
          });
          const list = listed.status < 300 && Array.isArray(listed.data?.namespaces) ? listed.data.namespaces : [];
          return list.map(toNamespace).filter((ns): ns is NamespaceInfo => ns !== undefined);
        });
      });
    return {
      from: response.data?.from ?? from,
      to: response.data?.to ?? options.to,
      subject: response.data?.subject ?? options.subject,
      queued: response.status === 202 || response.data?.queued === true,
    };
  }

  /**
   * The current code of an authenticator (TOTP, as in Google Authenticator), for
   * testing two-factor sign-in. Pass the Base32 secret your app shows when 2FA is
   * turned on (a string or `{ secret }`), or `{ id }` of an authenticator saved in
   * QuickInbox. Needs a team-wide API key.
   *
   * A secret is sent to the QuickInbox API, which makes the code and doesn't save the
   * secret: use the secrets of test accounts. A secret gives the usual 6-digit, 30-second
   * codes (SHA1). For an app with other settings (8 digits, another period, SHA256 or
   * SHA512), or with only an `otpauth://` link, save the authenticator in QuickInbox once
   * (`POST /api/business/authenticators`, see https://quickinbox.net/business-api-docs) and
   * pass `{ id }`: then only the id is sent.
   *
   * The code is valid now and, by default, has at least 5 seconds left, so it doesn't
   * change while the test types it. When the current code has less time left, this
   * waits for the next one (about `minSecondsLeft` seconds at most). `minSecondsLeft` must be
   * less than the period of the codes: 0 to 29 for a secret's 30-second codes, and for `{ id }`
   * below the saved authenticator's period (up to 299); when the next code still has less than
   * asked, because the period is that short, this fails with INVALID_ARGUMENT and says so. Inside a test, a code that
   * lasts past the test's own timeout is returned as it is, and when the next code would come
   * less than about 2.5 seconds before the test's own timeout (calls in a test end about 1.5 s
   * before it), this fails with TIMEOUT at once.
   */
  async getTotpCode(source: TotpSource, options: { minSecondsLeft?: number; signal?: AbortSignal } = {}): Promise<TotpCode> {
    options = optionsOf(options, 'getTotpCode()', '{ minSecondsLeft: 5 }');
    const minSecondsLeft = options.minSecondsLeft ?? 5;
    const target: unknown = typeof source === 'string' ? { secret: source } : source;
    const bySecret = typeof target === 'object' && target !== null && 'secret' in target;
    // A secret gives 30-second codes; a saved authenticator's period is 10 to 300 seconds.
    if (!Number.isInteger(minSecondsLeft) || minSecondsLeft < 0 || minSecondsLeft > (bySecret ? 29 : 299)) {
      throw new QuickInboxError(
        bySecret
          ? '"minSecondsLeft" must be a whole number from 0 to 29: a secret gives 30-second codes.'
          : '"minSecondsLeft" must be a whole number from 0 to 299, and less than the period of the authenticator\'s codes.',
        { code: 'INVALID_ARGUMENT' },
      );
    }
    const secret = typeof target === 'object' && target !== null && 'secret' in target ? (target as { secret: unknown }).secret : undefined;
    const id = typeof target === 'object' && target !== null && 'id' in target ? (target as { id: unknown }).id : undefined;
    if (secret === undefined && id === undefined) {
      throw new QuickInboxError(
        'getTotpCode needs the Base32 secret your app shows when two-factor sign-in is turned on (a string or { secret }), or { id } of an authenticator saved in QuickInbox.',
        { code: 'INVALID_ARGUMENT' },
      );
    }
    if (secret !== undefined && (typeof secret !== 'string' || secret.trim() === '')) {
      throw new QuickInboxError('The authenticator secret must be a non-empty Base32 string.', { code: 'INVALID_ARGUMENT' });
    }
    if (secret === undefined && !((typeof id === 'number' && Number.isInteger(id) && id > 0) || (typeof id === 'string' && /^[1-9]\d*$/.test(id)))) {
      throw new QuickInboxError('The authenticator id must be a positive whole number.', { code: 'INVALID_ARGUMENT' });
    }
    const context = await this.#ctx();
    return trackWait(context.runtime, 'Get an authenticator code', () => totpCode(context, secret, id, minSecondsLeft, options.signal));
  }
}

/** What QuickInbox's answer with an authenticator code holds. */
const TOTP_CODE: AnswerCheck = { wanted: 'the "code" QuickInbox sends', holds: (data) => typeof data.code === 'string' && data.code !== '' };

/** Time kept, after the pause for the next authenticator code, to fetch it. */
const NEXT_CODE_FETCH_MS = 1000;
/** Kept after the moment the next authenticator code has surely come, before it is fetched. */
const NEXT_CODE_MARGIN_MS = 100;

async function totpCode(
  context: ClientContext,
  secret: unknown,
  id: unknown,
  minSecondsLeft: number,
  ownSignal: AbortSignal | undefined,
): Promise<TotpCode> {
  const signal = anySignal(ownSignal, context.runtime.signal);
  const fetchCode = async (): Promise<{ code: string; expiresMs: number | null }> => {
    try {
      // Always the code of the current period: the API's own minSecondsUntilExpire would hand
      // out the NEXT period's code, which a strict app doesn't accept yet.
      const response =
        typeof secret === 'string'
          ? await context.http.request<{ code?: string; expires?: string }>('POST', '/api/business/authenticators/otp', {
              body: { secret: secret.trim(), minSecondsUntilExpire: 0 },
              retry: true,
              signal,
              expect: { ...TOTP_CODE, where: 'POST /api/business/authenticators/otp' },
            })
          : await context.http.request<{ code?: string; expires?: string }>(
              'GET',
              `/api/business/authenticators/${encodeURIComponent(String(id))}/otp`,
              { query: { minSecondsUntilExpire: 0 }, retry: true, signal, expect: { ...TOTP_CODE, where: 'GET /api/business/authenticators/:id/otp' } },
            );
      const code = String(response.data.code);
      const expires = Date.parse(String(response.data?.expires ?? ''));
      return { code, expiresMs: Number.isFinite(expires) ? expires : null };
    } catch (error) {
      if (isQuickInboxError(error, 'FORBIDDEN') && error.details?.notJson !== true) {
        throw new QuickInboxError(
          `${error.message}\nAuthenticator codes need a team-wide API key, not one limited to some namespaces. Make one in the Workspace: API Keys, Create API key, with Namespace access on "Any namespace".`,
          { code: 'FORBIDDEN', status: error.status, details: error.details, cause: error },
        );
      }
      throw error;
    }
  };
  let result = await fetchCode();
  for (let attempt = 0; attempt < 3 && result.expiresMs !== null; attempt++) {
    const leftMs = result.expiresMs - context.http.serverNow();
    if (leftMs >= minSecondsLeft * 1000) break;
    const testLeft = context.runtime.remainingMs();
    // Inside a test, a code that lasts past the test's own timeout never changes while the test uses it.
    const changesAt = context.http.earliestLocalAt(result.expiresMs) ?? Date.now() + leftMs;
    if (testLeft !== undefined && changesAt - Date.now() > testLeft) break;
    const previous = result.expiresMs;
    // Until the next code has surely come on QuickInbox's clock, whatever this machine's clock is
    // off by (as far as its answers tell), and a little more.
    const nextAt = context.http.latestLocalAt(result.expiresMs) ?? Date.now() + Math.max(0, leftMs);
    const pauseMs = Math.max(0, nextAt - Date.now()) + NEXT_CODE_MARGIN_MS;
    // Inside a test, the next code must come, and be fetched, before the test's own timeout. A
    // later pause (the first ended early after all: a clock moved) only has to end in time, as
    // the fetch after it is cut short at the test's end anyway.
    if (testLeft !== undefined && pauseMs + (attempt === 0 ? NEXT_CODE_FETCH_MS : 0) > timeInTest(testLeft)) {
      const time = timeWords(context.runtime.timeLimit?.());
      throw new QuickInboxError(
        `The authenticator code has only about ${formatDuration(Math.max(0, leftMs))} left, less than the ${minSecondsLeft} s asked for ` +
          `with minSecondsLeft, and waiting for the next one (up to ${formatDuration(pauseMs)}) would end too close to ${time.timeout} ` +
          `to fetch it: ${time.who} has only ${formatDuration(Math.max(0, testLeft))} left, and calls made in a test end about 1.5 s before its timeout. ` +
          `${capitalized(time.tip)}, or pass a smaller { minSecondsLeft }.`,
        {
          code: 'TIMEOUT',
          details: {
            codeLeftMs: Math.max(0, Math.round(leftMs)),
            nextCodeInMs: Math.round(pauseMs),
            minSecondsLeft,
            testTimeLeftMs: Math.max(0, Math.round(testLeft)),
          },
        },
      );
    }
    await sleep(pauseMs, signal);
    result = await fetchCode();
    if (result.expiresMs !== previous) {
      // A new period has started: its code has all the time its period gives, less the time the
      // answer took. When even that is no more than minSecondsLeft (an authenticator saved with
      // a short period), no code ever has the time asked for: say so rather than hand one out.
      const periodMs = result.expiresMs === null ? 0 : result.expiresMs - previous;
      const newLeftMs = result.expiresMs === null ? 0 : result.expiresMs - context.http.serverNow();
      if (periodMs > 0 && periodMs <= minSecondsLeft * 1000 && newLeftMs < minSecondsLeft * 1000) {
        throw new QuickInboxError(
          `Each code of this authenticator lasts ${formatDuration(periodMs)} or less, so none has the ${minSecondsLeft} s asked for ` +
            `with minSecondsLeft (the new one has about ${formatDuration(Math.max(0, newLeftMs))} left). Pass a minSecondsLeft below ${Math.round(periodMs / 1000)}.`,
          { code: 'INVALID_ARGUMENT', details: { minSecondsLeft, periodMs: Math.round(periodMs), codeLeftMs: Math.max(0, Math.round(newLeftMs)) } },
        );
      }
      break;
    }
  }
  return {
    code: result.code,
    // In this machine's clock, so expiresAt.getTime() - Date.now() is the time left.
    expiresAt: new Date(result.expiresMs !== null ? context.http.toLocalMs(result.expiresMs) : Date.now() + 30_000),
  };
}
