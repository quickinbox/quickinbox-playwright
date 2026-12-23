/**
 * A small stand-in for the QuickInbox Business API, for unit tests. It follows
 * the public API docs (https://quickinbox.net/business-api-docs) and answers the
 * way the real API does: the same paths, query parameters, answers, errors,
 * ordering, short pages, rate-limit headers and mail routing.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { STORED_PART_LIMIT } from '../../src/email.js';
import { LISTED_MESSAGES } from '../../src/sms.js';

export const TEST_KEY = 'qk_live_unit_test_key_0123456789';
export const SHARED_DOMAIN = 'quickinbox.net';

export interface MockNamespace {
  id: number;
  prefix: string;
  domain: string;
  status: string;
}

export interface MockAttachment {
  id: string;
  filename: string;
  contentType: string;
  content: Buffer;
  inline?: boolean;
  contentId?: string | null;
}

export interface MockEmail {
  id: string;
  /** As the API shows it: the local part on quickinbox.net, the full address on other domains. */
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  headers: Array<{ key: string; value: string }>;
  receivedAt: number;
  /** The planned API flag: sent as given (true or false), and left out when not set, as today. */
  truncated?: boolean;
  attachments?: MockAttachment[];
}

export interface MockSms {
  id: number;
  from_number: string;
  body: string;
  received_at: number;
}

export interface MockNumber {
  id: number;
  phone_number: string;
  status: string;
  /** Unix seconds. The API lists numbers newest first by this. */
  created_at: number;
  messages: MockSms[];
}

export interface Planned {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** Only for requests to exactly this path. */
  path?: string;
  /** Only for requests with this method. */
  method?: string;
  /** Close the connection without an answer (a network error). */
  drop?: boolean;
  /** Do what the request asks, then close the connection without an answer (the answer was lost on the way). */
  dropAfterAction?: boolean;
  /** Wait this long before answering (or dropping). */
  delayMs?: number;
}

export interface LoggedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  apiKey: string | undefined;
  userAgent: string | undefined;
  body: unknown;
  /** Date.now() when the request arrived. */
  at: number;
}

function base32Decode(secret: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = secret.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '';
  for (const ch of clean) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

/** RFC 6238 TOTP with 6 digits and SHA1, by default with 30-second codes. */
export function totp(secret: string, atMs: number, periodSeconds = 30): string {
  const counter = Math.floor(atMs / 1000 / periodSeconds);
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac('sha1', base32Decode(secret)).update(buffer).digest();
  const offset = (hmac[hmac.length - 1] as number) & 0xf;
  const value = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(value).padStart(6, '0');
}

function linksOf(text: string, html: string): string[] {
  const found: string[] = [];
  for (const m of html.matchAll(/href="(https?:[^"]+)"/g)) if (!found.includes(m[1] as string)) found.push(m[1] as string);
  for (const m of text.matchAll(/https?:\/\/[^\s<>"]+/g)) if (!found.includes(m[0])) found.push(m[0]);
  return found.slice(0, 20);
}

export class MockQuickInbox {
  apiKey = TEST_KEY;
  namespaces: MockNamespace[] = [{ id: 1, prefix: 'acme7x', domain: SHARED_DOMAIN, status: 'active' }];
  /** Emails per namespace prefix, in the order they arrived. */
  mail = new Map<string, MockEmail[]>();
  /** Mail to custom-domain addresses that no namespace takes: the domain's own mailbox, which the namespace API never lists. */
  domainMailbox: MockEmail[] = [];
  numbers: MockNumber[] = [];
  authenticators = new Map<number, string>();
  /** The period of a saved authenticator's codes, in seconds, when it isn't 30 (QuickInbox takes 10 to 300). */
  authenticatorPeriods = new Map<number, number>();
  /** QuickInbox's clock minus the real one. */
  clockOffsetMs = 0;
  /** False: answers carry no Date header, as when something on the way drops it. QuickInbox's clock is then never known. */
  sendDate = true;
  /** When true, GET /mail applies the `to` filter (the planned API change); when false it ignores it, as today. */
  supportsToFilter = false;
  /** When true, the SMS list applies `since`. */
  supportsSmsSince = false;
  /** At most this many emails per list page (the real API may end a page early when its emails are big). */
  maxPageSize: number | undefined;
  /** The key's person is a plain team member: they can read the namespace's mail but not delete it. */
  memberKey = false;
  /** The key is limited to some namespaces: no SMS, no sending, no authenticators. */
  namespaceKey = false;
  /** 'free': sends go only to quickinbox.net addresses in one of the account's own namespaces. */
  plan: 'free' | 'paid' = 'free';
  /** Sends left this month; at 0 the Send API answers 429 with sendLimitReached. */
  sendsLeft = Number.POSITIVE_INFINITY;
  /** Answer sends with 202 queued (the provider is busy), as the real API sometimes does. */
  sendQueued = false;
  /** Requests a minute per key in this mock (not QuickInbox's own figure). */
  rateLimit = 1000;
  /** When set, every answer reports this many requests left (and the limit is not enforced). */
  rateLimitRemaining: number | undefined;
  /** When set, every answer reports this many seconds until the minute's count starts again. */
  rateLimitReset: number | undefined;
  /** Answers to give before the real ones, in order. */
  planned: Planned[] = [];
  requests: LoggedRequest[] = [];
  /** Called with each request once it is logged, before it is answered: to change things between two requests. */
  onRequest: ((request: LoggedRequest) => void) | undefined;
  /** Delay before each answer, in milliseconds. */
  latencyMs = 0;
  url = '';
  #server: Server | undefined;
  #window = { start: 0, used: 0 };
  #smsSeq = 1000;
  #numberSeq = 0;

  now(): number {
    return Date.now() + this.clockOffsetMs;
  }

  nowSeconds(): number {
    return Math.floor(this.now() / 1000);
  }

  /** Stores an email in a namespace as given, as if it had just arrived. */
  deliver(prefix: string, email: Partial<MockEmail> & { to: string }): MockEmail {
    const stored: MockEmail = {
      id: randomUUID(),
      from: 'noreply@example.com',
      subject: '(no subject)',
      text: '',
      html: '',
      headers: [{ key: 'message-id', value: `<${randomUUID()}@example.com>` }],
      receivedAt: this.nowSeconds(),
      ...email,
    };
    const list = this.mail.get(prefix) ?? [];
    list.push(stored);
    this.mail.set(prefix, list);
    return stored;
  }

  /** Stores an email after `ms` milliseconds. */
  deliverLater(ms: number, prefix: string, email: Partial<MockEmail> & { to: string }): void {
    setTimeout(() => this.deliver(prefix, email), ms);
  }

  /**
   * Receives an email for a full address and files it the way QuickInbox does. On
   * quickinbox.net the address must be `<prefix>.<tag>`; on a custom domain the part before
   * the first dot (or the whole local part) must be a namespace bound to that domain, else the
   * email goes to the domain's own mailbox. Returns the stored email, or undefined.
   */
  receive(address: string, email: Partial<Omit<MockEmail, 'to'>> = {}): MockEmail | undefined {
    const clean = address.trim().toLowerCase();
    const at = clean.lastIndexOf('@');
    const local = clean.slice(0, at);
    const domain = clean.slice(at + 1);
    const dot = local.indexOf('.');
    if (domain === SHARED_DOMAIN) {
      if (dot < 1 || dot === local.length - 1) return undefined;
      const ns = this.namespaces.find((n) => n.prefix === local.slice(0, dot));
      if (!ns || ns.status === 'disabled') return undefined;
      return this.deliver(ns.prefix, { ...email, to: local });
    }
    const prefix = dot === -1 ? local : local.slice(0, dot);
    const ns = this.namespaces.find((n) => n.prefix === prefix && n.domain === domain);
    if (ns?.status === 'disabled') return undefined;
    if (!ns) {
      this.domainMailbox.push({
        id: randomUUID(),
        from: 'noreply@example.com',
        subject: '(no subject)',
        text: '',
        html: '',
        headers: [],
        receivedAt: this.nowSeconds(),
        ...email,
        to: clean,
      });
      return undefined;
    }
    return this.deliver(ns.prefix, { ...email, to: clean });
  }

  /** Receives an email for a full address after `ms` milliseconds. */
  receiveLater(ms: number, address: string, email: Partial<Omit<MockEmail, 'to'>> = {}): void {
    setTimeout(() => this.receive(address, email), ms);
  }

  /** Adds a phone number; each one is newer than the last. */
  addNumber(phone: string, status = 'active'): MockNumber {
    this.#numberSeq++;
    const number: MockNumber = {
      id: 100 + this.#numberSeq,
      phone_number: phone,
      status,
      created_at: 1_700_000_000 + this.#numberSeq * 3600,
      messages: [],
    };
    this.numbers.push(number);
    return number;
  }

  /** Receives a text message on a number (after `delayMs`, if given). Ids only ever go up. */
  sendSms(numberId: number, from: string, body: string, delayMs = 0, receivedAt?: number): void {
    const store = (): void => {
      const number = this.numbers.find((n) => n.id === numberId);
      if (!number) throw new Error(`no number ${numberId}`);
      number.messages.push({ id: ++this.#smsSeq, from_number: from, body, received_at: receivedAt ?? this.nowSeconds() });
    };
    if (delayMs > 0) setTimeout(store, delayMs);
    else store();
  }

  async start(): Promise<string> {
    this.#server = createServer((req, res) => {
      void this.#handle(req, res);
    });
    await new Promise<void>((resolve) => this.#server!.listen(0, '127.0.0.1', resolve));
    const { port } = this.#server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    if (!this.#server) return;
    this.#server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.#server!.close(() => resolve()));
  }

  /** Counts one request in the current minute. */
  #take(): { ok: boolean; remaining: number; reset: number } {
    const nowSec = this.now() / 1000;
    const start = Math.floor(nowSec / 60) * 60;
    if (this.#window.start !== start) this.#window = { start, used: 0 };
    const reset = this.rateLimitReset ?? Math.ceil(start + 60 - nowSec);
    if (this.rateLimitRemaining !== undefined) return { ok: true, remaining: this.rateLimitRemaining, reset };
    if (this.#window.used + 1 > this.rateLimit) return { ok: false, remaining: 0, reset };
    this.#window.used++;
    return { ok: true, remaining: Math.max(0, this.rateLimit - this.#window.used), reset };
  }

  #send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}, limit = this.#take()): void {
    const payload = body === undefined ? '' : Buffer.isBuffer(body) ? body : JSON.stringify(body);
    const head: Record<string, string> = {
      ...(this.sendDate ? { date: new Date(this.now()).toUTCString() } : {}),
      'x-ratelimit-limit': String(this.rateLimit),
      'x-ratelimit-remaining': String(limit.remaining),
      'x-ratelimit-reset': String(limit.reset),
      ...(Buffer.isBuffer(body) || body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    };
    // The real API adds Retry-After to every 429 that lacks one.
    if (status === 429 && !Object.keys(head).some((k) => k.toLowerCase() === 'retry-after')) head['retry-after'] = '60';
    res.sendDate = this.sendDate;
    res.writeHead(status, head);
    res.end(payload);
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: unknown;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = raw;
    }
    const method = req.method ?? 'GET';
    const apiKey = req.headers['x-api-key'];
    this.requests.push({
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      apiKey: typeof apiKey === 'string' ? apiKey : undefined,
      userAgent: req.headers['user-agent'],
      body,
      at: Date.now(),
    });
    this.onRequest?.(this.requests.at(-1)!);
    if (this.latencyMs) await new Promise((r) => setTimeout(r, this.latencyMs));

    const plannedIndex = this.planned.findIndex((p) => (!p.path || url.pathname === p.path) && (!p.method || p.method === method));
    if (plannedIndex !== -1) {
      const [planned] = this.planned.splice(plannedIndex, 1);
      if (planned!.delayMs) await new Promise((r) => setTimeout(r, planned!.delayMs));
      if (planned!.drop) {
        req.socket.destroy();
        return;
      }
      if (planned!.dropAfterAction) {
        this.#take();
        this.#route(method, url, body, () => req.socket.destroy());
        return;
      }
      this.#send(res, planned!.status, planned!.body, planned!.headers);
      return;
    }
    const limit = this.#take();
    if (!limit.ok) {
      this.#send(res, 429, { error: 'Too many requests. Please slow down.', rateLimited: true, retryAfter: limit.reset }, { 'retry-after': String(Math.max(1, limit.reset)) }, limit);
      return;
    }
    if (apiKey !== this.apiKey) {
      this.#send(res, 401, { error: 'Not signed in.' }, {}, limit);
      return;
    }
    this.#route(method, url, body, (status, payload, headers) => this.#send(res, status, payload, headers, limit));
  }

  #namespace(url: URL): MockNamespace | undefined {
    const prefix = (url.searchParams.get('namespace') ?? '').trim().toLowerCase();
    return this.namespaces.find((ns) => ns.prefix === prefix);
  }

  #route(method: string, url: URL, body: unknown, send: (status: number, body: unknown, headers?: Record<string, string>) => void): void {
    const path = url.pathname;
    const q = url.searchParams;

    if (method === 'GET' && path === '/api/business/namespaces') {
      send(200, {
        teamId: 1,
        namespaces: this.namespaces.map((ns) => ({ ...ns, retentionDays: 7, webhookUrl: null, createdAt: 1700000000, emailsThisMonth: 0 })),
      });
      return;
    }

    if (method === 'GET' && path === '/api/business/mail') {
      const ns = this.#namespace(url);
      if (!ns) return send(404, { error: 'Namespace not found on this account.' });
      // Newest first; within one second, the one stored last first.
      let list = [...(this.mail.get(ns.prefix) ?? [])].reverse();
      list.sort((a, b) => b.receivedAt - a.receivedAt);
      const since = q.get('since');
      const until = q.get('until');
      if (since !== null && since !== '' && Number.isFinite(Number(since))) list = list.filter((m) => m.receivedAt >= Number(since));
      if (until !== null && until !== '' && Number.isFinite(Number(until))) list = list.filter((m) => m.receivedAt <= Number(until));
      const to = q.get('to');
      if (this.supportsToFilter && to) {
        const wanted = to.toLowerCase();
        // A `to` stored without an @ is on quickinbox.net, whatever domain the namespace has.
        list = list.filter((m) => m.to === wanted || `${m.to}@${SHARED_DOMAIN}` === wanted);
      }
      const total = list.length;
      const offset = Math.max(0, Math.floor(Number(q.get('offset')) || 0));
      const asked = Math.max(0, Math.floor(Number(q.get('limit')) || 0));
      const size = Math.min(asked || Number.POSITIVE_INFINITY, this.maxPageSize ?? Number.POSITIVE_INFINITY);
      const page = list.slice(offset, Number.isFinite(size) ? offset + size : undefined);
      const messages =
        q.get('view') === 'list'
          ? page.map((m) => ({
              id: m.id,
              to: m.to,
              from: m.from,
              subject: m.subject,
              receivedAt: m.receivedAt,
              text: (m.text || m.html.replace(/<[^>]*>/g, ' ')).slice(0, STORED_PART_LIMIT),
              links: linksOf(m.text, m.html),
              hasHtml: m.html.trim() !== '',
              partial: true,
            }))
          : page.map((m) => this.#public(m));
      send(200, { namespace: ns.prefix, retentionDays: 7, messages, total });
      return;
    }

    const attachmentMatch = path.match(/^\/api\/business\/mail\/([^/]+)\/attachments\/([^/]+)$/);
    if (method === 'GET' && attachmentMatch) {
      const ns = this.#namespace(url);
      if (!ns) return send(404, { error: 'Namespace not found on this account.' });
      const email = (this.mail.get(ns.prefix) ?? []).find((m) => m.id === decodeURIComponent(attachmentMatch[1]!));
      const attachment = email?.attachments?.find((a) => a.id === decodeURIComponent(attachmentMatch[2]!));
      if (!attachment) return send(404, { error: 'Attachment not found.' });
      send(200, attachment.content, {
        'content-type': attachment.contentType,
        'content-disposition': `attachment; filename="${attachment.filename}"`,
      });
      return;
    }

    if (method === 'POST' && path === '/api/business/mail/send') {
      this.#sendMail(body, send);
      return;
    }

    const mailMatch = path.match(/^\/api\/business\/mail\/([^/]+)$/);
    if (mailMatch && mailMatch[1] !== 'send' && mailMatch[1] !== 'stream' && mailMatch[1] !== 'sent') {
      const id = decodeURIComponent(mailMatch[1]!);
      if (method === 'GET') {
        const ns = this.#namespace(url);
        if (!ns) return send(404, { error: 'Namespace not found on this account.' });
        const found = (this.mail.get(ns.prefix) ?? []).find((m) => m.id === id);
        if (!found) return send(404, { error: 'Message not found.' });
        send(200, { namespace: ns.prefix, message: this.#public(found) });
        return;
      }
      if (method === 'DELETE') {
        // Only the namespace's maker or a team Owner/Admin may delete; everyone else gets this 404.
        const ns = this.memberKey ? undefined : this.#namespace(url);
        if (!ns) return send(404, { error: 'Namespace not found on this account/team.' });
        const list = this.mail.get(ns.prefix) ?? [];
        const index = list.findIndex((m) => m.id === id);
        if (index !== -1) list.splice(index, 1);
        send(200, { ok: true, deleted: index !== -1 });
        return;
      }
    }

    if (path.startsWith('/api/business/sms/') && this.namespaceKey) {
      return send(403, { error: "A namespace key can only read its own namespaces' mail." });
    }
    if (method === 'GET' && path === '/api/business/sms/numbers') {
      const newestFirst = [...this.numbers].sort((a, b) => b.created_at - a.created_at);
      send(200, {
        numbers: newestFirst.map((n) => ({
          id: n.id,
          phone_number: n.phone_number,
          package_code: 'lite',
          monthly_quota: 100,
          used_this_period: n.messages.length,
          status: n.status,
          created_at: n.created_at,
          message_count: n.messages.length,
          last_message_at: n.messages.at(-1)?.received_at ?? null,
        })),
        pool: 0,
        packageCredits: 0,
      });
      return;
    }
    const smsMatch = path.match(/^\/api\/business\/sms\/numbers\/(\d+)\/messages$/);
    if (method === 'GET' && smsMatch) {
      const number = this.numbers.find((n) => n.id === Number(smsMatch[1]));
      if (!number) return send(404, { error: 'Number not found on this account.' });
      let messages = [...number.messages].sort((a, b) => b.received_at - a.received_at || b.id - a.id).slice(0, LISTED_MESSAGES);
      const since = q.get('since');
      if (this.supportsSmsSince && since) messages = messages.filter((m) => m.received_at >= Number(since));
      send(200, { number: number.phone_number, messages });
      return;
    }
    const smsDelete = path.match(/^\/api\/business\/sms\/numbers\/(\d+)\/messages\/(\d+)$/);
    if (method === 'DELETE' && smsDelete) {
      const number = this.numbers.find((n) => n.id === Number(smsDelete[1]));
      if (!number) return send(404, { error: 'Number not found on this account.' });
      const index = number.messages.findIndex((m) => m.id === Number(smsDelete[2]));
      if (index === -1) return send(404, { error: 'Message not found.' });
      number.messages.splice(index, 1);
      send(200, { deleted: true });
      return;
    }

    if (path.startsWith('/api/business/authenticators') && this.namespaceKey) {
      return send(403, { error: 'A team-wide key or business session is required.' });
    }
    if (method === 'POST' && path === '/api/business/authenticators/otp') {
      const b = (body ?? {}) as { secret?: string; minSecondsUntilExpire?: number };
      if (!b.secret) return send(400, { error: 'secret is required.' });
      send(200, this.#otp(b.secret, Number(b.minSecondsUntilExpire) || 0));
      return;
    }
    const authMatch = path.match(/^\/api\/business\/authenticators\/(\d+)\/otp$/);
    if (method === 'GET' && authMatch) {
      const secret = this.authenticators.get(Number(authMatch[1]));
      if (!secret) return send(404, { error: 'Authenticator not found on this account.' });
      const period = this.authenticatorPeriods.get(Number(authMatch[1])) ?? 30;
      // As QuickInbox does: never asked to skip ahead by a whole period or more.
      send(200, this.#otp(secret, Math.min(period - 1, Number(q.get('minSecondsUntilExpire')) || 0), period));
      return;
    }

    send(404, { error: 'Not found.' });
  }

  /** POST /api/business/mail/send, with the real API's checks in the same order. */
  #sendMail(body: unknown, send: (status: number, body: unknown, headers?: Record<string, string>) => void): void {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, { error: 'The JSON body must be an object.' });
    const b = body as { from?: unknown; to?: unknown; subject?: unknown; text?: unknown; html?: unknown };
    const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const from = String(b.from ?? '').trim().toLowerCase();
    const to = String(b.to ?? '').trim().toLowerCase();
    const subject = String(b.subject ?? '') || '(no subject)';
    const text = String(b.text ?? '');
    const html = b.html ? String(b.html) : '';
    if (!email.test(from)) {
      return send(400, { error: `"from" must be an address on one of your own namespaces (e.g. yourprefix.anything@${SHARED_DOMAIN}).` });
    }
    if (!email.test(to)) return send(400, { error: '"to" must be a valid email address.' });
    if (!text && !html) return send(400, { error: 'Provide "text" or "html" body content.' });
    if (this.namespaceKey) return send(403, { error: "A namespace key is read-only and can't send email. Use a team key." });
    const fromLocal = from.slice(0, from.indexOf('@'));
    const fromDomain = from.slice(from.indexOf('@') + 1);
    const dot = fromLocal.indexOf('.');
    if (fromDomain === SHARED_DOMAIN && dot < 1) return send(400, { error: `"from" must look like yourprefix.anything@${SHARED_DOMAIN}.` });
    const prefix = dot === -1 ? fromLocal : fromLocal.slice(0, dot);
    const ns = this.namespaces.find((n) => n.prefix === prefix && n.domain === fromDomain);
    if (!ns) return send(404, { error: `"${prefix}" isn't a namespace on this account for ${fromDomain}.` });
    if (ns.status === 'disabled') return send(403, { error: 'This namespace is disabled.' });
    if (this.plan === 'free') {
      if (!to.endsWith(`@${SHARED_DOMAIN}`)) {
        return send(403, {
          error: `On the Free plan, "to" must also be an address on ${SHARED_DOMAIN} (sandbox only). Upgrade to send to real external addresses.`,
          upgradeRequired: true,
        });
      }
      const toLocal = to.slice(0, to.indexOf('@'));
      const toDot = toLocal.indexOf('.');
      const toPrefix = toDot === -1 ? toLocal : toLocal.slice(0, toDot);
      if (toDot < 1 || !this.namespaces.some((n) => n.prefix === toPrefix && n.domain === SHARED_DOMAIN)) {
        return send(403, {
          error: `On the Free plan, "to" must be an address under one of your own namespaces (yourprefix.anything@${SHARED_DOMAIN}). Upgrade to send to other addresses.`,
          upgradeRequired: true,
        });
      }
    }
    if (this.sendsLeft <= 0) {
      return send(429, {
        error: "You've reached the Free plan's monthly sending limit. Sending works again on Jan 1, 2027 (UTC). Upgrade to a paid plan to send more. Receiving email is not affected.",
        sendLimitReached: true,
        upgradeRequired: true,
        used: 100,
        limit: 100,
        resetsAt: '2027-01-01T00:00:00.000Z',
      });
    }
    this.sendsLeft--;
    this.receiveLater(150, to, { from, subject, text, html });
    if (this.sendQueued) return send(202, { ok: true, queued: true, from, to, subject });
    send(200, { ok: true, from, to, subject });
  }

  #otp(secret: string, minSecondsUntilExpire: number, periodSeconds = 30): { code: string; expires: string } {
    const periodMs = periodSeconds * 1000;
    let at = this.now();
    const periodEnd = (Math.floor(at / periodMs) + 1) * periodMs;
    if ((periodEnd - at) / 1000 < minSecondsUntilExpire) at = periodEnd;
    const expires = (Math.floor(at / periodMs) + 1) * periodMs;
    return { code: totp(secret, at, periodSeconds), expires: new Date(expires).toISOString() };
  }

  #public(m: MockEmail): Record<string, unknown> {
    return {
      id: m.id,
      to: m.to,
      from: m.from,
      subject: m.subject,
      text: m.text,
      html: m.html,
      headers: m.headers,
      receivedAt: m.receivedAt,
      spam: { score: 0, verdict: 'clean' },
      ...(m.truncated !== undefined ? { truncated: m.truncated } : {}),
      ...(m.attachments
        ? {
            attachments: m.attachments.map((a) => ({
              id: a.id,
              filename: a.filename,
              contentType: a.contentType,
              size: a.content.length,
              inline: a.inline ?? false,
              contentId: a.contentId ?? null,
            })),
          }
        : {}),
    };
  }
}
