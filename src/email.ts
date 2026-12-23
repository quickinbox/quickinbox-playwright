import { QuickInboxError } from './errors.js';
import {
  MAX_LINKS,
  codeTips,
  extractLinks,
  findCode,
  footerOnHostNote,
  hostMatches,
  pickLink,
  htmlToText,
  type CodeOptions,
  type CodeSource,
  type LinkInfo,
  type LinkOptions,
} from './extract.js';
import type { HttpClient } from './http.js';
import { describeKind, isObject, madeByThePackage, optionsOf, rememberServerTime, truncate } from './util.js';

/** An email as the QuickInbox API sends it. Fields can be missing in old or partial answers. */
export interface RawEmail {
  id: string;
  to?: string;
  from?: string;
  subject?: string;
  /** Unix time in seconds. */
  receivedAt?: number;
  text?: string;
  html?: string;
  headers?: Array<{ key?: string; value?: string }>;
  spam?: unknown;
  truncated?: boolean;
  attachments?: RawAttachment[];
  attachmentCount?: number;
  /** Set on list items (`view=list`), which carry only part of the email. */
  partial?: boolean;
  links?: string[];
  hasHtml?: boolean;
}

export interface RawAttachment {
  id?: string | number;
  filename?: string;
  contentType?: string;
  size?: number;
  inline?: boolean;
  contentId?: string | null;
}

/** One header line of an email. */
export interface EmailHeader {
  key: string;
  value: string;
}

/** The shared mail domain: addresses there are `<namespace>.<tag>@quickinbox.net`. */
export const SHARED_DOMAIN = 'quickinbox.net';

/**
 * Past this size, QuickInbox keeps only the start of an email's text part and of its HTML
 * part. For the guess at whether an email was cut (see cutOf).
 */
export const STORED_PART_LIMIT = 20_000;

/**
 * Whether QuickInbox kept only the start of the email: `sure` when its API says so, `likely`
 * when the email's parts suggest it (see cutOf).
 */
type CutLevel = 'sure' | 'likely';

/** Why an email looks cut. Messages say it in words, never with a size. */
type CutWhy = 'api' | 'text' | 'html' | 'near' | 'layout' | 'page';

interface Cut {
  level: CutLevel;
  why: CutWhy;
}

/** A document shorter than this that skips its end tags and leaves no layout open is taken as whole. */
const SHORT_DOCUMENT = 2000;

/**
 * Whether QuickInbox kept only the start of the email, and why that is thought. The API's own
 * flag wins when it sends one. Otherwise these count as cut: text or HTML at the size QuickInbox
 * keeps; HTML without </body> or </html> (or with a new document after its last one) that ends a
 * little under that size (QuickInbox cuts before a tag the cut falls in, so by about as much as
 * the email's long tags), that leaves a <div> or <table> open (a cut almost always falls inside
 * the layout), or that is a page of some length. Known limits: the guess can miss a cut just
 * before a very long tag (such as a big inline image), at any length when the HTML has no
 * <html> or <body>; and it calls an email cut whose HTML has no </body> or </html> and leaves
 * a <div> or <table> open, is a page of some length, or ends a little under the size QuickInbox
 * keeps.
 */
function cutOf(raw: RawEmail, text: string, html: string): Cut | undefined {
  if (typeof raw.truncated === 'boolean') return raw.truncated ? { level: 'sure', why: 'api' } : undefined;
  if (text.length >= STORED_PART_LIMIT) return { level: 'likely', why: 'text' };
  if (html === '') return undefined;
  if (html.length >= STORED_PART_LIMIT) return { level: 'likely', why: 'html' };
  // Comments (such as Outlook's) can hold tags of their own: they don't count. "<!-->" and
  // "<!--->" are whole (empty) comments, and "--!>" ends one, as browsers read them.
  const lower = html.toLowerCase().replace(/<!--(?:-?>|[\s\S]*?(?:--!?>|$))/g, '');
  // The page ends there, unless a new document starts after it (a second HTML part, then cut).
  const end = Math.max(lower.lastIndexOf('</html'), lower.lastIndexOf('</body'));
  if (end >= 0 && !/<(html|body)[\s>]/.test(lower.slice(end))) return undefined;
  if (html.length >= STORED_PART_LIMIT - cutMargin(html)) return { level: 'likely', why: 'near' };
  if (layoutLeftOpen(lower)) return { level: 'likely', why: 'layout' };
  return html.length >= SHORT_DOCUMENT && /<(html|body)[\s>]/.test(lower) ? { level: 'likely', why: 'page' } : undefined;
}

/**
 * How far under the stored size a cut HTML part can end. QuickInbox drops the tag the cut falls
 * in, so about as much as the email's longest tags: between 500 and 2,000 characters.
 */
function cutMargin(html: string): number {
  let longest = 0;
  for (const match of html.matchAll(/<[^<>]*>/g)) longest = Math.max(longest, match[0].length);
  return Math.min(2000, Math.max(500, longest));
}

/** True when more <div> or <table> elements open than close (end tags those must have). */
function layoutLeftOpen(lower: string): boolean {
  for (const tag of ['div', 'table']) {
    const opened = lower.match(new RegExp(`<${tag}[\\s>/]`, 'g'))?.length ?? 0;
    const closed = lower.match(new RegExp(`</${tag}\\s*>`, 'g'))?.length ?? 0;
    if (opened > closed) return true;
  }
  return false;
}

/** Why an email looks cut, in words for messages (no sizes: public wording names none). */
const CUT_WHY: Record<Exclude<CutWhy, 'api'>, string> = {
  text: 'its text is as long as the part QuickInbox keeps',
  html: 'its HTML is as long as the part QuickInbox keeps',
  near: 'its HTML is nearly as long as the part QuickInbox keeps, and stops before its end',
  layout: 'its HTML stops with a <div> or <table> still open',
  page: 'its HTML page stops before its end, with no </body> or </html>',
};

/**
 * The sender's address in QuickInbox's `from` value. For mail to quickinbox.net that is the
 * address alone; for mail to a custom domain it is the From header as sent, display name and
 * all ("Acme <no-reply@acme.example>"), so the address is taken from its last <...>.
 * @internal
 */
export function senderAddress(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  const inBrackets = /<([^<>]*)>$/.exec(text);
  return inBrackets ? (inBrackets[1] as string).trim() : text;
}

/**
 * Turns the API's `to` value into a full address. QuickInbox keeps the whole address of mail to
 * a custom domain, and only the part before the @ of mail to quickinbox.net, which it files by
 * the namespace's name alone, whatever domain the namespace has: a value without an @ is on
 * quickinbox.net.
 */
export function fullAddress(to: string): string {
  const value = to.trim().toLowerCase();
  return value.includes('@') ? value : `${value}@${SHARED_DOMAIN}`;
}

const CODE_HINT_SHORT = 'for codes with letters pass { alphanumeric: true }, for another length { length }, or give a { pattern }';

/** A file attached to an email. */
export class Attachment {
  readonly id: string;
  readonly filename: string;
  readonly contentType: string;
  /** Size in bytes. */
  readonly size: number;
  /** True for a picture shown inside the HTML (cid:) rather than a separate file. */
  readonly inline: boolean;
  readonly contentId: string | null;
  readonly #download: () => Promise<Uint8Array>;

  /** @internal */
  constructor(raw: RawAttachment, download: (id: string, contentType: string) => Promise<Uint8Array>) {
    if (!isObject(raw) || typeof download !== 'function') throw madeByThePackage('An Attachment', "get an email's files as email.attachments");
    this.id = String(raw.id ?? '');
    this.filename = String(raw.filename ?? 'attachment');
    this.contentType = String(raw.contentType ?? 'application/octet-stream');
    this.size = Number.isFinite(raw.size) ? Number(raw.size) : 0;
    this.inline = raw.inline === true;
    this.contentId = typeof raw.contentId === 'string' && raw.contentId !== '' ? raw.contentId : null;
    this.#download = () => download(this.id, this.contentType);
  }

  /**
   * Downloads the file's bytes: a Node.js Buffer, typed as Uint8Array so that these types
   * don't need Node's own.
   */
  async download(): Promise<Uint8Array> {
    return Buffer.from(await this.#download());
  }

  /** Downloads the file and reads it as UTF-8 text. */
  async text(): Promise<string> {
    return new TextDecoder().decode(await this.#download());
  }

  toJSON(): Record<string, unknown> {
    return {
      id: this.id,
      filename: this.filename,
      contentType: this.contentType,
      size: this.size,
      inline: this.inline,
      contentId: this.contentId,
    };
  }
}

/** One email received by QuickInbox. */
export class Email {
  /** QuickInbox's id for this email. */
  readonly id: string;
  /** The namespace (address prefix) it arrived in. */
  readonly namespace: string;
  /** The address it was sent to. */
  readonly to: string;
  /**
   * The sender's address, such as 'no-reply@your-app.example', without a display name (the whole
   * From header, name included, is `header('From')`).
   */
  readonly from: string;
  readonly subject: string;
  /**
   * Plain text: the email's text part, or the words of its HTML part when it has no text part.
   * Of a very long text, QuickInbox keeps the start (see `truncated`).
   */
  readonly text: string;
  /** The HTML part, or "" when the email has none. Of a very long HTML part, QuickInbox keeps the start (see `truncated`). */
  readonly html: string;
  /**
   * The email's headers, as QuickInbox stores them: of an email with very many, only the first
   * (and a very long value is cut too). Names are lower case for mail to quickinbox.net addresses, so look one up with
   * `header('Message-ID')`, which ignores letter case.
   */
  readonly headers: readonly EmailHeader[];
  /** When QuickInbox received the email, by this machine's clock: pass it as `since` to look from then on. */
  readonly receivedAt: Date;
  /** QuickInbox's spam report for the email (SPF, DKIM, content checks), as the API gives it. */
  readonly spam: unknown;
  /**
   * True when QuickInbox kept only the start of a very long text or HTML part, so a code or
   * link after the cut is missing. When the API says so itself, its answer is used. Until it
   * does, this is a guess from the parts: text or HTML at the size QuickInbox keeps, or HTML
   * that lost its end tags and ends a little under that size, leaves its layout open, or is a
   * long page. In an email that looks cut, findLink() picks only a link that looks like a
   * verification or sign-in link, because the one left could be a logo; `match` picks any other.
   */
  readonly truncated: boolean;
  readonly #cut: Cut | undefined;
  /**
   * Files attached to the email. The API does not send attachments yet, so this is empty for
   * now; they will appear here once QuickInbox adds them.
   */
  readonly attachments: readonly Attachment[];

  #links: LinkInfo[] | undefined;
  #htmlText: string | undefined;

  /** @internal */
  constructor(raw: RawEmail, context: { namespace: string; http?: HttpClient }) {
    if (!isObject(raw) || !isObject(context) || typeof context.namespace !== 'string') {
      throw madeByThePackage('An Email', 'get emails from an inbox, with inbox.waitForEmail() or inbox.getEmails(), or by id with quickinbox.getEmail(id)');
    }
    this.id = String(raw.id);
    this.namespace = context.namespace;
    this.to = fullAddress(String(raw.to ?? ''));
    this.from = senderAddress(raw.from);
    this.subject = String(raw.subject ?? '');
    this.html = typeof raw.html === 'string' ? raw.html : '';
    const ownText = typeof raw.text === 'string' ? raw.text : '';
    this.text = ownText.trim() !== '' ? ownText : this.htmlText;
    this.headers = Object.freeze(
      (Array.isArray(raw.headers) ? raw.headers : []).map((h) => Object.freeze({ key: String(h?.key ?? ''), value: String(h?.value ?? '') })),
    );
    const receivedMs = (Number(raw.receivedAt) || 0) * 1000;
    // QuickInbox stamps emails with its own clock; this package gives times by this machine's.
    this.receivedAt = new Date(context.http ? context.http.toLocalMs(receivedMs) : receivedMs);
    rememberServerTime(this.receivedAt, receivedMs);
    this.spam = raw.spam ?? null;
    // QuickInbox's own flag, once it sends one; until then a guess from the parts.
    this.#cut = cutOf(raw, ownText, this.html);
    this.truncated = this.#cut !== undefined;
    const http = context.http;
    const namespace = context.namespace;
    const emailId = this.id;
    const download = async (attachmentId: string, contentType: string): Promise<Uint8Array> => {
      if (!http) {
        throw new QuickInboxError('This email was not loaded through a QuickInbox client, so its attachments cannot be downloaded.', {
          code: 'INVALID_ARGUMENT',
        });
      }
      const path = `/api/business/mail/${encodeURIComponent(emailId)}/attachments/${encodeURIComponent(attachmentId)}`;
      const response = await http.request<Uint8Array>('GET', path, { query: { namespace }, binary: true, binaryType: contentType, retry: true });
      return response.data;
    };
    this.attachments = Object.freeze(
      (Array.isArray(raw.attachments) ? raw.attachments : []).filter((a): a is RawAttachment => isObject(a)).map((a) => new Attachment(a, download)),
    );
  }

  /** The words of the HTML part as plain text ("" when there is no HTML part). */
  get htmlText(): string {
    if (this.#htmlText === undefined) this.#htmlText = htmlToText(this.html);
    return this.#htmlText;
  }

  /** Every http(s) link in the email, in order, each once (the first 500: see linkDetails). */
  get links(): string[] {
    return this.linkDetails.map((link) => link.url);
  }

  /**
   * Every link with the text it shows, for example { url, text: "Verify my email" }: at most
   * 500 links, from the first 1,000,000 characters of HTML and the first 200,000 characters of
   * text and of the words in the HTML.
   */
  get linkDetails(): LinkInfo[] {
    if (this.#links === undefined) this.#links = extractLinks({ html: this.html, text: this.text });
    return this.#links.map((link) => ({ ...link }));
  }

  /** The value of the first header with this name (any letter case), or undefined. */
  header(name: string): string | undefined {
    if (typeof name !== 'string') {
      throw new QuickInboxError(`header() takes the header's name as a string, such as 'Reply-To', got ${describeKind(name)}.`, { code: 'INVALID_ARGUMENT' });
    }
    const wanted = name.toLowerCase();
    return this.headers.find((h) => h.key.toLowerCase() === wanted)?.value;
  }

  /** The one-time code in the email, or null. Same as findCode() with no options. */
  get code(): string | null {
    return this.findCode();
  }

  /** The one-time code (OTP) in the email, or null when it has none. */
  findCode(options: CodeOptions = {}): string | null {
    return findCode(this.codeSources(), optionsOf(options, 'findCode()', '{ length: 6 }'));
  }

  /** The one-time code (OTP) in the email. Throws a clear error when it has none. */
  getCode(options: CodeOptions = {}): string {
    options = optionsOf(options, 'getCode()', '{ length: 6 }');
    const code = this.findCode(options);
    if (code !== null) return code;
    throw new QuickInboxError(
      `No one-time code found in the email "${truncate(this.subject, 80)}" from ${this.from || 'an unknown sender'} ` +
        `(sent to ${this.to}). Its text starts: "${truncate(this.text.replace(/\s+/g, ' ').trim(), 240)}". ` +
        `${codeTips(options, '/Code: (\\w+)/')}${this.cutNote}`,
      { code: 'CODE_NOT_FOUND', details: { emailId: this.id, subject: this.subject, truncated: this.truncated } },
    );
  }

  /** @internal Why findCode() found nothing, for a wait's timeout message. */
  codeMissReason(options: CodeOptions = {}): string {
    options ??= {};
    // { alphanumeric: false } is the default, so it asks for nothing special: the tips still apply.
    const custom = options.pattern !== undefined || options.length !== undefined || options.alphanumeric === true;
    return `no one-time code${custom ? ' of the kind asked for' : ''} found in it${custom ? '' : ` (${CODE_HINT_SHORT})`}${this.cutNote}`;
  }

  /** @internal Why findLink() found nothing, for a wait's timeout message. */
  linkMissReason(options: LinkOptions = {}): string {
    options ??= {};
    const custom = options.match !== undefined || options.host !== undefined;
    const count = this.linkDetails.length;
    const others = count >= MAX_LINKS ? `${MAX_LINKS} or more other links (the first ${MAX_LINKS} were read)` : `${count} other link${count === 1 ? '' : 's'}`;
    const what = custom ? 'no matching link' : 'no verification or sign-in link';
    if (count === 0) return `${what} in it: it has no links at all${this.cutNote}`;
    if (this.#guessless(options)) {
      // Not "other" links: there may be the right ones, but none was guessed (see findLink).
      const on = this.#onHost(options.host);
      const where = options.host === undefined ? '' : ` on ${options.host}`;
      return `${what} in it: it has ${on} link${on === 1 ? '' : 's'}${where}, but none was picked, because ${this.#cutReason}: pass { match } to pick one`;
    }
    if (options.host !== undefined && options.match === undefined) {
      const on = this.#onHost(options.host);
      if (on === 0) {
        return `${what} in it: it has no link on ${options.host} (${count >= MAX_LINKS ? `${MAX_LINKS} or more` : count} other${count === 1 ? '' : 's'})${this.cutNote}`;
      }
      // Links on the host, and none picked: { host } alone takes none that looks like a footer link.
      return `${what} in it: ${footerOnHostNote(on, options.host)}: pass { match } to pick one${this.cutNote}`;
    }
    return `${what} in it: it has ${others}${custom ? '' : '; pass { match } or { host } to pick one'}${this.cutNote}`;
  }

  /** How many of the links are on `host` (all of them without one). */
  #onHost(host: string | undefined): number {
    const all = this.linkDetails;
    return host === undefined ? all.length : all.filter((link) => hostMatches(link.url, host)).length;
  }

  /**
   * True when findLink() found nothing only because it doesn't guess in a cut email: the
   * email looks cut, no `match` was given, and there are links (on `host`, when given).
   */
  #guessless(options: LinkOptions): boolean {
    return this.#noGuessing && options.match === undefined && this.#onHost(options.host) > 0;
  }

  /** True when the email is cut, or likely so: then findLink() picks no link by a guess. */
  get #noGuessing(): boolean {
    return this.#cut !== undefined;
  }

  /** "QuickInbox kept only the start of this email, and...": why no link was picked by a guess. */
  get #cutReason(): string {
    const cut = this.#cut;
    if (cut === undefined || cut.why === 'api') return 'QuickInbox kept only the start of this email, and the link meant may have come after the cut';
    return `this email looks cut (${CUT_WHY[cut.why]}), and QuickInbox keeps only the start of an email that is too long, so the link meant may have come after the cut`;
  }

  /** @internal " (QuickInbox kept only the start of this email...)" when the email looks cut, else "". */
  get cutNote(): string {
    const cut = this.#cut;
    if (cut === undefined) return '';
    if (cut.why === 'api') return ' (QuickInbox kept only the start of this email, so what you look for may come after the cut)';
    return ` (this email looks cut: ${CUT_WHY[cut.why]}. QuickInbox keeps only the start of an email that is too long, so what you look for may come after the cut)`;
  }

  /** The verification or sign-in link in the email, or null. Same as findLink() with no options. */
  get link(): string | null {
    return this.findLink();
  }

  /**
   * The link a test most likely wants (verify, confirm, sign in, reset, invite...); null when
   * none fits. With `match`: the first link whose address or text matches (on `host`, if given
   * too). With `host`: the link on that host that most looks like a verification link, else the
   * first one on it that isn't a footer, social or image link (a social or image link only when
   * nothing else is there; never a footer link; the host's own name doesn't count, so
   * support.acme.example works). In an email that looks cut (see `truncated`), only a
   * verification-like one: pass `match` to pick any other.
   */
  findLink(options: LinkOptions = {}): string | null {
    const opts = optionsOf(options, 'findLink()', "{ host: 'app.example' }");
    // In an email that is (likely) cut, the lone link left could be a logo: no guessing then.
    return pickLink(this.linkDetails, { ...opts, partial: this.#noGuessing })?.url ?? null;
  }

  /** Like findLink(), but throws a clear error, listing the links it saw, when none fits. */
  getLink(options: LinkOptions = {}): string {
    options = optionsOf(options, 'getLink()', "{ host: 'app.example' }");
    const link = this.findLink(options);
    if (link !== null) return link;
    const all = this.linkDetails;
    const shown = all
      .slice(0, 10)
      .map((l) => `  - ${truncate(l.url, 120)}${l.text ? ` ("${truncate(l.text, 40)}")` : ''}`)
      .join('\n');
    const wanted = [
      options.match !== undefined ? `matching ${String(options.match)}` : '',
      options.host !== undefined ? `on ${options.host}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    const guessless = this.#guessless(options);
    const passed = [options.match !== undefined ? '{ match }' : '', options.host !== undefined ? '{ host }' : ''].filter(Boolean).join(' and ');
    // { host } alone, with links on it: none was picked because each looks like a footer link.
    const footerOnly = options.host !== undefined && options.match === undefined && this.#onHost(options.host) > 0;
    const has =
      all.length >= MAX_LINKS
        ? `It has ${MAX_LINKS} links or more (this package reads the first ${MAX_LINKS}):`
        : `It has ${all.length} link${all.length === 1 ? '' : 's'}:`;
    throw new QuickInboxError(
      `No ${wanted ? `link ${wanted}` : 'verification or sign-in link'} found in the email "${truncate(this.subject, 80)}" ` +
        `(sent to ${this.to}). ` +
        (all.length === 0
          ? `The email has no links at all.${this.cutNote}`
          : `${has}\n${shown}${all.length > 10 ? '\n  - ...' : ''}\n` +
            (guessless
              ? `None was picked, because ${this.#cutReason}: pass { match: "part of the link or its text" } to pick one.`
              : footerOnly
                ? `${footerOnHostNote(this.#onHost(options.host as string), options.host as string, true)}: pass { match: "part of the link or its text" } to pick one.${this.cutNote}`
                : passed
                  ? // What was passed fits none of them: say so, rather than ask for what was just given.
                    `No link fits the ${passed} you passed: compare ${options.match !== undefined && options.host !== undefined ? 'them' : 'it'} with the links above` +
                    `${options.match === undefined ? ', or pass { match: "part of the link or its text" } to pick one' : ''}.${this.cutNote}`
                  : this.#noGuessing
                    ? // In a cut email { host } can't pick an ordinary link either: only { match } can.
                      `Pass { match: "part of the link or its text" } to pick one.${this.cutNote}`
                    : `Pass { match: "part of the link or its text" } or { host: "your-app.example" } to pick one.`)),
      { code: 'LINK_NOT_FOUND', details: { emailId: this.id, subject: this.subject, links: all.map((l) => l.url), truncated: this.truncated } },
    );
  }

  private codeSources(): CodeSource[] {
    const sources: CodeSource[] = [{ text: this.text, kind: 'body' }];
    if (this.html && this.htmlText !== this.text) sources.push({ text: this.htmlText, kind: 'body' });
    sources.push({ text: this.subject, kind: 'subject' });
    return sources;
  }

  /** A plain object for logs and test reports. */
  toJSON(): Record<string, unknown> {
    return {
      id: this.id,
      namespace: this.namespace,
      to: this.to,
      from: this.from,
      subject: this.subject,
      receivedAt: this.receivedAt.toISOString(),
      text: this.text,
      html: this.html,
      headers: this.headers,
      links: this.links,
      code: this.code,
      truncated: this.truncated,
      attachments: this.attachments.map((a) => a.toJSON()),
      spam: this.spam,
    };
  }
}
