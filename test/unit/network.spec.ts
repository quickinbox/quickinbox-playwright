import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { QuickInbox, type QuickInboxOptions } from '../../src/client.js';
import type { Runtime } from '../../src/context.js';
import { Email } from '../../src/email.js';
import { QuickInboxError } from '../../src/errors.js';
import { HttpClient, isDeadlineError } from '../../src/http.js';
import { monotonicNow } from '../../src/util.js';
import { MockQuickInbox, TEST_KEY } from '../support/mock-server.js';
import { caught, expect, localPart, test, waitChecks } from '../support/setup.js';

const KEY_LIMIT = { error: 'Too many requests with this API key. Please wait a moment and try again.', rateLimited: true };

/** The HTTP layer alone, over `fetchFn`, as a client makes it. */
function bareHttp(fetchFn: typeof fetch, baseUrl = 'https://quickinbox.net'): HttpClient {
  return new HttpClient({ apiKey: TEST_KEY, apiKeySource: 'the apiKey option', baseUrl, requestTimeout: 30_000, fetch: fetchFn, fetchIdentity: fetchFn });
}

/** A client as the fixtures make it, in a test that has `leftMs` left. */
function inTest(mock: MockQuickInbox, leftMs: number, fetchFn?: typeof fetch, random?: () => number, testTimeoutMs?: number): QuickInbox {
  const end = Date.now() + leftMs;
  const runtime: Runtime = { step: (_title, body) => body(), remainingMs: () => end - Date.now(), timeLimit: () => ({ kind: 'test', ms: testTimeoutMs }) };
  return new QuickInbox({ apiKey: TEST_KEY, baseUrl: mock.url, namespace: 'acme7x', pollInterval: 200, timeout: 5000, fetch: fetchFn }, { runtime, random });
}

/** A client with tries of 2 s and 4 s for a call outside a wait, in a test that has `leftMs` left (or outside a test). */
function budgeted(mock: MockQuickInbox, leftMs?: number): QuickInbox {
  const end = Date.now() + (leftMs ?? 0);
  const runtime: Runtime | undefined = leftMs === undefined ? undefined : { step: (_title, body) => body(), remainingMs: () => end - Date.now() };
  return new QuickInbox({ apiKey: TEST_KEY, baseUrl: mock.url, namespace: 'acme7x', requestTimeout: 2000 }, { callBudgetMs: 4000, runtime });
}

/**
 * A client at the default base URL (https://quickinbox.net) whose requests go to the mock, for
 * the messages that differ there (Cloudflare in front of quickinbox.net is QuickInbox's own).
 */
function atDefaultBase(mock: MockQuickInbox, options: QuickInboxOptions = {}): QuickInbox {
  const toMock = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return fetch(url.replace(/^https:\/\/quickinbox\.net(?=\/)/, mock.url), init);
  }) as typeof fetch;
  return new QuickInbox({ apiKey: TEST_KEY, namespace: 'acme7x', pollInterval: 200, timeout: 5000, fetch: toMock, ...options });
}

/** Cloudflare's check meant for web browsers, as it answers an API request it stops. */
function challengePage(status = 403, path = '/api/business/namespaces') {
  return {
    status,
    path,
    body: Buffer.from('<!DOCTYPE html><html><head><title>Just a moment...</title></head></html>'),
    headers: { 'content-type': 'text/html; charset=UTF-8', 'cf-ray': '8f1b2c3d4e5f6a7b-IAD', 'cf-mitigated': 'challenge' },
  };
}

/** Cloudflare's own error page for a QuickInbox it could not reach. */
function cloudflareDown(path = '/api/business/namespaces') {
  return {
    status: 522,
    path,
    body: Buffer.from('<html><body>Connection timed out</body></html>'),
    headers: { 'content-type': 'text/html', 'cf-ray': '8f1b2c3d4e5f6a7c-FRA' },
  };
}

/** setTimeout with the pauses from `fromMs` up to `toMs` cut to 1 ms, for tests of many long pauses. */
function withShortPauses<T>(fromMs: number, toMs: number, body: () => Promise<T>): Promise<T> {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((handler: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) =>
    realSetTimeout(handler, ms !== undefined && ms >= fromMs && ms < toMs ? 1 : ms, ...rest)) as typeof setTimeout;
  return body().finally(() => {
    globalThis.setTimeout = realSetTimeout;
  });
}

/** A fetch that answers every request with HTTP 429 and no Retry-After (QuickInbox itself always sends one). */
function silentLimit(body: string | null, type?: string): typeof fetch {
  return (async () => new Response(body, { status: 429, headers: type ? { 'content-type': type } : {} })) as typeof fetch;
}

test.describe('rate limits', () => {
  test('waits out a rate limit using Retry-After', async ({ client, mock }) => {
    mock.planned.push({ status: 429, body: { error: 'Too many requests.', rateLimited: true, retryAfter: 1 }, headers: { 'retry-after': '1' } });
    const started = Date.now();
    await client().createInbox();
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });

  test('a rate limit on one check does not end a wait', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.planned.push({ status: 429, path: '/api/business/mail', body: { error: 'Too many requests.', rateLimited: true, retryAfter: 300 }, headers: { 'retry-after': '300' } });
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'arrived anyway' });
    expect((await inbox.waitForEmail({ timeout: 3000 })).subject).toBe('arrived anyway');
  });

  test('gives RATE_LIMITED when every check is refused and the asked wait is longer than the time left', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    for (let i = 0; i < 30; i++) {
      mock.planned.push({
        status: 429,
        path: '/api/business/mail',
        body: { error: 'Too many requests with this API key. Please wait a moment and try again.', rateLimited: true, retryAfter: 300 },
        headers: { 'retry-after': '300' },
      });
    }
    const error = await caught(inbox.waitForEmail({ timeout: 2000 }));
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.message).toContain('QuickInbox asked to wait 5 min');
    expect(error.message).toContain('Every request made with this API key counts');
    expect(error.message).toContain('give each CI job its own key');
    // Where to ask for more, and no limit's number (public wording never shows one).
    expect(error.message).toContain('Need more? Email support@quickinbox.net.');
    expect(error.message).not.toMatch(/\d+ a minute/);
  });

  test('the advice for a 429 fits the limit it came from', async ({ client, mock }) => {
    const qi = client();
    await qi.createInbox();
    mock.planned.push({
      status: 429,
      path: '/api/business/namespaces',
      body: { error: 'Too many requests from this address. Please wait a moment and try again.', rateLimited: true, retryAfter: 300 },
      headers: { 'retry-after': '300' },
    });
    const byAddress = await caught(qi.listNamespaces());
    expect(byAddress.message).toContain("every request from this machine's internet address, whichever API key it uses");
    expect(byAddress.message).not.toContain('its own key');
    mock.planned.push({
      status: 429,
      path: '/api/business/mail/send',
      body: { error: "You're sending emails too quickly. Please wait a moment and try again.", rateLimited: true, retryAfter: 300 },
      headers: { 'retry-after': '300' },
    });
    const sending = await caught(qi.sendEmail({ to: 'acme7x.someone@quickinbox.net', subject: 'Hi', text: 'Hello' }));
    expect(sending.code).toBe('RATE_LIMITED');
    expect(sending.message).toContain('how fast the account sends email');
    expect(sending.message).not.toContain('a minute)');
  });

  test('a wait slowed by a 429 keeps checking to its end, and its timeout says what happened', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.planned.push({
      status: 429,
      path: '/api/business/mail',
      body: { error: 'Too many requests with this API key. Please wait a moment and try again.', rateLimited: true, retryAfter: 2 },
      headers: { 'retry-after': '2' },
    });
    mock.deliverLater(3200, 'acme7x', { to: localPart(inbox.address), subject: 'after the pause' });
    // The pause for the 429 is not counted as one check's time, so the wait goes on past it.
    expect((await inbox.waitForEmail({ timeout: 5000 })).subject).toBe('after the pause');
    mock.planned.push({
      status: 429,
      path: '/api/business/mail',
      body: { error: 'Too many requests with this API key. Please wait a moment and try again.', rateLimited: true, retryAfter: 1 },
      headers: { 'retry-after': '1' },
    });
    const error = await caught(inbox.waitForEmail({ timeout: 2500 }));
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toContain('QuickInbox asked to slow down (HTTP 429, too many requests) once, and the checks paused');
    expect(error.message).not.toContain('answered slowly');
    expect(error.details?.rateLimited).toBe(1);
  });

  test('few requests left in the minute: checks are spread out instead of running into the limit', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    // 10 requests left, 50 s before the count starts again: about one check every 5 s.
    mock.rateLimitRemaining = 10;
    mock.rateLimitReset = 50;
    await caught(inbox.waitForEmail({ timeout: 3000 }));
    // At the normal 200 ms pace this would be about 8 checks.
    expect(waitChecks(mock).length).toBeLessThanOrEqual(3);
  });

  test('a "try again in 60 seconds" outside a test is waited out, not refused', async ({ client, mock }) => {
    const qi = client();
    await qi.createInbox();
    mock.planned.push({ status: 429, path: '/api/business/mail/send', body: { ...KEY_LIMIT, retryAfter: 60 }, headers: { 'retry-after': '60' } });
    const controller = new AbortController();
    const sending = qi.sendEmail({ to: 'acme7x.someone@quickinbox.net', subject: 'Hi', text: 'Hello', signal: controller.signal });
    const outcome = await Promise.race([
      sending.then(
        () => 'sent',
        () => 'failed',
      ),
      new Promise((done) => setTimeout(() => done('still waiting'), 1000)),
    ]);
    expect(outcome).toBe('still waiting');
    controller.abort(new Error('the test has seen enough'));
    expect((await caught(sending)).code).toBe('ABORTED');
  });

  test('a Retry-After longer than a call can wait fails at once, and says what the call had left, rounded down', async ({ client, mock }) => {
    mock.planned.push({ status: 429, path: '/api/business/namespaces', body: { ...KEY_LIMIT, retryAfter: 70 }, headers: { 'retry-after': '70' } });
    const started = Date.now();
    const error = await caught(client().listNamespaces());
    expect(Date.now() - started).toBeLessThan(1000);
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.message).toMatch(/QuickInbox asked to wait 70 s, longer than this call had left \(64\.\d s\)/);
  });

  test('a wait that fits but leaves no time to try again is not called "longer than" the time left', async () => {
    // A call's deadline is on the clock that only moves forward (performance.now()).
    const deadline = performance.now() + 3000;
    // Asks for all but 20 ms of the call's time: the wait fits, the try after it would not.
    const stub = (async () =>
      new Response(JSON.stringify({ ...KEY_LIMIT, retryAfter: 1 }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': ((deadline - performance.now() - 20) / 1000).toFixed(3) },
      })) as typeof fetch;
    const error = await caught(bareHttp(stub).request('GET', '/api/business/namespaces', { deadline }));
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.message).toContain('QuickInbox asked to wait 3 s, which would leave this call too little time to try again afterwards.');
    expect(error.message).not.toContain('longer than');
    expect(error.details?.reason).toBe('deadline');
  });

  test('a wait that would leave a try only a few milliseconds more than its least is not started either: timers can fire late', async () => {
    const deadline = performance.now() + 3000;
    let calls = 0;
    // Leaves 60 ms after the wait: more than the least a try needs (50 ms), but a timer can fire that late.
    const stub = (async () => {
      calls++;
      return new Response(JSON.stringify({ ...KEY_LIMIT, retryAfter: 1 }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': ((deadline - performance.now() - 60) / 1000).toFixed(3) },
      });
    }) as typeof fetch;
    const started = performance.now();
    const error = await caught(bareHttp(stub).request('GET', '/api/business/namespaces', { deadline }));
    expect(performance.now() - started).toBeLessThan(1000);
    expect(calls).toBe(1);
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.message).toContain('which would leave this call too little time to try again afterwards.');
    expect(isDeadlineError(error)).toBe(false);
  });

  test('a call refused again and again stops after 20 waits, and says how long each was', async () => {
    // The pauses (2 s or more each) pass at once.
    const silent = await withShortPauses(1500, 3000, () =>
      caught(bareHttp(silentLimit(JSON.stringify(KEY_LIMIT), 'application/json')).request('GET', '/api/business/namespaces', { retry: true })),
    );
    expect(silent.code).toBe('RATE_LIMITED');
    expect(silent.message).toContain('Still refused after waiting 20 times (about 2 s each: the answer did not say how long to wait).');
    expect(silent.message).toContain('Need more? Email support@quickinbox.net.');
    expect(silent.details?.reason).toBe('cap');
    const asked = (async () =>
      new Response(JSON.stringify({ ...KEY_LIMIT, retryAfter: 2 }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '2' } })) as typeof fetch;
    const waited = await withShortPauses(1500, 3000, () => caught(bareHttp(asked).request('GET', '/api/business/namespaces', { retry: true })));
    expect(waited.message).toContain('Still refused after waiting 20 times as asked.');
  });

  test("a Retry-After date is measured against the answer's own Date, so a clock that is off does not change the wait", async ({ mock }) => {
    // The answer's clock is an hour behind this machine's, and it asks to wait 5 minutes by its clock.
    const answerNow = Date.now() - 3_600_000;
    const stub = (async () =>
      new Response(JSON.stringify(KEY_LIMIT), {
        status: 429,
        headers: { 'content-type': 'application/json', date: new Date(answerNow).toUTCString(), 'retry-after': new Date(answerNow + 300_000).toUTCString() },
      })) as typeof fetch;
    const error = await caught(inTest(mock, 2500, stub).listNamespaces());
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.message).toContain('QuickInbox asked to wait 5 min, longer than this call had left');
    expect(Number(error.details?.retryAfterMs)).toBe(300_000);
    // A date already past asks for no wait at all: the shortest pause is used.
    const past = (async () =>
      new Response(JSON.stringify(KEY_LIMIT), {
        status: 429,
        headers: { 'content-type': 'application/json', date: new Date(answerNow).toUTCString(), 'retry-after': new Date(answerNow - 60_000).toUTCString() },
      })) as typeof fetch;
    const soon = await caught(inTest(mock, 1800, past).listNamespaces());
    expect(soon.code).toBe('RATE_LIMITED');
    expect(Number(soon.details?.retryAfterMs)).toBe(500);
  });

  test('after waiting out a rate limit, a call that may be repeated gets only what is left of its time', async ({ mock }) => {
    // 4 s for the call, with tries of 2 s: QuickInbox asks to wait 3 s, and the answer after that is slow.
    mock.planned.push(
      { status: 429, path: '/api/business/namespaces', body: { ...KEY_LIMIT, retryAfter: 3 }, headers: { 'retry-after': '3' } },
      { status: 200, path: '/api/business/namespaces', delayMs: 10_000, body: { namespaces: [] } },
    );
    const started = Date.now();
    const error = await caught(budgeted(mock).listNamespaces());
    const took = Date.now() - started;
    expect(error.code).toBe('NETWORK_ERROR');
    // The try after the wait had what was left of the 4 s, not 2 s: the call ended in its 4 s.
    expect(took).toBeGreaterThanOrEqual(3800);
    expect(took).toBeLessThan(4600);
    expect(mock.requests.filter((r) => r.path === '/api/business/namespaces')).toHaveLength(2);
  });

  test("in a test whose own timeout comes after the call's time, the try after a rate-limit pause still ends within the call's time", async ({ mock }) => {
    mock.planned.push(
      { status: 429, path: '/api/business/namespaces', body: { ...KEY_LIMIT, retryAfter: 3 }, headers: { 'retry-after': '3' } },
      { status: 200, path: '/api/business/namespaces', delayMs: 10_000, body: { namespaces: [] } },
    );
    // 6 s left in the test: it may use 4.5 s of them, more than the call's own 4 s.
    const started = Date.now();
    const error = await caught(budgeted(mock, 6000).listNamespaces());
    const took = Date.now() - started;
    expect(error.code).toBe('NETWORK_ERROR');
    expect(took).toBeGreaterThanOrEqual(3800);
    expect(took).toBeLessThan(4400);
  });

  test("when the test's own timeout comes before the call's time, it ends the try after a rate-limit pause as the test's timeout", async ({ mock }) => {
    mock.planned.push(
      { status: 429, path: '/api/business/namespaces', body: { ...KEY_LIMIT, retryAfter: 2 }, headers: { 'retry-after': '2' } },
      { status: 200, path: '/api/business/namespaces', delayMs: 10_000, body: { namespaces: [] } },
    );
    // 5.2 s left in the test: it may use 3.7 s of them, less than the call's own 4 s.
    const started = Date.now();
    const error = await caught(budgeted(mock, 5200).listNamespaces());
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toContain("and the test's own timeout was near");
    expect(Date.now() - started).toBeLessThan(3950);
  });

  test("inside a wait, the try after a rate-limit pause gets the wait's own time, not the call's", async ({ mock }) => {
    const http = new HttpClient({
      apiKey: TEST_KEY,
      apiKeySource: 'the apiKey option',
      baseUrl: mock.url,
      requestTimeout: 2000,
      fetch,
      fetchIdentity: fetch,
      callBudgetMs: 2000,
    });
    // The call's own time (about 4 s) is nearly used up by the 3 s pause; the answer after it takes
    // longer than that rest, yet well within the try (2 s) and the wait (10 s).
    mock.planned.push(
      { status: 429, path: '/api/business/namespaces', body: { ...KEY_LIMIT, retryAfter: 3 }, headers: { 'retry-after': '3' } },
      { status: 200, path: '/api/business/namespaces', delayMs: 1500, body: { namespaces: [] } },
    );
    const response = await http.request('GET', '/api/business/namespaces', { retry: true, deadline: monotonicNow() + 10_000 });
    expect(response.status).toBe(200);
    expect(mock.requests.filter((r) => r.path === '/api/business/namespaces')).toHaveLength(2);
  });

  test('a 429 that does not say how long to wait is not said to have asked, and a time left under 1 s is not rounded to 100 ms', async ({ mock }) => {
    // 2.5 s left in the test: a call may use 1 s of it, less than the short wait (2 s) used when none is given.
    const error = await caught(inTest(mock, 2500, silentLimit(JSON.stringify(KEY_LIMIT), 'application/json')).listNamespaces());
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.message).toContain('QuickInbox did not say how long to wait, and this call had too little time left to wait and try again (');
    expect(error.message).not.toContain('asked to wait');
    expect(error.details?.retryAfterGiven).toBe(false);
    const left = Number(/try again \((\d+) ms\)/.exec(error.message)?.[1]);
    expect(left).toBeGreaterThan(900);
    expect(left).toBeLessThan(1000);
  });

  test("a used-up sending allowance fails at once with QuickInbox's own words", async ({ client, mock }) => {
    mock.sendsLeft = 0;
    const qi = client();
    const inbox = await qi.createInbox();
    const started = Date.now();
    const error = await caught(qi.sendEmail({ to: inbox.address, subject: 'x', text: 'y' }));
    // Not the generic Retry-After of 60 s: waiting can't bring a monthly allowance back.
    expect(Date.now() - started).toBeLessThan(1500);
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.message).toContain("monthly sending limit");
    expect(error.details?.reason).toBe('allowance');
    // Where to ask for more, unless QuickInbox's own words already say it.
    expect(error.message).toMatch(/Receiving email is not affected\. Need more\? Email support@quickinbox\.net\.$/);
    const renewal =
      "You've used all the Email Send messages included in your plan for this period. Sending works again once your plan's renewal is paid. " +
      'Please check your payment method on the Plans & Billing page, or contact support@quickinbox.net.';
    mock.planned.push({ status: 429, path: '/api/business/mail/send', body: { error: renewal, sendLimitReached: true, renewalPending: true } });
    const unpaid = await caught(qi.sendEmail({ to: inbox.address, subject: 'x', text: 'y' }));
    expect(unpaid.message).toBe(`QuickInbox refused POST /api/business/mail/send: ${renewal}`);
  });

  test("a new account's hourly sending limit says what it is, in QuickInbox's own words", async ({ client, mock }) => {
    const said =
      'New accounts can send a limited number of emails an hour during their first week. Please try again a little later, ' +
      'or contact support@quickinbox.net if you need to send more.';
    mock.planned.push({ status: 429, path: '/api/business/mail/send', body: { error: said, rateLimited: true, newAccountLimit: true, retryAfter: 600 }, headers: { 'retry-after': '600' } });
    const error = await caught(client().sendEmail({ to: 'acme7x.someone@quickinbox.net', subject: 'Hi', text: 'Hello' }));
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.message).toContain(`QuickInbox rate limit reached (POST /api/business/mail/send: ${said.slice(0, -1)}).`);
    expect(error.message).toContain('QuickInbox asked to wait 10 min, longer than this call had left');
    expect(error.message).toContain('This limit is on how much a new account may send in an hour: send fewer emails, or try again later.');
    // Its own words already say where to ask for more.
    expect(error.message).not.toContain('Need more?');
  });

  test("a wait slowed by 429 pages that are not QuickInbox's says so, without advice about QuickInbox's limits", async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.planned.push({ status: 429, path: '/api/business/mail', body: Buffer.from('<html>Slow down</html>'), headers: { 'content-type': 'text/html', 'retry-after': '1' } });
    const error = await caught(inbox.waitForEmail({ timeout: 2500 }));
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toContain('An answer that did not come from the QuickInbox API asked to slow down (HTTP 429, too many requests) once, and the checks paused 1');
    expect(error.message).toContain('Is the base URL right (normally https://quickinbox.net), or is a proxy answering in its place?');
    expect(error.message).not.toMatch(/QuickInbox asked to slow down|Need more\?|own key/);
    expect(error.details).toMatchObject({ rateLimited: 1, foreignRateLimited: 1 });
  });
});

test.describe('network trouble', () => {
  test('retries a server error and a dropped connection', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.planned.push({ status: 503, path: '/api/business/mail', body: { error: 'Namespace mail storage is unavailable. Retry shortly.' } });
    mock.planned.push({ status: 0, path: '/api/business/mail', drop: true });
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'made it' });
    expect((await inbox.waitForEmail()).subject).toBe('made it');
  });

  test('a lasting server error is SERVER_ERROR with the server message', async ({ client, mock }) => {
    mock.planned.push(...[1, 2, 3].map(() => ({ status: 500, body: { error: 'Boom.' } })));
    const error = await caught(client().createInbox());
    expect(error.code).toBe('SERVER_ERROR');
    expect(error.message).toContain('QuickInbox had a problem on its side (GET /api/business/namespaces: HTTP 500, Boom). Please try again shortly');
    // Its own full stop is left out inside the brackets.
    expect(error.message).not.toContain('.).');
  });

  test('a requestTimeout longer than a call outside a wait may take still leaves room for its retries', async ({ client, mock }) => {
    // Longer than the minute or so such a call may take: its time grows to fit one whole try and its retries.
    mock.planned.push({ status: 0, path: '/api/business/namespaces', drop: true }, { status: 503, path: '/api/business/namespaces', body: { error: 'Try again.' } });
    expect(await client({ requestTimeout: 70_000 }).listNamespaces()).toHaveLength(1);
    expect(mock.requests.filter((r) => r.path === '/api/business/namespaces')).toHaveLength(3);
  });

  test('a slow answer is a NETWORK_ERROR naming the time limit', async ({ client, mock }) => {
    mock.latencyMs = 1500;
    const error = await caught(client({ requestTimeout: 300 }).listNamespaces());
    expect(error.code).toBe('NETWORK_ERROR');
    expect(error.message).toContain('no answer within 300 ms');
  });

  test('a slow API never makes a wait run past its own timeout', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.latencyMs = 3000;
    const started = Date.now();
    const error = await caught(inbox.waitForEmail({ timeout: 1000 }));
    const took = Date.now() - started;
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toContain('QuickInbox answered slowly');
    expect(error.details?.slowAnswer).toBe(true);
    expect(took).toBeGreaterThanOrEqual(900);
    expect(took).toBeLessThan(1600);
  });

  test('an unreachable QuickInbox is a NETWORK_ERROR that names the address it tried', async ({ client, mock }) => {
    const url = mock.url;
    await mock.stop();
    const error = await caught(client({ baseUrl: url }).listNamespaces());
    expect(error.code).toBe('NETWORK_ERROR');
    expect(error.message).toContain(`Could not reach QuickInbox at ${url} (set by the baseUrl option)`);
    expect(error.message).toContain('ECONNREFUSED');
  });
});

test.describe('answers that did not come from the API', () => {
  test('an error page that is not JSON is not blamed on the key, and says what answered', async ({ client, mock }) => {
    const qi = client();
    mock.planned.push({
      status: 403,
      path: '/api/business/authenticators/otp',
      body: Buffer.from('<html><body>Access denied by your company proxy</body></html>'),
      headers: { 'content-type': 'text/html' },
    });
    const error = await caught(qi.getTotpCode('JBSWY3DPEHPK3PXP', { minSecondsLeft: 0 }));
    expect(error.code).toBe('FORBIDDEN');
    expect(error.details?.notJson).toBe(true);
    expect(error.message).toContain(`POST /api/business/authenticators/otp got HTTP 403 and text/html instead of JSON at ${mock.url}`);
    expect(error.message).toContain('so the answer did not come from the QuickInbox API.');
    expect(error.message).toContain('or is a proxy answering in its place?');
    expect(error.message).toContain('The answer starts: "<html><body>Access denied by your company proxy</body></html>"');
    expect(error.message).not.toContain('team-wide API key');

    mock.planned.push({ status: 404, path: '/api/business/namespaces', body: Buffer.from('<!doctype html><h1>Page not found</h1>'), headers: { 'content-type': 'text/html' } });
    const notFound = await caught(client().createInbox());
    expect(notFound.code).toBe('NOT_FOUND');
    expect(notFound.message).toContain('Is the base URL right');
  });

  test('an empty 4xx answer did not come from the API either: it is not blamed on the key or the email', async ({ client, mock }) => {
    const qi = client();
    mock.planned.push({ status: 401, path: '/api/business/namespaces' });
    const key = await caught(qi.listNamespaces());
    expect(key.code).toBe('INVALID_API_KEY');
    expect(key.message).toContain('got HTTP 401 and an empty answer instead of JSON');
    expect(key.message).toContain('or is a proxy answering in its place?');
    expect(key.message).not.toContain('keys start with');
    expect(key.message).not.toContain('The answer starts');
    expect(key.details).toMatchObject({ notJson: true, empty: true });

    // A delete's "not there" counts only when QuickInbox says it: a proxy's 404 page is an error.
    const inbox = await qi.createInbox();
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'to delete' });
    const [email] = await inbox.getEmails();
    mock.planned.push({ status: 404, method: 'DELETE', body: Buffer.from('<html><body>Not here</body></html>'), headers: { 'content-type': 'text/html' } });
    const gone = await caught(qi.deleteEmail(email!.id));
    expect(gone.code).toBe('NOT_FOUND');
    expect(gone.details?.notJson).toBe(true);
    expect(gone.message).toContain('got HTTP 404 and text/html instead of JSON');
    expect(gone.message).not.toContain('Only the person who made the namespace');
  });

  test("an empty 404 is not QuickInbox's \"not found\": a wait that loads an email, and an SMS delete, fail with it", async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const email = mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'listed, then a proxy says 404' });
    mock.planned.push({ status: 404, path: `/api/business/mail/${email.id}` });
    // Not "deleted between the list and the load": the wait ends with the error at once.
    const started = Date.now();
    const error = await caught(inbox.waitForEmail({ timeout: 4000 }));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(error.code).toBe('NOT_FOUND');
    expect(error.details).toMatchObject({ notJson: true, empty: true });

    mock.addNumber('+15550000010');
    const phone = await client().sms.getPhone();
    mock.planned.push({ status: 404, method: 'DELETE' });
    const deleted = await caught(phone.deleteMessage(42));
    expect(deleted.code).toBe('NOT_FOUND');
    expect(deleted.details).toMatchObject({ notJson: true, empty: true });
    expect(deleted.message).toContain('got HTTP 404 and an empty answer instead of JSON');
    expect(deleted.message).not.toMatch(/already gone|could not delete text message/);
  });

  test('a server error or rate-limit page that is not JSON says it did not come from the API, and is not called a QuickInbox limit', async ({ client, mock }) => {
    const page = Buffer.from('<html><body><h1>502 Bad Gateway</h1></body></html>');
    for (let i = 0; i < 3; i++) mock.planned.push({ status: 502, path: '/api/business/namespaces', body: page, headers: { 'content-type': 'text/html; charset=utf-8' } });
    const error = await caught(client().listNamespaces());
    expect(error.code).toBe('SERVER_ERROR');
    expect(error.status).toBe(502);
    expect(error.message).toContain(`GET /api/business/namespaces got HTTP 502 and text/html instead of JSON at ${mock.url}`);
    expect(error.message).toContain('so the answer did not come from the QuickInbox API.');
    expect(error.message).toContain('or is a proxy answering in its place?');
    expect(error.message).toContain('The answer starts: "<html><body><h1>502 Bad Gateway</h1></body></html>"');
    expect(error.message).not.toContain('had a problem on its side');
    expect(error.details).toMatchObject({ notJson: true, contentType: 'text/html' });

    mock.planned.push({ status: 429, path: '/api/business/namespaces', body: Buffer.from('<html>Slow down</html>'), headers: { 'content-type': 'text/html', 'retry-after': '300' } });
    const limited = await caught(client().listNamespaces());
    expect(limited.code).toBe('RATE_LIMITED');
    expect(limited.message).toContain('got HTTP 429 (too many requests) and text/html instead of JSON');
    expect(limited.message).toContain('The answer asked to wait 5 min, longer than this call had left');
    expect(limited.message).not.toMatch(/QuickInbox rate limit|QuickInbox asked|Need more\?|own key/);
    expect(limited.details).toMatchObject({ notJson: true, contentType: 'text/html' });
  });

  test('an empty server error or rate-limit answer did not come from the API either', async ({ client, mock }) => {
    for (let i = 0; i < 3; i++) mock.planned.push({ status: 503, path: '/api/business/namespaces' });
    const error = await caught(client().listNamespaces());
    expect(error.code).toBe('SERVER_ERROR');
    expect(error.message).toContain('got HTTP 503 and an empty answer instead of JSON');
    expect(error.message).not.toContain('had a problem on its side');
    expect(error.details).toMatchObject({ notJson: true, empty: true });

    // 2.5 s left in the test: a call may use 1 s of it, less than the short wait (2 s) used when none is given.
    const limited = await caught(inTest(mock, 2500, silentLimit(null)).listNamespaces());
    expect(limited.code).toBe('RATE_LIMITED');
    expect(limited.message).toContain('got HTTP 429 (too many requests) and an empty answer instead of JSON');
    expect(limited.message).toContain('The answer did not say how long to wait');
    expect(limited.details).toMatchObject({ notJson: true, empty: true, retryAfterGiven: false });
  });

  test("a page from Cloudflare's network in front of quickinbox.net says so, with its Ray ID, and a check meant for browsers says a test can't pass it", async ({ mock }) => {
    const qi = atDefaultBase(mock);
    mock.planned.push(challengePage());
    const challenged = await caught(qi.listNamespaces());
    expect(challenged.code).toBe('FORBIDDEN');
    expect(challenged.message).toContain(
      'GET /api/business/namespaces got HTTP 403 and text/html instead of JSON at https://quickinbox.net, so the answer did not come from the QuickInbox API.',
    );
    expect(challenged.message).toContain(
      "Cloudflare, in front of quickinbox.net, stopped the request with a check meant for web browsers (Ray ID 8f1b2c3d4e5f6a7b-IAD), which a test can't pass.",
    );
    expect(challenged.message).toContain('Email support@quickinbox.net with the Ray ID so QuickInbox can let these requests through.');
    expect(challenged.message).not.toContain('proxy');
    expect(challenged.details).toMatchObject({ notJson: true, rayId: '8f1b2c3d4e5f6a7b-IAD', challenged: true });

    for (let i = 0; i < 3; i++) mock.planned.push(cloudflareDown());
    const down = await caught(qi.listNamespaces());
    expect(down.code).toBe('SERVER_ERROR');
    expect(down.message).toContain("It came from Cloudflare's network in front of quickinbox.net (Ray ID 8f1b2c3d4e5f6a7c-FRA).");
    expect(down.message).toContain('QuickInbox may be out of reach for a moment: try again shortly, and if it keeps happening, email support@quickinbox.net with the Ray ID.');
    expect(down.details).toMatchObject({ notJson: true, rayId: '8f1b2c3d4e5f6a7c-FRA' });
    expect(down.details?.challenged).toBeUndefined();

    mock.planned.push({ status: 429, path: '/api/business/namespaces', body: Buffer.from('<html>error 1015</html>'), headers: { 'content-type': 'text/html', 'cf-ray': '8f1b2c3d4e5f6a7d-AMS', 'retry-after': '300' } });
    const limited = await caught(qi.listNamespaces());
    expect(limited.code).toBe('RATE_LIMITED');
    expect(limited.message).toContain("It came from Cloudflare's network in front of quickinbox.net (Ray ID 8f1b2c3d4e5f6a7d-AMS). Wait a little and try again");

    // A send. Cloudflare's check never passed it on; its error page can't tell, so it says to check
    // before trying again (not "try again shortly").
    const send = () => caught(qi.sendEmail({ to: 'acme7x.someone@quickinbox.net', subject: 'Hi', text: 'Hello' }));
    mock.planned.push(challengePage(503, '/api/business/mail/send'));
    const stopped = await send();
    expect(stopped.code).toBe('SERVER_ERROR');
    expect(stopped.message).toContain("stopped the request with a check meant for web browsers (Ray ID 8f1b2c3d4e5f6a7b-IAD), which a test can't pass.");
    expect(stopped.message).not.toContain('may still have gone through');
    expect(stopped.details?.challenged).toBe(true);
    expect(stopped.details?.mayHaveGoneThrough).toBeUndefined();
    mock.planned.push(cloudflareDown('/api/business/mail/send'));
    const lost = await send();
    expect(lost.message).toContain("It came from Cloudflare's network in front of quickinbox.net (Ray ID 8f1b2c3d4e5f6a7c-FRA). QuickInbox may be out of reach for a moment. If it keeps happening, email support@quickinbox.net with the Ray ID.");
    expect(lost.message).toContain('The request may still have gone through');
    expect(lost.message).not.toContain('try again shortly');
    expect(lost.details?.mayHaveGoneThrough).toBe(true);
    expect(mock.requests.filter((r) => r.path === '/api/business/mail/send')).toHaveLength(2);
  });

  test("at a base URL that isn't QuickInbox's, Cloudflare's pages are not QuickInbox's either: the base URL is asked about", async ({ client, mock }) => {
    mock.planned.push(challengePage());
    const challenged = await caught(client().listNamespaces());
    expect(challenged.code).toBe('FORBIDDEN');
    expect(challenged.message).toContain(
      `GET /api/business/namespaces got HTTP 403 and text/html instead of JSON at ${mock.url} (set by the baseUrl option), so the answer did not come from the QuickInbox API. ` +
        'Is the base URL right (normally https://quickinbox.net), or is a proxy answering in its place?',
    );
    expect(challenged.message).not.toMatch(/Cloudflare|Ray ID|support@/);
    // The details still say what it was.
    expect(challenged.details).toMatchObject({ notJson: true, rayId: '8f1b2c3d4e5f6a7b-IAD', challenged: true });
    for (let i = 0; i < 3; i++) mock.planned.push(cloudflareDown());
    const down = await caught(client().listNamespaces());
    expect(down.message).toContain('Is the base URL right (normally https://quickinbox.net), or is a proxy answering in its place?');
    expect(down.message).not.toMatch(/Cloudflare|Ray ID|support@/);

    // Another quickinbox.net address is QuickInbox's own, Cloudflare and all.
    const stub = (async () => new Response(challengePage().body, { status: 403, headers: challengePage().headers })) as typeof fetch;
    const ours = await caught(bareHttp(stub, 'https://business.quickinbox.net').request('GET', '/api/business/namespaces', { retry: true }));
    expect(ours.message).toContain("Cloudflare, in front of business.quickinbox.net, stopped the request with a check meant for web browsers");
  });

  test("with the default base URL, a page without Cloudflare's Ray ID came from something in between", async () => {
    const stub = (async () => new Response('<html>Blocked by policy</html>', { status: 403, headers: { 'content-type': 'text/html' } })) as typeof fetch;
    const error = await caught(new QuickInbox({ apiKey: TEST_KEY, namespace: 'acme7x', fetch: stub }).listNamespaces());
    expect(error.code).toBe('FORBIDDEN');
    expect(error.message).toContain('GET /api/business/namespaces got HTTP 403 and text/html instead of JSON at https://quickinbox.net, so the answer did not come from the QuickInbox API.');
    expect(error.message).toContain(
      'Something between this machine and QuickInbox, such as a proxy or a firewall, most likely sent it: check the proxy settings, such as HTTPS_PROXY, or ask for quickinbox.net to be let through.',
    );
    expect(error.message).not.toContain('Is the base URL right');
  });

  test('a JSON answer that is not an object says what it was, and an empty one says it was empty', async ({ client, mock }) => {
    mock.planned.push({ status: 200, path: '/api/business/namespaces', body: Buffer.from('"ok"'), headers: { 'content-type': 'application/json' } });
    const error = await caught(client().listNamespaces());
    expect(error.code).toBe('SERVER_ERROR');
    expect(error.message).toContain('got HTTP 200 and a JSON string instead of a JSON object');
    expect(error.message).not.toContain('application/json instead of JSON');

    // Marked as JSON, but it isn't: the message says so, and doesn't call JSON "instead of JSON".
    mock.planned.push({ status: 200, path: '/api/business/namespaces', body: Buffer.from('{"namespaces": ['), headers: { 'content-type': 'Application/JSON; charset=utf-8' } });
    const broken = await caught(client().listNamespaces());
    expect(broken.code).toBe('SERVER_ERROR');
    expect(broken.message).toContain("got HTTP 200 and an answer marked application/json that isn't valid JSON");
    expect(broken.message).not.toContain('instead of JSON');
    expect(broken.details).toMatchObject({ notJson: true, contentType: 'application/json' });
    mock.planned.push({ status: 400, path: '/api/business/namespaces', body: Buffer.from('oops'), headers: { 'content-type': 'application/problem+json' } });
    const problem = await caught(client().listNamespaces());
    expect(problem.code).toBe('BAD_REQUEST');
    expect(problem.message).toContain("got HTTP 400 and an answer marked application/problem+json that isn't valid JSON");
    mock.planned.push({ status: 200, path: '/api/business/namespaces', body: Buffer.from('oops'), headers: { 'content-type': 'text/plain' } });
    expect((await caught(client().listNamespaces())).message).toContain('got HTTP 200 and text/plain instead of JSON');

    mock.planned.push({ status: 200, path: '/api/business/namespaces' });
    const empty = await caught(client().listNamespaces());
    expect(empty.code).toBe('SERVER_ERROR');
    expect(empty.message).toContain(`GET /api/business/namespaces got HTTP 200 and an empty answer instead of JSON at ${mock.url}`);
    expect(empty.message).toContain('so the answer did not come from the QuickInbox API.');
    expect(empty.message).not.toContain('undefined');
    expect(empty.details).toMatchObject({ notJson: true, empty: true });
    expect(empty.details?.mayHaveGoneThrough).toBeUndefined();
  });

  test("an empty or odd 2xx answer is not taken for QuickInbox's: a send may have gone through, and a read or a delete says what came", async ({ client, mock }) => {
    const qi = client();
    const inbox = await qi.createInbox();
    const send = () => caught(qi.sendEmail({ to: inbox.address, subject: 'Hi', text: 'Hello' }));
    for (const status of [200, 202, 204]) {
      mock.planned.push({ status, path: '/api/business/mail/send' });
      const empty = await send();
      expect(empty.code).toBe('SERVER_ERROR');
      expect(empty.message).toContain(`POST /api/business/mail/send got HTTP ${status} and an empty answer instead of JSON`);
      expect(empty.message).toContain('The request may still have gone through');
      expect(empty.details).toMatchObject({ notJson: true, empty: true, mayHaveGoneThrough: true });
    }
    mock.planned.push({ status: 200, path: '/api/business/mail/send', body: [] });
    const array = await send();
    expect(array.message).toContain('POST /api/business/mail/send got HTTP 200 and a JSON array instead of a JSON object');
    expect(array.details).toMatchObject({ notJson: true, mayHaveGoneThrough: true });
    // QuickInbox's answer to a send always says "ok": true.
    mock.planned.push({ status: 200, path: '/api/business/mail/send', body: {} });
    const object = await send();
    expect(object.code).toBe('SERVER_ERROR');
    expect(object.message).toContain(`POST /api/business/mail/send got an answer at ${mock.url} (set by the baseUrl option) without the "ok": true QuickInbox sends: {}.`);
    expect(object.message).toContain('The request may still have gone through');
    expect(object.details).toMatchObject({ notJson: true, mayHaveGoneThrough: true, response: {} });
    // None of them was tried again.
    expect(mock.requests.filter((r) => r.path === '/api/business/mail/send')).toHaveLength(5);

    mock.planned.push({ status: 200, path: '/api/business/mail' });
    const read = await caught(inbox.getEmails());
    expect(read.code).toBe('SERVER_ERROR');
    expect(read.message).toContain('GET /api/business/mail got HTTP 200 and an empty answer instead of JSON');
    expect(read.details).toMatchObject({ notJson: true, empty: true });
    expect(read.details?.mayHaveGoneThrough).toBeUndefined();

    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'to delete' });
    const [email] = await inbox.getEmails();
    mock.planned.push({ status: 204, method: 'DELETE' });
    const deleted = await caught(qi.deleteEmail(email!.id));
    expect(deleted.message).toContain('got HTTP 204 and an empty answer instead of JSON');
    expect(deleted.details?.mayHaveGoneThrough).toBeUndefined();
    // QuickInbox's answer to a delete always says whether it deleted something.
    mock.planned.push({ status: 200, method: 'DELETE', body: { ok: true } });
    const noField = await caught(qi.deleteEmail(email!.id));
    expect(noField.code).toBe('SERVER_ERROR');
    expect(noField.message).toContain('DELETE /api/business/mail/:id got an answer');
    expect(noField.message).toContain('without the "deleted" field QuickInbox sends: {"ok":true}.');
    // An SMS delete answers {"deleted": true}.
    mock.addNumber('+15550000011');
    const phone = await client().sms.getPhone();
    mock.planned.push({ status: 200, method: 'DELETE', body: { ok: true } });
    const sms = await caught(phone.deleteMessage(7));
    expect(sms.code).toBe('SERVER_ERROR');
    expect(sms.message).toContain('without the "deleted": true QuickInbox sends: {"ok":true}.');
  });

  test("JSON without the \"error\" text QuickInbox sends is not taken for QuickInbox's, at any status", async ({ client, mock }) => {
    mock.planned.push({ status: 401, path: '/api/business/namespaces', body: { message: 'Unauthorized' } });
    const key = await caught(client().listNamespaces());
    expect(key.code).toBe('INVALID_API_KEY');
    expect(key.message).toContain('GET /api/business/namespaces got HTTP 401 and a JSON object without the "error" text QuickInbox sends');
    expect(key.message).toContain('or is a proxy answering in its place?');
    expect(key.message).not.toContain('keys start with');
    expect(key.details).toMatchObject({ notJson: true, response: { message: 'Unauthorized' } });

    for (let i = 0; i < 3; i++) mock.planned.push({ status: 500, path: '/api/business/namespaces', body: { message: 'Internal error' } });
    const server = await caught(client().listNamespaces());
    expect(server.code).toBe('SERVER_ERROR');
    expect(server.message).toContain('got HTTP 500 and a JSON object without the "error" text QuickInbox sends');
    expect(server.message).not.toContain('had a problem on its side');
    expect(server.details?.notJson).toBe(true);

    // A send answered so may have gone through; QuickInbox's own 5xx says it was not sent.
    mock.planned.push({ status: 502, path: '/api/business/mail/send', body: { message: 'Bad gateway' } });
    const sent = await caught(client().sendEmail({ to: 'acme7x.someone@quickinbox.net', subject: 'Hi', text: 'Hello' }));
    expect(sent.details).toMatchObject({ notJson: true, mayHaveGoneThrough: true });
    expect(sent.message).toContain('The request may still have gone through');

    // An "error" that isn't a text is not QuickInbox's either.
    mock.planned.push({ status: 400, path: '/api/business/namespaces', body: { error: { code: 42 } } });
    const odd = await caught(client().listNamespaces());
    expect(odd.code).toBe('BAD_REQUEST');
    expect(odd.details?.notJson).toBe(true);
  });

  test("an answer with no content type says so, and a page that isn't QuickInbox's never moves QuickInbox's clock", async ({ client, mock }) => {
    mock.planned.push({ status: 403, path: '/api/business/namespaces', body: Buffer.from('blocked') });
    const error = await caught(client().listNamespaces());
    expect(error.code).toBe('FORBIDDEN');
    expect(error.message).toContain('got HTTP 403 and an answer with no content type instead of JSON');
    expect(error.details).toMatchObject({ notJson: true });
    expect(error.details).not.toHaveProperty('contentType');

    // QuickInbox's clock is 5 minutes ahead; a proxy's page in between says an hour behind.
    const ahead = 5 * 60_000;
    let answers = 0;
    const stub = (async () => {
      answers++;
      if (answers === 2) {
        return new Response('<html>proxy</html>', { status: 403, headers: { 'content-type': 'text/html', date: new Date(Date.now() - 3_600_000).toUTCString() } });
      }
      return new Response(JSON.stringify({ namespaces: [] }), { status: 200, headers: { 'content-type': 'application/json', date: new Date(Date.now() + ahead).toUTCString() } });
    }) as typeof fetch;
    const http = bareHttp(stub);
    await http.request('GET', '/api/business/namespaces', { retry: true });
    const before = http.clockOffsetMs;
    expect(Math.abs(before - ahead)).toBeLessThan(1500);
    expect((await caught(http.request('GET', '/api/business/namespaces', { retry: true }))).code).toBe('FORBIDDEN');
    expect(http.clockOffsetMs).toBe(before);
    await http.request('GET', '/api/business/namespaces', { retry: true });
    expect(Math.abs(http.clockOffsetMs - ahead)).toBeLessThan(1500);
  });

  test("a 2xx answer without what the call needs never moves QuickInbox's clock either", async () => {
    // QuickInbox's clock is 5 minutes ahead; a JSON answer in between, without the list, says an hour behind.
    const ahead = 5 * 60_000;
    let answers = 0;
    const stub = (async () => {
      answers++;
      const odd = answers === 2;
      return new Response(JSON.stringify(odd ? { status: 'blocked' } : { namespaces: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json', date: new Date(Date.now() + (odd ? -3_600_000 : ahead)).toUTCString() },
      });
    }) as typeof fetch;
    const qi = new QuickInbox({ apiKey: TEST_KEY, namespace: 'acme7x', fetch: stub });
    // Clock readings are kept per fetch function and base URL: this one reads the client's.
    const http = bareHttp(stub);
    await qi.listNamespaces();
    const before = http.clockOffsetMs;
    expect(Math.abs(before - ahead)).toBeLessThan(1500);
    const error = await caught(qi.listNamespaces());
    expect(error.code).toBe('SERVER_ERROR');
    expect(error.message).toContain('GET /api/business/namespaces got an answer at https://quickinbox.net without a list of namespaces: {"status":"blocked"}.');
    expect(error.details?.notJson).toBe(true);
    expect(http.clockOffsetMs).toBe(before);
    // An inbox made next takes its time from QuickInbox's clock as it really is.
    await qi.listNamespaces();
    expect(Math.abs(http.clockOffsetMs - ahead)).toBeLessThan(1500);
  });

  test("QuickInbox's clock, read again and again with no new answer, stays the same: the noise of this machine's two clocks moves nothing", async () => {
    const stub = (async () =>
      new Response(JSON.stringify({ namespaces: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json', date: new Date(Date.now() + 300_000).toUTCString() },
      })) as typeof fetch;
    const http = bareHttp(stub);
    await http.request('GET', '/api/business/namespaces', { retry: true });
    // For 30 ms, across many ticks of the system clock (whole milliseconds) against the monotonic one (fractions).
    const seen = new Set<number>();
    const until = monotonicNow() + 30;
    while (monotonicNow() < until) seen.add(http.clockOffsetMs);
    expect([...seen]).toHaveLength(1);
    // A tick of the system clock against the monotonic one is noise: it moves nothing. A move of a
    // few milliseconds is a step of this machine's clock, and widens what is known of QuickInbox's.
    const known = http.earliestServerMs(1_000_000) as number;
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 1;
      expect(http.earliestServerMs(1_000_000)).toBe(known);
      Date.now = () => realNow() + 5;
      expect(http.earliestServerMs(1_000_000)).toBeLessThan(known - 3);
    } finally {
      Date.now = realNow;
    }
  });

  test("a system clock that slews slowly against the monotonic one, under the noise level at each answer, never leaves QuickInbox's clock outside what is known of it", async () => {
    // A clock of its own for the test: the monotonic one, and the system clock that drifts from it.
    const realNow = Date.now;
    const realPerformanceNow = performance.now;
    let mono = realPerformanceNow.call(performance);
    const wallAtZero = realNow() - mono;
    const ahead = 300_000;
    let drift = 0;
    const worst: number[] = [];
    performance.now = () => mono;
    Date.now = () => Math.floor(wallAtZero + mono + drift);
    try {
      for (const step of [0.5, 1.5]) {
        // A new fetch each time: what is known of QuickInbox's clock is kept per fetch function.
        const stub = (async () => {
          mono += 30;
          // QuickInbox writes its Date (in whole seconds) halfway through the request.
          const date = new Date(wallAtZero + mono + ahead).toUTCString();
          mono += 30;
          return new Response(JSON.stringify({ namespaces: [] }), { status: 200, headers: { 'content-type': 'application/json', date } });
        }) as typeof fetch;
        const http = bareHttp(stub);
        drift = 0;
        let outside = 0;
        for (let i = 0; i < 300; i++) {
          await http.request('GET', '/api/business/namespaces', { retry: true });
          const offset = ahead - drift;
          // How far QuickInbox's true offset from this machine's clock is outside what is known of it.
          outside = Math.max(outside, (http.earliestServerMs(0) as number) - offset, offset + (http.earliestLocalAt(0) as number));
          drift += step;
          // Pauses of every length, so that the answers' whole seconds fall all over a second.
          mono += 37 + (i % 11) * 29;
        }
        worst.push(outside);
      }
    } finally {
      performance.now = realPerformanceNow;
      Date.now = realNow;
    }
    // Never more than the noise of the system clock's whole milliseconds.
    expect(worst[0]).toBeLessThanOrEqual(2);
    expect(worst[1]).toBeLessThanOrEqual(2);
  });

  test('a 2xx answer without what the call needs, through Cloudflare, has its Ray ID to send to QuickInbox', async () => {
    const stub = (async () =>
      new Response(JSON.stringify({ hello: 'world' }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cf-ray': '8f1e2d3c4b5a6978-FRA' },
      })) as typeof fetch;
    const error = await caught(new QuickInbox({ apiKey: TEST_KEY, namespace: 'acme7x', fetch: stub }).listNamespaces());
    expect(error.code).toBe('SERVER_ERROR');
    expect(error.details).toMatchObject({ notJson: true, rayId: '8f1e2d3c4b5a6978-FRA' });
    expect(error.message).toBe(
      'GET /api/business/namespaces got an answer at https://quickinbox.net without a list of namespaces: {"hello":"world"}. ' +
        "It came through Cloudflare's network in front of quickinbox.net (Ray ID 8f1e2d3c4b5a6978-FRA). " +
        'Email support@quickinbox.net with the Ray ID so QuickInbox can find out why.',
    );
    // At another base URL, Cloudflare in front of it is not QuickInbox's: the base URL is asked about.
    const elsewhere = await caught(new QuickInbox({ apiKey: TEST_KEY, namespace: 'acme7x', baseUrl: 'https://qa.acme.example', fetch: stub }).listNamespaces());
    expect(elsewhere.message).toContain('Is the base URL right (normally https://quickinbox.net), or is a proxy answering in its place?');
    expect(elsewhere.details?.rayId).toBe('8f1e2d3c4b5a6978-FRA');
  });

  test("a web page in a file's place is told apart, and no answer to a download moves QuickInbox's clock", async () => {
    // QuickInbox's clock is 5 minutes ahead; the answers to the download say an hour behind.
    const ahead = 5 * 60_000;
    const behind = () => new Date(Date.now() - 3_600_000).toUTCString();
    let fileAnswer = (): Response =>
      new Response('<html><body>Please sign in to the guest Wi-Fi</body></html>', { status: 200, headers: { 'content-type': 'text/html', date: behind() } });
    const stub = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes('/attachments/')) return fileAnswer();
      return new Response(JSON.stringify({ namespaces: [] }), { status: 200, headers: { 'content-type': 'application/json', date: new Date(Date.now() + ahead).toUTCString() } });
    }) as typeof fetch;
    const http = bareHttp(stub);
    await http.request('GET', '/api/business/namespaces', { retry: true });
    const before = http.clockOffsetMs;
    expect(Math.abs(before - ahead)).toBeLessThan(1500);
    const context = { namespace: 'acme7x', http };
    const email = new Email({ id: 'e1', to: 'acme7x.t', attachments: [{ id: 'a1', filename: 'invoice.pdf', contentType: 'application/pdf', size: 3 }] }, context);
    const invoice = email.attachments[0]!;
    const error = await caught(invoice.download());
    expect(error.code).toBe('SERVER_ERROR');
    expect(error.message).toContain(
      'GET /api/business/mail/e1/attachments/a1 got HTTP 200 and a web page (text/html) instead of the file (application/pdf) at https://quickinbox.net, so the answer did not come from the QuickInbox API.',
    );
    expect(error.message).toContain('The answer starts: "<html><body>Please sign in to the guest Wi-Fi</body></html>"');
    expect(error.details).toMatchObject({ notJson: true, contentType: 'text/html' });
    expect(http.clockOffsetMs).toBe(before);
    // Media types ignore letter case: a proxy's "Text/HTML" page is a web page too.
    fileAnswer = () => new Response('<html>Sign in</html>', { status: 200, headers: { 'content-type': 'Text/HTML; charset=UTF-8', date: behind() } });
    const upper = await caught(invoice.download());
    expect(upper.code).toBe('SERVER_ERROR');
    expect(upper.message).toContain('got HTTP 200 and a web page (text/html) instead of the file (application/pdf)');
    expect(upper.details).toMatchObject({ notJson: true, contentType: 'text/html' });
    expect(http.clockOffsetMs).toBe(before);

    // The file itself: its bytes. Its Date may be a cache's or a proxy's: the clock stays as it was.
    fileAnswer = () => new Response(new Uint8Array([37, 80, 68, 70]), { status: 200, headers: { 'content-type': 'application/pdf', date: behind() } });
    expect([...(await invoice.download())]).toEqual([37, 80, 68, 70]);
    expect(http.clockOffsetMs).toBe(before);

    // A file that is itself a web page is given as it is.
    const saved = new Email({ id: 'e2', to: 'acme7x.t', attachments: [{ id: 'a2', filename: 'page.html', contentType: 'text/html; charset=utf-8', size: 23 }] }, context);
    fileAnswer = () => new Response('<html>saved page</html>', { status: 200, headers: { 'content-type': 'text/html', date: behind() } });
    expect(await saved.attachments[0]!.text()).toBe('<html>saved page</html>');
    expect(http.clockOffsetMs).toBe(before);
  });

  test("an email answer that holds a list instead of the email is told like any answer that isn't QuickInbox's", async ({ client, mock }) => {
    mock.planned.push({ status: 200, path: '/api/business/mail/abc123', body: { message: [] } });
    const error = await caught(client().getEmail('abc123'));
    expect(error.code).toBe('SERVER_ERROR');
    expect(error.message).toContain(`GET /api/business/mail/:id got an answer at ${mock.url} (set by the baseUrl option) without the email: {"message":[]}.`);
    expect(error.details?.notJson).toBe(true);
  });

  test("an authenticator answer without a code is told like any answer that isn't QuickInbox's", async ({ client, mock }) => {
    mock.planned.push({ status: 200, path: '/api/business/authenticators/otp', body: { status: 'ok' } });
    const error = await caught(client().getTotpCode('JBSWY3DPEHPK3PXP'));
    expect(error.code).toBe('SERVER_ERROR');
    expect(error.message).toContain(
      `POST /api/business/authenticators/otp got an answer at ${mock.url} (set by the baseUrl option) without the "code" QuickInbox sends: {"status":"ok"}. Is the base URL right`,
    );
    expect(error.details).toMatchObject({ notJson: true, response: { status: 'ok' } });
    mock.authenticators.set(7, 'JBSWY3DPEHPK3PXP');
    mock.planned.push({ status: 200, path: '/api/business/authenticators/7/otp', body: { code: '' } });
    const saved = await caught(client().getTotpCode({ id: 7 }));
    expect(saved.code).toBe('SERVER_ERROR');
    expect(saved.message).toContain('GET /api/business/authenticators/:id/otp got an answer');
    expect(saved.details?.notJson).toBe(true);
  });

  test("Cloudflare's check for web browsers, which never passes a request on, doesn't count as a delete that may have happened", async ({ client, mock }) => {
    const qi = client();
    const inbox = await qi.createInbox();
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'gone soon' });
    const [email] = await inbox.getEmails();
    // The check first, then QuickInbox's own answer: the email is not there (any more).
    mock.planned.push({ ...challengePage(503), path: undefined, method: 'DELETE' }, { status: 200, method: 'DELETE', body: { ok: true, deleted: false } });
    expect(await qi.deleteEmail(email!.id)).toBe(false);
    expect(mock.requests.filter((r) => r.method === 'DELETE')).toHaveLength(2);
    // A 503 of QuickInbox's own may have deleted it before it failed.
    mock.planned.push({ status: 503, method: 'DELETE', body: { error: 'Temporarily unavailable.' } }, { status: 200, method: 'DELETE', body: { ok: true, deleted: false } });
    expect(await qi.deleteEmail(email!.id)).toBe(true);
    // The same for a text message.
    mock.addNumber('+15550000011');
    const phone = await client().sms.getPhone();
    mock.planned.push({ ...challengePage(503), path: undefined, method: 'DELETE' }, { status: 404, method: 'DELETE', body: { error: 'Message not found.' } });
    expect(await phone.deleteMessage(7)).toBe(false);
  });

  test("with the default base URL, an answer without what the call needs asks whether a proxy answered in QuickInbox's place", async ({ mock }) => {
    mock.planned.push({ status: 200, path: '/api/business/namespaces', body: { ok: true } });
    const error = await caught(atDefaultBase(mock).listNamespaces());
    expect(error.code).toBe('SERVER_ERROR');
    expect(error.message).toBe(
      "GET /api/business/namespaces got an answer at https://quickinbox.net without a list of namespaces: {\"ok\":true}. Is a proxy answering in QuickInbox's place?",
    );
  });

  test('a send answered by a page that is not from QuickInbox may have gone through, and says so', async ({ client, mock }) => {
    const qi = client();
    const inbox = await qi.createInbox();
    const send = () => caught(qi.sendEmail({ to: inbox.address, subject: 'Hi', text: 'Hello' }));
    mock.planned.push({ status: 504, path: '/api/business/mail/send', body: Buffer.from('<html>Gateway Timeout</html>'), headers: { 'content-type': 'text/html' } });
    const gateway = await send();
    expect(gateway.code).toBe('SERVER_ERROR');
    expect(gateway.message).toContain('The request may still have gone through (for an email: it may already have been sent). It was not retried');
    expect(gateway.message).toContain('Check the Mail Viewer (https://quickinbox.net/business-workspace) before trying again.');
    expect(gateway.details).toMatchObject({ notJson: true, mayHaveGoneThrough: true });

    mock.planned.push({ status: 502, path: '/api/business/mail/send' });
    expect((await send()).details).toMatchObject({ notJson: true, empty: true, mayHaveGoneThrough: true });

    // A 2xx page (a sign-in page of the network, say) can't tell either.
    mock.planned.push({ status: 200, path: '/api/business/mail/send', body: Buffer.from('<html>Welcome to the hotel wifi</html>'), headers: { 'content-type': 'text/html' } });
    const portal = await send();
    expect(portal.code).toBe('SERVER_ERROR');
    expect(portal.details?.mayHaveGoneThrough).toBe(true);

    // QuickInbox's own 5xx says it was not sent, and a proxy's 403 page stopped it on the way.
    mock.planned.push({ status: 503, path: '/api/business/mail/send', body: { error: 'Sending is temporarily unavailable. Please try again shortly.' } });
    const own = await send();
    expect(own.message).not.toContain('may still have gone through');
    expect(own.details?.mayHaveGoneThrough).toBeUndefined();
    mock.planned.push({ status: 403, path: '/api/business/mail/send', body: Buffer.from('<html>Blocked</html>'), headers: { 'content-type': 'text/html' } });
    expect((await send()).details?.mayHaveGoneThrough).toBeUndefined();
    expect(mock.requests.filter((r) => r.path === '/api/business/mail/send')).toHaveLength(5);
  });

  test('an answer that repeats the key never shows it, JSON or not, at any status', async ({ client, mock }) => {
    const echo = `Bad header x-api-key: ${TEST_KEY}`;
    const seen = (error: Error): string => `${error.message}\n${inspect(error, { depth: 20 })}\n${JSON.stringify((error as { details?: unknown }).details)}`;
    // JSON, as QuickInbox (or anything else) may send it: in a value, deep down, and as a name.
    mock.planned.push({ status: 400, path: '/api/business/namespaces', body: { error: echo, sent: { headers: [{ 'x-api-key': TEST_KEY }] }, [TEST_KEY]: true } });
    const json = await caught(client().listNamespaces());
    expect(json.message).toContain('Bad header x-api-key: [your API key]');
    expect(seen(json)).not.toContain(TEST_KEY);
    for (let i = 0; i < 3; i++) mock.planned.push({ status: 500, path: '/api/business/namespaces', body: { error: echo } });
    expect(seen(await caught(client().listNamespaces()))).not.toContain(TEST_KEY);
    // Pages that are not JSON: a 4xx, a 5xx and a 429.
    const page = (status: number, headers: Record<string, string> = {}) => ({
      status,
      path: '/api/business/namespaces',
      body: Buffer.from(`<html><body>${echo}</body></html>`),
      headers: { 'content-type': 'text/html', ...headers },
    });
    mock.planned.push(page(403));
    const forbidden = await caught(client().listNamespaces());
    expect(forbidden.message).toContain('Bad header x-api-key: [your API key]');
    expect(seen(forbidden)).not.toContain(TEST_KEY);
    mock.planned.push(page(502), page(502), page(502));
    expect(seen(await caught(client().listNamespaces()))).not.toContain(TEST_KEY);
    mock.planned.push(page(429, { 'retry-after': '300' }));
    const limited = await caught(client().listNamespaces());
    expect(limited.code).toBe('RATE_LIMITED');
    expect(seen(limited)).not.toContain(TEST_KEY);
    // A 2xx without what the call needs, and an SMS delete's 404 (a status the delete expects).
    mock.planned.push({ status: 200, path: '/api/business/namespaces', body: { note: echo, [TEST_KEY]: 1 } });
    const wrong = await caught(client().listNamespaces());
    expect(wrong.message).toContain('without a list of namespaces');
    expect(wrong.message).toContain('Bad header x-api-key: [your API key]');
    expect(seen(wrong)).not.toContain(TEST_KEY);
    mock.addNumber('+15550000012');
    const phone = await client().sms.getPhone();
    mock.planned.push({ status: 404, method: 'DELETE', body: { error: echo } });
    const sms = await caught(phone.deleteMessage(42));
    expect(sms.code).toBe('NOT_FOUND');
    expect(sms.message).toContain('Bad header x-api-key: [your API key]');
    expect(seen(sms)).not.toContain(TEST_KEY);
  });
});

test.describe('deletes that were retried', () => {
  test('a delete refused once with 429 still says false for an email that was already gone', async ({ client, mock }) => {
    const qi = client();
    const inbox = await qi.createInbox();
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'gone soon' });
    const [email] = await inbox.getEmails();
    expect(await qi.deleteEmail(email!.id)).toBe(true);
    mock.planned.push({
      status: 429,
      method: 'DELETE',
      body: { error: 'Too many requests with this API key. Please wait a moment and try again.', rateLimited: true, retryAfter: 1 },
      headers: { 'retry-after': '1' },
    });
    expect(await qi.deleteEmail(email!.id)).toBe(false);
  });

  test('a delete whose answer was lost, then retried, counts as deleted', async ({ client, mock }) => {
    const qi = client();
    const inbox = await qi.createInbox();
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'deleted on the first try' });
    const [email] = await inbox.getEmails();
    mock.planned.push({ status: 0, method: 'DELETE', dropAfterAction: true });
    expect(await qi.deleteEmail(email!.id)).toBe(true);
    expect(mock.requests.filter((r) => r.method === 'DELETE')).toHaveLength(2);
  });

  test('an SMS delete refused once with 429 still says false for a message that was already gone', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000009');
    const phone = await client().sms.getPhone();
    mock.planned.push({
      status: 429,
      method: 'DELETE',
      body: { error: 'Too many requests with this API key. Please wait a moment and try again.', rateLimited: true, retryAfter: 1 },
      headers: { 'retry-after': '1' },
    });
    expect(number.messages).toHaveLength(0);
    expect(await phone.deleteMessage(999_998)).toBe(false);
  });
});

test.describe('connections that fail', () => {
  function failingSend(cause: Error): typeof fetch {
    return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/api/business/mail/send')) throw new TypeError('fetch failed', { cause });
      return fetch(input, init);
    }) as typeof fetch;
  }

  test('a send whose TLS handshake failed was never sent, and says so', async ({ client }) => {
    const tls = Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    const error = await caught(client({ fetch: failingSend(tls) }).sendEmail({ to: 'acme7x.x@quickinbox.net', subject: 'Hi', text: 'Hello' }));
    expect(error.code).toBe('NETWORK_ERROR');
    expect(error.message).toContain('Could not reach QuickInbox');
    expect(error.details?.mayHaveGoneThrough).toBeUndefined();
  });

  test('a send whose connection was reset while it was being opened was never sent', async ({ client }) => {
    const resets = [
      Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), { code: 'ECONNRESET' }),
      Object.assign(new Error('connect ECONNRESET 203.0.113.7:443'), { code: 'ECONNRESET', syscall: 'connect' }),
    ];
    for (const reset of resets) {
      const error = await caught(client({ fetch: failingSend(reset) }).sendEmail({ to: 'acme7x.x@quickinbox.net', subject: 'Hi', text: 'Hello' }));
      expect(error.code).toBe('NETWORK_ERROR');
      expect(error.message).toContain(`Could not reach QuickInbox`);
      expect(error.message).toContain(reset.message);
      expect(error.details?.mayHaveGoneThrough).toBeUndefined();
    }
  });

  test('a send that a proxy refused was never sent, and the error says what to check', async ({ client, mock }) => {
    // As undici reports it: "fetch failed", then "Request was cancelled.", then the proxy's answer.
    const refused = (status: string): Error => {
      const cancelled = new DOMException('Request was cancelled.', 'AbortError');
      const proxy = Object.assign(new Error(`Proxy response ${status}!== 200 when HTTP Tunneling`), { name: 'RequestAbortedError', code: 'UND_ERR_ABORTED' });
      Object.defineProperty(cancelled, 'cause', { value: proxy });
      return cancelled;
    };
    const send = (qi: QuickInbox) => qi.sendEmail({ to: 'acme7x.x@quickinbox.net', subject: 'Hi', text: 'Hello' });
    const login = await caught(send(client({ fetch: failingSend(refused('(407) ')) })));
    expect(login.code).toBe('NETWORK_ERROR');
    expect(login.message).toContain('a proxy between this machine and QuickInbox refused the connection with HTTP 407, which means it wants a login');
    // The address to let through is the base URL's.
    expect(login.message).toContain(`check the proxy settings, such as HTTPS_PROXY, or ask for ${new URL(mock.url).host} to be let through`);
    expect(login.message).not.toContain('may still have gone through');
    expect(login.details?.mayHaveGoneThrough).toBeUndefined();
    // Older undici leaves the status out.
    const older = await caught(send(client({ fetch: failingSend(refused('')) })));
    expect(older.message).toContain('a proxy between this machine and QuickInbox refused the connection: check the proxy settings');
    expect(older.details?.mayHaveGoneThrough).toBeUndefined();
  });

  test("an error from fetch that holds the key, at any depth, is never passed on", async ({ client }) => {
    const chainText = (error: unknown): string => {
      const parts: string[] = [];
      for (let item = error, depth = 0; item && depth < 20; item = (item as { cause?: unknown }).cause, depth++) {
        parts.push(String((item as Error).message), String((item as Error).stack), JSON.stringify(item));
      }
      return parts.join('\n');
    };
    const send = (cause: Error) =>
      caught(client({ fetch: failingSend(cause) }).sendEmail({ to: 'acme7x.x@quickinbox.net', subject: 'Hi', text: 'Hello' }));
    // Deep down, below the reason that is shown.
    const deep = await send(new Error('socket hang up', { cause: new Error(`while writing {"x-api-key":"${TEST_KEY}"}`) }));
    expect(deep.code).toBe('NETWORK_ERROR');
    expect(deep.message).toContain('socket hang up');
    expect(chainText(deep)).not.toContain(TEST_KEY);
    // In the reason itself: shown with the key blanked out.
    const shown = await send(new Error(`bad header x-api-key: ${TEST_KEY}`));
    expect(shown.message).toContain('bad header x-api-key: [your API key]');
    expect(chainText(shown)).not.toContain(TEST_KEY);
    // In a field of a cause, as some fetch libraries keep the request.
    const field = await send(Object.assign(new Error('socket hang up'), { request: { headers: { 'x-api-key': TEST_KEY } } }));
    expect(field.message).toContain('socket hang up');
    expect(inspect(field, { depth: 30 })).not.toContain(TEST_KEY);
    // Where JSON can't show it (a Map, as some libraries keep headers), but console.log would.
    const mapped = await send(Object.assign(new Error('socket hang up'), { headers: new Map([['x-api-key', TEST_KEY]]) }));
    expect(mapped.code).toBe('NETWORK_ERROR');
    expect(inspect(mapped, { depth: 30 })).not.toContain(TEST_KEY);
    // Deeper than the causes are looked through: not passed on either.
    let layered = new Error(`while writing x-api-key: ${TEST_KEY}`);
    for (let i = 0; i < 12; i++) layered = new Error(`layer ${i}`, { cause: layered });
    const deepest = await send(layered);
    expect(deepest.code).toBe('NETWORK_ERROR');
    expect(inspect(deepest, { depth: 40 })).not.toContain(TEST_KEY);
    expect(chainText(deepest)).not.toContain(TEST_KEY);
  });

  test('an error from fetch that throws when it is read is still a NETWORK_ERROR, and a send then may have gone through', async ({ client }) => {
    const unreadableCause = (): Error =>
      Object.defineProperty(new TypeError('fetch failed'), 'cause', {
        get() {
          throw new Error('this cause cannot be read');
        },
      });
    const unreadable = (): Error =>
      Object.defineProperties(new Error('x'), {
        message: {
          get() {
            throw new Error('no message');
          },
        },
        name: {
          get() {
            throw new Error('no name');
          },
        },
      });
    const failing = (make: () => Error): typeof fetch =>
      (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes('/api/business/mail/send')) throw make();
        return fetch(input, init);
      }) as typeof fetch;
    const send = (make: () => Error) => caught(client({ fetch: failing(make) }).sendEmail({ to: 'acme7x.x@quickinbox.net', subject: 'Hi', text: 'Hello' }));
    const noCause = await send(unreadableCause);
    expect(noCause.code).toBe('NETWORK_ERROR');
    expect(noCause.message).toContain('The request may still have gone through');
    expect(noCause.details?.mayHaveGoneThrough).toBe(true);
    const nothing = await send(unreadable);
    expect(nothing.code).toBe('NETWORK_ERROR');
    expect(nothing.message).toContain('failed during POST /api/business/mail/send, with an error that could not be read.');
    expect(nothing.message).toContain('The request may still have gone through');
    expect(nothing.details?.mayHaveGoneThrough).toBe(true);
    const read = await caught(client({ fetch: (async () => { throw unreadable(); }) as typeof fetch }).listNamespaces());
    expect(read.code).toBe('NETWORK_ERROR');
    expect(read.message).toContain('failed during GET /api/business/namespaces, with an error that could not be read.');
    expect(read.details?.mayHaveGoneThrough).toBeUndefined();
  });

  test('a proxy that wants a login is not asked again: a read is tried once', async ({ client }) => {
    let calls = 0;
    const refusing = (async () => {
      calls++;
      const proxy = Object.assign(new Error('Proxy response (407) !== 200 when HTTP Tunneling'), { name: 'RequestAbortedError', code: 'UND_ERR_ABORTED' });
      throw new TypeError('fetch failed', { cause: proxy });
    }) as typeof fetch;
    const error = await caught(client({ fetch: refusing }).listNamespaces());
    expect(error.code).toBe('NETWORK_ERROR');
    expect(error.message).toContain('which means it wants a login');
    expect(calls).toBe(1);
  });

  test('an HTTP 407 answer (a forward proxy for an http:// base URL) is named, is not retried, and a send was never sent', async () => {
    let calls = 0;
    const server = createServer((_request, response) => {
      calls++;
      response.writeHead(407, { 'proxy-authenticate': 'Basic realm="office"' });
      response.end();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const qi = new QuickInbox({ apiKey: TEST_KEY, baseUrl: `http://${host}`, namespace: 'acme7x' });
      const read = await caught(qi.listNamespaces());
      expect(read.code).toBe('NETWORK_ERROR');
      expect(read.message).toContain(
        `the answer was HTTP 407, which means a proxy between this machine and QuickInbox wants a login: check the proxy settings, such as HTTP_PROXY and HTTPS_PROXY, or ask for ${host} to be let through`,
      );
      expect(calls).toBe(1);
      const sent = await caught(qi.sendEmail({ to: 'acme7x.x@quickinbox.net', subject: 'Hi', text: 'Hello' }));
      expect(sent.code).toBe('NETWORK_ERROR');
      expect(sent.message).toContain('Could not reach QuickInbox');
      expect(sent.message).not.toContain('may still have gone through');
      expect(sent.details?.mayHaveGoneThrough).toBeUndefined();
    } finally {
      server.close();
    }
  });

  test('the reason shown is the first cause that says why, and error codes count at any depth', async ({ client }) => {
    // undici's "fetch failed", then a cause that only says it ended, then the real reason.
    const lookup = Object.assign(new Error('getaddrinfo ENOTFOUND quickinbox.example'), { code: 'ENOTFOUND' });
    const error = await caught(
      client({ fetch: failingSend(new Error('terminated', { cause: lookup })) }).sendEmail({ to: 'acme7x.x@quickinbox.net', subject: 'Hi', text: 'Hello' }),
    );
    expect(error.code).toBe('NETWORK_ERROR');
    expect(error.message).toContain('fetch failed (getaddrinfo ENOTFOUND quickinbox.example)');
    expect(error.message).not.toContain('(terminated)');
    // The name lookup failed two causes down: the send never left, so it is not "may have gone through".
    expect(error.message).toContain('Could not reach QuickInbox');
    expect(error.details?.mayHaveGoneThrough).toBeUndefined();
  });

  test('a send whose connection broke after it left says it may have gone through, without "did not answer in time"', async ({ client }) => {
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const error = await caught(client({ fetch: failingSend(reset) }).sendEmail({ to: 'acme7x.x@quickinbox.net', subject: 'Hi', text: 'Hello' }));
    expect(error.code).toBe('NETWORK_ERROR');
    expect(error.message).toContain('broke during POST /api/business/mail/send');
    expect(error.message).toContain('The request may still have gone through');
    expect(error.message).not.toContain('did not answer');
    expect(error.details?.mayHaveGoneThrough).toBe(true);
  });
});

test.describe("calls inside a test end before the test's own timeout", () => {
  test('a call QuickInbox does not answer in time says how long it waited, and what to check', async ({ mock }) => {
    const qi = inTest(mock, 3500);
    mock.planned.push({ status: 200, path: '/api/business/namespaces', delayMs: 8000, body: { namespaces: [] } });
    const started = Date.now();
    const error = await caught(qi.listNamespaces());
    expect(Date.now() - started).toBeLessThan(2500);
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toMatch(
      /^QuickInbox had not answered GET \/api\/business\/namespaces after \d(\.\d)? s, and the test's own timeout was near \(the test had 3\.\d s left when the call started\)\. /,
    );
    expect(error.message).toContain('If QuickInbox is only slow, give the test more time with test.setTimeout(120_000) or test.slow()');
    expect(error.message).toContain(`if it doesn't answer at all, more time won't help: check that this machine can reach QuickInbox at ${mock.url} (set by the baseUrl option).`);
    expect(error.message).not.toContain('may still have gone through');
    expect(error.details).toMatchObject({ method: 'GET', path: '/api/business/namespaces' });
    expect(Number(error.details?.triedMs)).toBeGreaterThan(1500);
    expect(error.details?.mayHaveGoneThrough).toBeUndefined();
    // When the test's own timeout is known, the tip asks for more than it.
    mock.planned.push({ status: 200, path: '/api/business/namespaces', delayMs: 8000, body: { namespaces: [] } });
    const known = await caught(inTest(mock, 3500, undefined, undefined, 150_000).listNamespaces());
    expect(known.message).toContain(
      "If QuickInbox is only slow, give the test more time with test.setTimeout(300_000) or test.slow() (the test's timeout is 2.5 min now);",
    );
  });

  test("a call cut by a fixture's own timeout names that fixture, and what gives it more time", async ({ mock }) => {
    const inFixture = (leftMs: number): QuickInbox => {
      const end = Date.now() + leftMs;
      const runtime: Runtime = {
        step: (_title, body) => body(),
        remainingMs: () => end - Date.now(),
        timeLimit: () => ({ kind: 'fixture', ms: 5000, name: 'signedUp' }),
      };
      return new QuickInbox({ apiKey: TEST_KEY, baseUrl: mock.url, namespace: 'acme7x', pollInterval: 200, timeout: 5000 }, { runtime });
    };
    mock.planned.push({ status: 200, path: '/api/business/namespaces', delayMs: 8000, body: { namespaces: [] } });
    const slow = await caught(inFixture(3500).listNamespaces());
    expect(slow.code).toBe('TIMEOUT');
    expect(slow.message).toMatch(
      /^QuickInbox had not answered GET \/api\/business\/namespaces after \d(\.\d)? s, and the timeout of the fixture "signedUp" was near \(the fixture "signedUp" had 3\.\d s left when the call started\)\. /,
    );
    expect(slow.message).toContain(
      'If QuickInbox is only slow, give the fixture "signedUp" more time with a larger timeout of its own, such as { timeout: 120_000 } (it is 5 s now);',
    );
    // Too little left to try at all.
    const late = await caught(inFixture(230).listNamespaces());
    expect(late.code).toBe('TIMEOUT');
    expect(late.message).toMatch(
      /^QuickInbox could not finish GET \/api\/business\/namespaces before the timeout of the fixture "signedUp": the fixture "signedUp" had only \d+ ms left when the call started\. /,
    );
    expect(late.message).toContain('Give the fixture "signedUp" more time with a larger timeout of its own, such as { timeout: 120_000 } (it is 5 s now).');
  });

  test('a call whose first try failed and whose second the test timeout cut off says how many tries it made, and how long they took', async ({ mock }) => {
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    let calls = 0;
    const flaky = ((_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      calls++;
      if (calls === 1) return new Promise((_done, fail) => setTimeout(() => fail(new TypeError('fetch failed', { cause: reset })), 300));
      return new Promise((_done, fail) => init?.signal?.addEventListener('abort', () => fail(init.signal?.reason)));
    }) as typeof fetch;
    const error = await caught(inTest(mock, 3500, flaky).listNamespaces());
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toMatch(/^QuickInbox had not answered GET \/api\/business\/namespaces after 2 tries \(1\.\d s in all\), and the test's own timeout was near/);
    expect(error.details).toMatchObject({ tries: 2 });
    expect(Number(error.details?.triedTotalMs)).toBeGreaterThan(1400);
    expect(calls).toBe(2);
  });

  test('a send cut off by the test timeout may have gone through, and says so', async ({ mock }) => {
    const qi = inTest(mock, 3500);
    await qi.getNamespace();
    mock.planned.push({ status: 200, path: '/api/business/mail/send', delayMs: 8000, body: {} });
    const error = await caught(qi.sendEmail({ to: 'acme7x.someone@quickinbox.net', subject: 'Hi', text: 'Hello' }));
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toContain('QuickInbox had not answered POST /api/business/mail/send after');
    expect(error.message).toContain('The request may still have gone through (for an email: it may already have been sent). It was not retried');
    expect(error.details?.mayHaveGoneThrough).toBe(true);
  });

  test('time spent waiting out a rate limit is named when the test timeout ends a call', async ({ mock }) => {
    const qi = inTest(mock, 5000);
    mock.planned.push(
      { status: 429, path: '/api/business/namespaces', body: { ...KEY_LIMIT, retryAfter: 1 }, headers: { 'retry-after': '1' } },
      { status: 200, path: '/api/business/namespaces', delayMs: 8000, body: { namespaces: [] } },
    );
    const error = await caught(qi.listNamespaces());
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toMatch(/\(the test had (4\.\d|5(\.0)?) s left when the call started, and 1(\.\d)? s of it went to waiting out QuickInbox's rate limit\)/);
    // The limit is explained, with where to ask for more; QuickInbox answered, so it can be reached.
    expect(error.message).toContain(
      "went to waiting out QuickInbox's rate limit). Every request made with this API key counts, from every worker and CI job that uses it: " +
        'run fewer workers at once, or give each CI job its own key. Need more? Email support@quickinbox.net. ' +
        'Give the test more time with test.setTimeout(120_000) or test.slow().',
    );
    expect(error.message).not.toContain('check that this machine can reach QuickInbox');
    expect(error.details?.rateLimitKind).toBe('key');
    expect(Number(error.details?.rateLimitWaitMs)).toBeGreaterThanOrEqual(1000);
    expect(Number(error.details?.rateLimitWaitMs)).toBeLessThan(1300);

    // Another of QuickInbox's limits gets its own advice.
    const addressLimit = { error: 'Too many requests from this address. Please wait a moment.', rateLimited: true, retryAfter: 1 };
    mock.planned.push(
      { status: 429, path: '/api/business/namespaces', body: addressLimit, headers: { 'retry-after': '1' } },
      { status: 200, path: '/api/business/namespaces', delayMs: 8000, body: { namespaces: [] } },
    );
    const address = await caught(inTest(mock, 5000).listNamespaces());
    expect(address.code).toBe('TIMEOUT');
    expect(address.message).toContain("whichever API key it uses: run fewer workers at once. Need more? Email support@quickinbox.net. Give the test more time");
    expect(address.details?.rateLimitKind).toBe('address');

    // QuickInbox's own words for a new account's limit say where to ask for more, but this message
    // doesn't show them: it says so itself.
    const said =
      'New accounts can send a limited number of emails an hour during their first week. Please try again a little later, ' +
      'or contact support@quickinbox.net if you need to send more.';
    mock.planned.push(
      { status: 429, path: '/api/business/mail/send', body: { error: said, rateLimited: true, newAccountLimit: true, retryAfter: 1 }, headers: { 'retry-after': '1' } },
      { status: 200, path: '/api/business/mail/send', delayMs: 8000, body: {} },
    );
    const sending = await caught(inTest(mock, 5000).sendEmail({ to: 'acme7x.someone@quickinbox.net', subject: 'Hi', text: 'Hello' }));
    expect(sending.code).toBe('TIMEOUT');
    expect(sending.details?.rateLimitKind).toBe('newAccount');
    expect(sending.message).toContain(
      'This limit is on how much a new account may send in an hour: send fewer emails, or try again later. Need more? Email support@quickinbox.net. Give the test more time',
    );
  });

  test("time spent waiting out 429 answers that did not come from QuickInbox is not called QuickInbox's rate limit", async ({ mock }) => {
    const page = { status: 429, path: '/api/business/namespaces', body: Buffer.from('<html>Slow down</html>'), headers: { 'content-type': 'text/html', 'retry-after': '1' } };
    const slow = { status: 200, path: '/api/business/namespaces', delayMs: 8000, body: { namespaces: [] } };
    mock.planned.push(page, slow);
    const foreign = await caught(inTest(mock, 5000).listNamespaces());
    expect(foreign.code).toBe('TIMEOUT');
    expect(foreign.message).toMatch(/and 1(\.\d)? s of it went to waiting out "too many requests" answers that did not come from the QuickInbox API\)/);
    expect(foreign.message).not.toContain("QuickInbox's rate limit");
    // Not one of QuickInbox's limits: no advice about them, and QuickInbox itself may be out of reach.
    expect(foreign.message).not.toContain('Need more?');
    expect(foreign.message).toContain('check that this machine can reach QuickInbox');
    expect(Number(foreign.details?.foreignRateLimitWaitMs)).toBeGreaterThanOrEqual(1000);
    expect(foreign.details?.rateLimitWaitMs).toBeUndefined();
    expect(foreign.details?.rateLimitKind).toBeUndefined();

    mock.planned.push({ status: 429, path: '/api/business/namespaces', body: { ...KEY_LIMIT, retryAfter: 1 }, headers: { 'retry-after': '1' } }, page, slow);
    const mixed = await caught(inTest(mock, 6000).listNamespaces());
    expect(mixed.code).toBe('TIMEOUT');
    expect(mixed.message).toMatch(/and 2(\.\d)? s of it went to waiting out "too many requests" answers \(some of them not from the QuickInbox API\)\)\. Every request made with this API key counts/);
    expect(mixed.message).toContain('Need more? Email support@quickinbox.net.');
    expect(Number(mixed.details?.rateLimitWaitMs)).toBeGreaterThanOrEqual(1000);
    expect(Number(mixed.details?.foreignRateLimitWaitMs)).toBeGreaterThanOrEqual(1000);
  });

  test('a rate-limit wait never runs past the test timeout, even with the most jitter, and the try after it is sent', async ({ mock }) => {
    // 3.7 s left: a call may use 2.2 s. The 2 s wait fits, and the jitter never takes the try's time.
    const qi = inTest(mock, 3700, undefined, () => 0.999);
    mock.planned.push({ status: 429, path: '/api/business/namespaces', body: { ...KEY_LIMIT, retryAfter: 2 }, headers: { 'retry-after': '2' } });
    const started = Date.now();
    await qi.listNamespaces();
    expect(Date.now() - started).toBeLessThan(2200);
    expect(mock.requests.filter((r) => r.path === '/api/business/namespaces')).toHaveLength(2);
  });

  test('the random part of a rate-limit pause comes from the client, so a test can pin it', async ({ mock }) => {
    const limit = { status: 429, path: '/api/business/namespaces', body: { ...KEY_LIMIT, retryAfter: 1 }, headers: { 'retry-after': '1' } };
    const slow = { status: 200, path: '/api/business/namespaces', delayMs: 8000, body: { namespaces: [] } };
    // A 1 s wait gets up to 250 ms more, picked at random: none with 0, nearly all of it with 0.999.
    mock.planned.push(limit, slow);
    const none = await caught(inTest(mock, 5000, undefined, () => 0).listNamespaces());
    expect(none.code).toBe('TIMEOUT');
    expect(none.details?.rateLimitWaitMs).toBe(1000);
    mock.planned.push(limit, slow);
    const most = await caught(inTest(mock, 5000, undefined, () => 0.999).listNamespaces());
    expect(most.details?.rateLimitWaitMs).toBe(1250);
  });

  test("a call never runs past the test's own timeout, even with less than 1.5 s left", async ({ mock }) => {
    mock.planned.push({ status: 200, path: '/api/business/namespaces', delayMs: 5000, body: { namespaces: [] } });
    const started = Date.now();
    const error = await caught(inTest(mock, 900).listNamespaces());
    // Up to 200 ms before the test's own timeout, no later.
    expect(Date.now() - started).toBeLessThan(800);
    expect(error.code).toBe('TIMEOUT');
    // Too little left to send anything at all.
    const none = await caught(inTest(mock, 150).listNamespaces());
    expect(none.code).toBe('TIMEOUT');
    expect(none.details?.triedMs).toBeUndefined();
  });

  test('when the time runs out during a retry pause, the error is what went wrong, not a timeout', async ({ mock }) => {
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const failing = (async () => {
      throw new TypeError('fetch failed', { cause: reset });
    }) as typeof fetch;
    // The pause before the retry runs late (a busy machine): the call's time is up after it.
    const realSetTimeout = globalThis.setTimeout;
    let pauseTakesMs = 1100;
    globalThis.setTimeout = ((handler: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) =>
      realSetTimeout(() => handler(...rest), ms === 400 ? pauseTakesMs : ms)) as typeof setTimeout;
    try {
      // Inside a wait with 1 s left, the 400 ms pause fits, but it ends after the wait's time.
      const inWait = await caught(bareHttp(failing).request('GET', '/api/business/namespaces', { retry: true, deadline: performance.now() + 1000 }));
      expect(isDeadlineError(inWait)).toBe(false);
      expect(inWait.code).toBe('NETWORK_ERROR');
      expect(inWait.message).toContain('read ECONNRESET');

      // In a test with about 2 s left, a call has 1 s: the 400 ms pause fits in it, but runs to its end.
      pauseTakesMs = 1000;
      const end = Date.now() + 1960;
      const runtime: Runtime = { step: (_title, body) => body(), remainingMs: () => end - Date.now() };
      const qi = new QuickInbox({ apiKey: TEST_KEY, baseUrl: mock.url, namespace: 'acme7x', fetch: failing }, { runtime });
      const inTestCall = await caught(qi.listNamespaces());
      expect(inTestCall.code).toBe('NETWORK_ERROR');
      expect(inTestCall.message).toContain('read ECONNRESET');
      expect(inTestCall.message).not.toContain("the test's own timeout");
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  test('a call that gets no answer tries again only when a whole try still fits in its time', async ({ mock }) => {
    const qi = new QuickInbox({ apiKey: TEST_KEY, baseUrl: mock.url, namespace: 'acme7x', requestTimeout: 1000 }, { callBudgetMs: 4000 });
    for (let i = 0; i < 3; i++) mock.planned.push({ status: 200, path: '/api/business/namespaces', delayMs: 10_000, body: { namespaces: [] } });
    const started = Date.now();
    const error = await caught(qi.listNamespaces());
    const took = Date.now() - started;
    expect(error.code).toBe('NETWORK_ERROR');
    expect(error.message).toContain('no answer within 1 s');
    // Two tries of 1 s, 0.4 s apart. A third (after 1.5 s more) would end past the call's 4 s.
    expect(mock.requests.filter((r) => r.path === '/api/business/namespaces')).toHaveLength(2);
    expect(took).toBeGreaterThanOrEqual(2300);
    expect(took).toBeLessThan(3300);
  });
});

test.describe('sending', () => {
  test('sendEmail from the namespace to an inbox (Free plan sandbox)', async ({ client }) => {
    const qi = client();
    const inbox = await qi.createInbox();
    const sent = await qi.sendEmail({ to: inbox.address, subject: 'Your code', text: 'Your code is 774411' });
    expect(sent).toEqual({ from: 'acme7x.sender@quickinbox.net', to: inbox.address, subject: 'Your code', queued: false });
    expect(await inbox.waitForCode()).toBe('774411');
    expect((await caught(qi.sendEmail({ to: inbox.address, subject: 'x' }))).code).toBe('INVALID_ARGUMENT');
    expect((await caught(qi.sendEmail({ to: '', subject: 'x', text: 'y' }))).code).toBe('INVALID_ARGUMENT');
  });

  test('the Free plan sends only to your own quickinbox.net addresses: the refusal says so', async ({ client }) => {
    const error = await caught(client().sendEmail({ to: 'someone@example.com', subject: 'x', text: 'y' }));
    expect(error.code).toBe('FORBIDDEN');
    expect(error.message).toContain('On the Free plan');
    expect(error.message).not.toContain('has a domain of its own');
  });

  test('on the Free plan, a send to a namespace that has a domain of its own is refused, and the error says why', async ({ client, mock }) => {
    mock.namespaces.push({ id: 2, prefix: 'shop42', domain: 'mail.acme.example', status: 'active' });
    const qi = client();
    const why =
      '"shop42" is your namespace, but it has a domain of its own (mail.acme.example): on the Free plan, emails go only to the ' +
      'quickinbox.net addresses of your namespaces that have none. Send to an address such as acme7x.qa@quickinbox.net instead.';
    const error = await caught(qi.sendEmail({ to: 'Shop42.QA@quickinbox.net', subject: 'x', text: 'y' }));
    expect(error.code).toBe('FORBIDDEN');
    expect(error.status).toBe(403);
    expect(error.message).toBe(
      'QuickInbox API error (POST /api/business/mail/send: HTTP 403): On the Free plan, "to" must be an address under one of your own ' +
        `namespaces (yourprefix.anything@quickinbox.net). Upgrade to send to other addresses.\n${why}`,
    );
    expect(error.details?.response).toMatchObject({ upgradeRequired: true });
    // At its own domain, too, and without a dot.
    for (const to of ['shop42.qa@mail.acme.example', 'shop42@mail.acme.example']) {
      const atOwn = await caught(qi.sendEmail({ to, subject: 'x', text: 'y' }));
      expect(atOwn.message).toContain('"to" must also be an address on quickinbox.net');
      expect(atOwn.message).toContain(why);
    }
    // Another account's namespace, an address that isn't one, another domain, or the prefix alone
    // on quickinbox.net: QuickInbox's own words are enough.
    for (const to of ['zz9other.qa@quickinbox.net', 'someone@example.com', 'shop42.qa@other.example', 'shop42@quickinbox.net']) {
      const other = await caught(qi.sendEmail({ to, subject: 'x', text: 'y' }));
      expect(other.code).toBe('FORBIDDEN');
      expect(other.message).not.toContain('has a domain of its own');
    }
    // All of them have one: the error says to add one that has none.
    for (const ns of mock.namespaces) if (ns.prefix === 'acme7x') ns.domain = 'mail.other.example';
    const none = await caught(qi.sendEmail({ from: 'shop42.sender@mail.acme.example', to: 'shop42.qa@quickinbox.net', subject: 'x', text: 'y' }));
    expect(none.message).toContain(
      'All your namespaces have one: add a namespace that has none in the Workspace (https://quickinbox.net/business-workspace), and send to its addresses.',
    );
  });

  test('a send refused for another reason gets no hint about domains, and no namespace lookup', async ({ client, mock }) => {
    mock.namespaces.push({ id: 2, prefix: 'shop42', domain: 'mail.acme.example', status: 'active' });
    const qi = client();
    const lookups = (): number => mock.requests.filter((r) => r.path === '/api/business/namespaces').length;
    await qi.getNamespace();
    const before = lookups();
    mock.planned.push({ status: 403, path: '/api/business/mail/send', body: { error: 'This API key cannot send email.' } });
    const error = await caught(qi.sendEmail({ to: 'shop42.qa@quickinbox.net', subject: 'x', text: 'y' }));
    expect(error.code).toBe('FORBIDDEN');
    expect(error.message).toContain('This API key cannot send email.');
    expect(error.message).not.toContain('has a domain of its own');
    expect(lookups()).toBe(before);
  });

  test('the lookup for that hint has one try, and never holds up the refusal', async ({ client, mock }) => {
    mock.namespaces.push({ id: 2, prefix: 'shop42', domain: 'mail.acme.example', status: 'active' });
    const qi = client();
    const lookups = (): number => mock.requests.filter((r) => r.path === '/api/business/namespaces').length;
    await qi.getNamespace();
    // A server error: no retry, and the refusal stays as QuickInbox gave it.
    let before = lookups();
    mock.planned.push({ status: 500, path: '/api/business/namespaces', body: { error: 'down' } });
    const failed = await caught(qi.sendEmail({ to: 'shop42.qa@quickinbox.net', subject: 'x', text: 'y' }));
    expect(failed.code).toBe('FORBIDDEN');
    expect(failed.message).not.toContain('has a domain of its own');
    expect(lookups() - before).toBe(1);
    // A rate limit is not waited out.
    before = lookups();
    mock.planned.push({ status: 429, path: '/api/business/namespaces', headers: { 'retry-after': '30' }, body: { error: 'Too many requests.' } });
    let started = Date.now();
    const limited = await caught(qi.sendEmail({ to: 'shop42.qa@quickinbox.net', subject: 'x', text: 'y' }));
    expect(limited.message).not.toContain('has a domain of its own');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(lookups() - before).toBe(1);
    // An answer that is slow to come is given up after a few seconds.
    mock.planned.push({ status: 200, path: '/api/business/namespaces', delayMs: 20_000, body: { namespaces: [] } });
    started = Date.now();
    const slow = await caught(qi.sendEmail({ to: 'shop42.qa@quickinbox.net', subject: 'x', text: 'y' }));
    expect(slow.code).toBe('FORBIDDEN');
    expect(slow.message).not.toContain('has a domain of its own');
    expect(Date.now() - started).toBeGreaterThanOrEqual(4500);
    expect(Date.now() - started).toBeLessThan(8000);
  });

  test('a send that QuickInbox queues (HTTP 202) says so, and still arrives', async ({ client, mock }) => {
    mock.sendQueued = true;
    const qi = client();
    const inbox = await qi.createInbox();
    expect((await qi.sendEmail({ to: inbox.address, subject: 'Queued', text: 'code 909090' })).queued).toBe(true);
    expect(await inbox.waitForCode()).toBe('909090');
  });

  test('sendEmail is never retried: a server error or a lost answer could otherwise send it twice', async ({ client, mock }) => {
    const qi = client();
    const inbox = await qi.createInbox();
    const sends = (): number => mock.requests.filter((r) => r.method === 'POST' && r.path === '/api/business/mail/send').length;

    mock.planned.push({ status: 503, path: '/api/business/mail/send', body: { error: 'Sending is temporarily unavailable. Please try again shortly.' } });
    const serverError = await caught(qi.sendEmail({ to: inbox.address, subject: 'once', text: 'one' }));
    expect(serverError.code).toBe('SERVER_ERROR');
    expect(sends()).toBe(1);

    mock.planned.push({ status: 0, path: '/api/business/mail/send', dropAfterAction: true });
    const lost = await caught(qi.sendEmail({ to: inbox.address, subject: 'lost answer', text: 'two' }));
    expect(lost.code).toBe('NETWORK_ERROR');
    expect(lost.message).toContain('The request may still have gone through');
    expect(lost.details?.mayHaveGoneThrough).toBe(true);
    expect(sends()).toBe(2);
    // It really was sent once.
    expect((await inbox.waitForEmail()).subject).toBe('lost answer');
  });

  test('a send can be cancelled', async ({ client, mock }) => {
    const qi = client();
    const inbox = await qi.createInbox();
    mock.latencyMs = 2000;
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('changed my mind')), 200);
    const error = await caught(qi.sendEmail({ to: inbox.address, subject: 'x', text: 'y', signal: controller.signal }));
    expect(error.code).toBe('ABORTED');
    // It was on its way: it may have reached QuickInbox.
    expect(error.message).toContain('The QuickInbox request was cancelled: changed my mind. The request may still have gone through');
    expect(error.details).toEqual({ method: 'POST', path: '/api/business/mail/send', mayHaveGoneThrough: true });

    // Cancelled while it waited out a rate limit: QuickInbox had refused it, so it was not sent.
    mock.latencyMs = 0;
    mock.planned.push({ status: 429, path: '/api/business/mail/send', body: { ...KEY_LIMIT, retryAfter: 30 }, headers: { 'retry-after': '30' } });
    const pausing = new AbortController();
    setTimeout(() => pausing.abort(new Error('enough')), 300);
    const paused = await caught(qi.sendEmail({ to: inbox.address, subject: 'x', text: 'y', signal: pausing.signal }));
    expect(paused.code).toBe('ABORTED');
    expect(paused.message).toBe('The QuickInbox request was cancelled: enough.');
    expect(paused.details?.mayHaveGoneThrough).toBeUndefined();
  });

  test("a send cancelled with another call's error as the reason still says it was cancelled, and that it may have gone through", async ({ client, mock }) => {
    const qi = client();
    const inbox = await qi.createInbox();
    // Such as a wait's TIMEOUT, used to stop the send that goes with it: several lines, ending in a full stop.
    const waitFailed = new QuickInboxError('No email arrived at acme7x.x@quickinbox.net within 1 s.\nTips:\n  - Wait longer.', { code: 'TIMEOUT' });
    mock.latencyMs = 2000;
    const controller = new AbortController();
    setTimeout(() => controller.abort(waitFailed), 200);
    const error = await caught(qi.sendEmail({ to: inbox.address, subject: 'x', text: 'y', signal: controller.signal }));
    expect(error).not.toBe(waitFailed);
    expect(error.code).toBe('ABORTED');
    expect(error.message).toMatch(/^The QuickInbox request was cancelled: No email arrived at acme7x\.x@quickinbox\.net within 1 s\. The request may still have gone through/);
    expect(error.details).toEqual({ method: 'POST', path: '/api/business/mail/send', mayHaveGoneThrough: true });
    expect(error.cause).toBe(waitFailed);
  });
});
