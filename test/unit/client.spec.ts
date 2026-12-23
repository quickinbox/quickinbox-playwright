import { inspect } from 'node:util';
import { codeNumber, formatDuration, longerTimeout, sleep, timeWords } from '../../src/util.js';
import { QuickInbox } from '../../src/client.js';
import { Attachment, Email } from '../../src/email.js';
import { isQuickInboxError, QuickInboxError } from '../../src/errors.js';
import { Inbox } from '../../src/inbox.js';
import { Phone, SmsClient, SmsMessage } from '../../src/sms.js';
import { TEST_KEY } from '../support/mock-server.js';
import { caught, expect, test } from '../support/setup.js';

test.describe('API key', () => {
  test('a missing API key explains where to get one', async ({ mock }) => {
    const error = await caught(new QuickInbox({ baseUrl: mock.url }).createInbox());
    expect(error.code).toBe('MISSING_API_KEY');
    expect(error.message).toContain('QUICKINBOX_API_KEY');
    expect(error.message).toContain('https://quickinbox.net/business-signup?utm_source=github&utm_medium=plugin');
    expect(error.message).toContain('API Keys, Create API key.');
    expect(mock.requests).toHaveLength(0);
  });

  test('reads the key from QUICKINBOX_API_KEY and sends it as X-API-Key', async ({ mock }) => {
    process.env.QUICKINBOX_API_KEY = `  ${TEST_KEY}  `;
    const inbox = await new QuickInbox({ baseUrl: mock.url }).createInbox();
    expect(inbox.address).toMatch(/^acme7x\.[a-z]{10}@quickinbox\.net$/);
    expect(mock.requests[0]?.apiKey).toBe(TEST_KEY);
    expect(mock.requests[0]?.userAgent).toMatch(/^quickinbox-playwright\//);
  });

  test('a wrong key gives INVALID_API_KEY with a hint, and never shows the key', async ({ mock }) => {
    const error = await caught(new QuickInbox({ apiKey: 'qk_live_wrong_secret_value', baseUrl: mock.url }).createInbox());
    expect(error.code).toBe('INVALID_API_KEY');
    expect(error.status).toBe(401);
    expect(error.message).toContain('QuickInbox refused the API key (GET /api/business/namespaces: Not signed in). Check the apiKey option');
    expect(error.message).not.toContain('.).');
    expect(error.message).toContain('the apiKey option');
    expect(error.message).toContain('https://quickinbox.net/business-workspace');
    expect(error.message).not.toContain('wrong_secret');
    expect(JSON.stringify(error.details)).not.toContain('wrong_secret');
  });

  test('a key with a space or line break inside is refused before anything is sent, without showing it', async ({ mock }) => {
    const spaced = await caught(new QuickInbox({ apiKey: 'qk_live_abc secretpart', baseUrl: mock.url }).listNamespaces());
    expect(spaced.code).toBe('INVALID_API_KEY');
    expect(spaced.message).toContain('the apiKey option');
    expect(spaced.message).not.toContain('secretpart');
    process.env.QUICKINBOX_API_KEY = 'qk_live_abc\nsecretpart';
    const broken = await caught(new QuickInbox({ baseUrl: mock.url }).listNamespaces());
    expect(broken.code).toBe('INVALID_API_KEY');
    expect(broken.message).toContain('QUICKINBOX_API_KEY');
    expect(broken.message).not.toContain('secretpart');
    expect(mock.requests).toHaveLength(0);
  });
});

test.describe('options', () => {
  test('bad options are refused at once', () => {
    const refused = (options: unknown, text: RegExp): void => {
      expect(() => new QuickInbox(options as never)).toThrow(text);
    };
    refused({ timeout: -1 }, /"timeout" must be a number of milliseconds \(0 or more\), got -1/);
    refused({ timeout: Number.NaN }, /"timeout".*got NaN/);
    refused({ timeout: '5000' }, /"timeout".*got the text "5000"/);
    refused({ timeout: Number.POSITIVE_INFINITY }, /"timeout"/);
    // Every wrong kind of value is named as what it is.
    refused({ timeout: [] }, /^"timeout" must be a number of milliseconds \(0 or more\), got an array\.$/);
    refused({ timeout: {} }, /^"timeout" must be a number of milliseconds \(0 or more\), got an object\.$/);
    refused({ timeout: 10n }, /^"timeout" must be a number of milliseconds \(0 or more\), got bigint 10\.$/);
    refused({ pollInterval: () => 500 }, /^"pollInterval" must be a number of milliseconds from 0 to 2147483647 \(about 24\.9 days\), got a function\.$/);
    refused({ pollInterval: Number.NaN }, /"pollInterval"/);
    refused({ requestTimeout: 0 }, /^"requestTimeout" must be a number of milliseconds from 100 to 2147483647 \(about 24\.9 days\), got 0\.$/);
    refused({ requestTimeout: 50 }, /"requestTimeout"/);
    // Longer than a timer can hold: such a timer would fire at once.
    refused({ requestTimeout: 2 ** 31 }, /"requestTimeout" must be a number of milliseconds from 100 to 2147483647/);
    refused({ pollInterval: 2 ** 31 }, /"pollInterval" must be a number of milliseconds from 0 to 2147483647/);
    expect(() => new QuickInbox({ requestTimeout: 2 ** 31 - 1, pollInterval: 2 ** 31 - 1 })).not.toThrow();
    refused({ apiKey: 123 }, /"apiKey" must be a string/);
    refused({ namespace: ['a'] }, /"namespace" must be a string/);
    // A phone number, or its id as sms.listNumbers() gives it (a number), but not its info itself.
    refused({ phoneNumber: 1.5 }, /^"phoneNumber" must be a phone number such as "\+15551234567", or its id, got number 1\.5\.$/);
    refused({ phoneNumber: -3 }, /"phoneNumber" must be a phone number/);
    refused({ phoneNumber: { id: 7, number: '+15551234567' } }, /, got an object\. Pass info\.number or info\.id, not the number's info itself\.$/);
    expect(() => new QuickInbox({ phoneNumber: 7 })).not.toThrow();
    refused({ fetch: 'fetch' }, /"fetch" must be a function/);
    refused(5, /^new QuickInbox\(\) takes its options as an object, such as \{ namespace: 'my-app' \}, got number 5\.$/);
    refused([], /^new QuickInbox\(\) takes its options as an object, .*got an array\.$/);
    // An API key passed by itself is refused, and never shown.
    refused('qk_live_d0n7sh0w', /^new QuickInbox\(\) takes its options as an object: pass the API key as \{ apiKey \}, or set QUICKINBOX_API_KEY\.$/);
    // null is the same as no options, as for every other method.
    expect(() => new QuickInbox(null as never)).not.toThrow();
  });

  test('a null second argument is the same as none', async ({ mock }) => {
    const qi = new QuickInbox({ apiKey: TEST_KEY, baseUrl: mock.url, namespace: 'acme7x' }, null as never);
    expect((await qi.listNamespaces()).map((ns) => ns.prefix)).toContain('acme7x');
    expect((await qi.createInbox()).address).toMatch(/^acme7x\.[a-z]{10}@quickinbox\.net$/);
  });

  test('timeout 0 means the wait has no time limit of its own', async ({ client, mock }) => {
    const inbox = await client({ timeout: 0 }).createInbox();
    mock.deliverLater(700, 'acme7x', { to: inbox.address.split('@')[0]!, subject: 'late but fine' });
    expect((await inbox.waitForEmail()).subject).toBe('late but fine');
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('enough')), 400);
    const error = await caught(inbox.waitForEmail({ timeout: 0, signal: controller.signal }));
    expect(error.code).toBe('ABORTED');
  });

  test('the base URL must be https (http only for this machine), with no path, password, ? or #', async ({ mock }) => {
    const refused = async (baseUrl: string, text: RegExp, hidden?: string): Promise<void> => {
      const error = await caught(new QuickInbox({ apiKey: TEST_KEY, baseUrl }).listNamespaces());
      expect(error.code).toBe('INVALID_ARGUMENT');
      expect(error.message).toMatch(text);
      if (hidden) expect(error.message).not.toContain(hidden);
    };
    await refused('http://quickinbox.net', /must start with https:\/\/ \(over http the API key would travel unencrypted\)/);
    await refused('ftp://quickinbox.net', /must start with https:\/\//);
    await refused('https://user:hunter2@quickinbox.net', /must not hold a user name or password/, 'hunter2');
    await refused('https://quickinbox.net/?x=1', /must not have a \? or # part/);
    await refused('https://quickinbox.net/#top', /must not have a \? or # part/);
    await refused('https://quickinbox.net/api', /must not have a path/);
    await refused('quickinbox.net', /is not a valid URL/);
    // A trailing slash is fine, and so is http on this machine.
    expect(await new QuickInbox({ apiKey: TEST_KEY, baseUrl: `${mock.url}/` }).listNamespaces()).toHaveLength(1);
    expect(mock.requests).toHaveLength(1);
  });

  test('QUICKINBOX_BASE_URL is used when there is no baseUrl option, and named in its errors', async ({ mock }) => {
    process.env.QUICKINBOX_BASE_URL = mock.url;
    expect(await new QuickInbox({ apiKey: TEST_KEY }).listNamespaces()).toHaveLength(1);
    process.env.QUICKINBOX_BASE_URL = 'http://example.com';
    const error = await caught(new QuickInbox({ apiKey: TEST_KEY }).listNamespaces());
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.message).toContain('QUICKINBOX_BASE_URL');
  });
});

test.describe('namespaces', () => {
  test('an unknown namespace lists the ones the key can use', async ({ client }) => {
    const error = await caught(client({ namespace: 'nope' }).createInbox());
    expect(error.code).toBe('NO_NAMESPACE');
    expect(error.message).toContain('"nope" (from the namespace option)');
    expect(error.message).toContain('acme7x');
  });

  test('QUICKINBOX_NAMESPACE picks the namespace when the option is not set', async ({ client, mock }) => {
    mock.namespaces.push({ id: 2, prefix: 'second', domain: 'quickinbox.net', status: 'active' });
    process.env.QUICKINBOX_NAMESPACE = 'Second';
    const inbox = await client({ namespace: undefined }).createInbox();
    expect(inbox.address).toMatch(/^second\.[a-z]{10}@quickinbox\.net$/);
    process.env.QUICKINBOX_NAMESPACE = 'missing';
    const error = await caught(client({ namespace: undefined }).createInbox());
    expect(error.message).toContain('(from QUICKINBOX_NAMESPACE)');
  });

  test('a turned-off namespace that was asked for by name is refused', async ({ client, mock }) => {
    mock.namespaces = [{ id: 1, prefix: 'acme7x', domain: 'quickinbox.net', status: 'disabled' }];
    const error = await caught(client().createInbox());
    expect(error.code).toBe('NO_NAMESPACE');
    expect(error.message).toContain('is turned off');
  });

  test('an account with no namespace says how to make one', async ({ client, mock }) => {
    mock.namespaces = [];
    const error = await caught(client({ namespace: undefined }).createInbox());
    expect(error.code).toBe('NO_NAMESPACE');
    expect(error.message).toContain('has no namespace yet');
    expect(error.message).toContain('business-workspace');
  });

  test('every namespace turned off: says so', async ({ client, mock }) => {
    mock.namespaces = [{ id: 1, prefix: 'acme7x', domain: 'quickinbox.net', status: 'disabled' }];
    const error = await caught(client({ namespace: undefined }).createInbox());
    expect(error.message).toContain('Every namespace on this account is turned off (acme7x)');
  });

  test('skips turned-off namespaces and prefers quickinbox.net; custom domains get <namespace>.<tag> addresses', async ({ client, mock }) => {
    mock.namespaces = [
      { id: 1, prefix: 'off1', domain: 'quickinbox.net', status: 'disabled' },
      { id: 2, prefix: 'mine', domain: 'mail.acme.example', status: 'active' },
      { id: 3, prefix: 'shared', domain: 'quickinbox.net', status: 'active' },
    ];
    const inbox = await client({ namespace: undefined }).createInbox({ tag: 'fixed-tag' });
    expect(inbox.address).toBe('shared.fixed-tag@quickinbox.net');
    const own = await client({ namespace: 'mine' }).createInbox({ tag: 'hello' });
    expect(own.address).toBe('mine.hello@mail.acme.example');
  });

  test('labels become part of the address, with a random end', async ({ client }) => {
    const inbox = await client().createInbox({ label: 'Café: sends a CODE ✓ (Ünïcode)' });
    expect(inbox.address).toMatch(/^acme7x\.cafe-sends-a-code-[a-z]{8}@quickinbox\.net$/);
    const cut = await client().createInbox({ label: 'Sign up: sends a CODE and more words' });
    expect(cut.address).toMatch(/^acme7x\.sign-up-sends-a-code-and-[a-z]{8}@quickinbox\.net$/);
    const long = await client().createInbox({ label: 'x'.repeat(200) });
    expect(long.address.split('@')[0]!.length).toBeLessThanOrEqual(64);
  });

  test('a bad or too long tag is refused', async ({ client }) => {
    expect((await caught(client().createInbox({ tag: 'has space' }))).code).toBe('INVALID_ARGUMENT');
    expect((await caught(client().createInbox({ tag: '-starts-with-dash' }))).code).toBe('INVALID_ARGUMENT');
    // Two dots in a row: mail servers refuse the address.
    const dots = await caught(client().createInbox({ tag: 'smoke..test' }));
    expect(dots.code).toBe('INVALID_ARGUMENT');
    expect(dots.message).toContain('with no two dots in a row');
    expect((await client().createInbox({ tag: 'smoke.test' })).address).toBe('acme7x.smoke.test@quickinbox.net');
    const long = await caught(client().createInbox({ tag: 'a'.repeat(60) }));
    expect(long.code).toBe('INVALID_ARGUMENT');
    expect(long.message).toContain('64 characters');
    expect((await caught(client().createInbox({ label: 42 as never }))).code).toBe('INVALID_ARGUMENT');
  });

  test('looks up the namespace once per key, and tries again after a failed lookup', async ({ client, mock }) => {
    mock.planned.push({ status: 403, path: '/api/business/namespaces', body: { error: 'Forbidden for now.' } });
    expect((await caught(client().createInbox())).code).toBe('FORBIDDEN');
    const qi = client();
    await qi.createInbox();
    await qi.createInbox();
    await client().createInbox();
    expect(mock.requests.filter((r) => r.path === '/api/business/namespaces')).toHaveLength(2);
  });
});

test.describe('namespace lookups and fetch', () => {
  test('a stub fetch set up later never hands an older client its namespace', async ({ client }) => {
    const real = client({ namespace: undefined });
    await real.listNamespaces();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === '/api/business/namespaces') {
        return new Response(JSON.stringify({ namespaces: [{ id: 9, prefix: 'fake1', domain: 'quickinbox.net', status: 'active' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json', date: new Date().toUTCString() },
        });
      }
      return realFetch(input, init);
    }) as typeof fetch;
    try {
      // A client made while the stub is in place uses the stub...
      expect((await client({ namespace: undefined }).getNamespace()).prefix).toBe('fake1');
      // ...but the first client keeps the fetch it started with, and its own lookup.
      expect((await real.getNamespace()).prefix).toBe('acme7x');
      expect((await real.createInbox()).address).toMatch(/^acme7x\./);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('a lookup made with the key a client started with is never given to a client that uses the key QUICKINBOX_API_KEY was changed to', async () => {
    const first = 'qk_live_first_key_0123456789';
    const second = 'qk_live_second_key_0123456789';
    const keysSeen: string[] = [];
    // One fetch and one base URL for both keys: each key's account has a namespace of its own.
    const stub = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const key = new Headers(init?.headers).get('x-api-key') ?? '';
      keysSeen.push(key);
      const prefix = key === first ? 'first7' : 'second7';
      return new Response(JSON.stringify({ namespaces: [{ id: 1, prefix, domain: 'quickinbox.net', status: 'active' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json', date: new Date().toUTCString() },
      });
    }) as typeof fetch;
    process.env.QUICKINBOX_API_KEY = first;
    const early = new QuickInbox({ fetch: stub });
    await early.listNamespaces();
    process.env.QUICKINBOX_API_KEY = second;
    // The first client keeps the key it started with, and so does its lookup...
    expect((await early.getNamespace()).prefix).toBe('first7');
    // ...which a client that uses the new key doesn't get: it looks up its own.
    const late = new QuickInbox({ fetch: stub });
    expect((await late.getNamespace()).prefix).toBe('second7');
    expect(keysSeen).toEqual([first, first, second]);
  });
});

test.describe('answers that are not what the API sends', () => {
  test('a page that is not JSON (a proxy or sign-in page) is a SERVER_ERROR saying so', async ({ client, mock }) => {
    mock.planned.push({
      status: 200,
      path: '/api/business/namespaces',
      body: Buffer.from('<html><body>Please sign in to the proxy</body></html>'),
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
    const error = await caught(client().listNamespaces());
    expect(error.code).toBe('SERVER_ERROR');
    expect(error.message).toContain('text/html instead of JSON');
    expect(error.message).toContain('Please sign in to the proxy');
  });

  test('JSON without the expected list is a SERVER_ERROR naming what was missing', async ({ client, mock }) => {
    mock.planned.push({ status: 200, path: '/api/business/namespaces', body: { ok: true } });
    const error = await caught(client().listNamespaces());
    expect(error.code).toBe('SERVER_ERROR');
    expect(error.message).toContain('without a list of namespaces');
  });

  test('a redirect is reported, never followed', async ({ client, mock }) => {
    mock.planned.push({ status: 302, path: '/api/business/namespaces', body: undefined, headers: { location: 'https://login.example.com/sso?next=1' } });
    const error = await caught(client().listNamespaces());
    expect(error.code).toBe('NETWORK_ERROR');
    expect(error.message).toContain('redirect (HTTP 302) to https://login.example.com');
    expect(error.details?.redirect).toBe(true);
    expect(mock.requests).toHaveLength(1);
    // Where it pointed can repeat the key: it never shows.
    mock.planned.push({ status: 307, path: '/api/business/namespaces', body: undefined, headers: { location: `https://login.example.com/sso?key=${TEST_KEY}` } });
    const echoed = await caught(client().listNamespaces());
    expect(echoed.details?.location).toBe('https://login.example.com/sso?key=[your API key]');
    expect(inspect(echoed, { depth: 10 })).not.toContain(TEST_KEY);
  });

  test('an opaque redirect, which has no status, is still told as a redirect', async ({ mock }) => {
    // A fetch that follows the spec answers redirect: 'manual' with an opaque redirect of status 0.
    const opaque = (async () =>
      ({ type: 'opaqueredirect', status: 0, ok: false, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) }) as unknown as Response) as typeof fetch;
    const error = await caught(new QuickInbox({ apiKey: TEST_KEY, baseUrl: mock.url, namespace: 'acme7x', fetch: opaque }).listNamespaces());
    expect(error.code).toBe('NETWORK_ERROR');
    expect(error.message).toContain(`answered GET /api/business/namespaces with a redirect instead of an answer.`);
    expect(error.message).not.toContain('HTTP');
    expect(error.status).toBeUndefined();
    expect(error.details?.redirect).toBe(true);
  });
});

test.describe('times', () => {
  test('durations read the same however close to a unit edge they are', () => {
    expect(formatDuration(999.4)).toBe('999 ms');
    expect(formatDuration(999.6)).toBe('1 s');
    expect(formatDuration(1049)).toBe('1 s');
    expect(formatDuration(1050)).toBe('1.1 s');
    expect(formatDuration(59_950)).toBe('60 s');
    expect(formatDuration(119_940)).toBe('119.9 s');
    expect(formatDuration(119_960)).toBe('2 min');
    expect(formatDuration(7_199_999)).toBe('2 h');
    expect(formatDuration(47.96 * 3_600_000)).toBe('2 days');
    expect(formatDuration(2 ** 31 - 1)).toBe('24.9 days');
  });

  test('the tips for more time name more than the wait or the test had', () => {
    expect(codeNumber(240_000)).toBe('240_000');
    expect(codeNumber(5000)).toBe('5_000');
    expect(codeNumber(900)).toBe('900');
    // At least 2 minutes, and twice what the wait had, in whole tens of seconds.
    expect(longerTimeout(5000)).toBe('{ timeout: 120_000 }');
    expect(longerTimeout(60_000)).toBe('{ timeout: 120_000 }');
    expect(longerTimeout(65_000)).toBe('{ timeout: 130_000 }');
    expect(longerTimeout(150_000)).toBe('{ timeout: 300_000 }');
    expect(longerTimeout(Number.POSITIVE_INFINITY)).toBe('{ timeout: 120_000 }');
    expect(timeWords(undefined)).toEqual({ who: 'the test', timeout: "the test's own timeout", tip: 'give the test more time with test.setTimeout(120_000) or test.slow()' });
    expect(timeWords({ kind: 'test', ms: 30_000 }).tip).toBe("give the test more time with test.setTimeout(120_000) or test.slow() (the test's timeout is 30 s now)");
    expect(timeWords({ kind: 'test', ms: 120_000 }).tip).toBe("give the test more time with test.setTimeout(240_000) or test.slow() (the test's timeout is 2 min now)");
  });

  test('the tip for more time names the fixture or hook whose own timeout ran out, and leaves out test.slow() once the test is slow', () => {
    // Playwright (1.59 and later) makes a test slow only once: a second test.slow() gives it no more time.
    expect(timeWords({ kind: 'test', ms: 4500, slow: true }).tip).toBe(
      "give the test more time with test.setTimeout(120_000) (the test's timeout is 4.5 s now, and the test is already slow)",
    );
    expect(timeWords({ kind: 'test', slow: true }).tip).toBe('give the test more time with test.setTimeout(120_000) (the test is already slow)');
    // A fixture with a timeout of its own runs on it, whatever the test's timeout is.
    expect(timeWords({ kind: 'fixture', ms: 5000, name: 'signedUp' })).toEqual({
      who: 'the fixture "signedUp"',
      timeout: 'the timeout of the fixture "signedUp"',
      tip: 'give the fixture "signedUp" more time with a larger timeout of its own, such as { timeout: 120_000 } (it is 5 s now)',
    });
    expect(timeWords({ kind: 'fixture', ms: 90_000, name: 'signedUp', slow: true }).tip).toBe(
      'give the fixture "signedUp" more time with a larger timeout of its own, such as { timeout: 180_000 } (it is 90 s now)',
    );
    expect(timeWords({ kind: 'fixture' }).who).toBe('the fixture it runs in');
    // A hook with a time of its own gets more with test.setTimeout() called in it.
    expect(timeWords({ kind: 'hook', ms: 4000, name: 'afterEach hook' })).toEqual({
      who: 'the afterEach hook',
      timeout: 'the timeout of the afterEach hook',
      tip: 'give the afterEach hook more time with test.setTimeout(120_000) at its start (its timeout is 4 s now)',
    });
    expect(timeWords({ kind: 'hook' }).tip).toBe('give the hook more time with test.setTimeout(120_000) at its start');
  });

  test('a pause longer than a timer can hold is set in parts, so it never ends early', async () => {
    const realSetTimeout = globalThis.setTimeout;
    const asked: number[] = [];
    // Only the parts of this pause pass at once; every other timer runs as it is.
    globalThis.setTimeout = ((handler: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
      if (ms !== 2 ** 31 - 1 && ms !== 5001) return realSetTimeout(handler, ms, ...rest);
      asked.push(ms);
      return realSetTimeout(handler, 1, ...rest);
    }) as typeof setTimeout;
    try {
      await sleep(2 ** 31 + 5000);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(asked).toEqual([2 ** 31 - 1, 5001]);
  });
});

test.describe('objects this package makes itself', () => {
  test('made with new and wrong arguments, they fail with INVALID_ARGUMENT and say where to get one', () => {
    const refused = (make: () => unknown, text: string): void => {
      let error: unknown;
      try {
        make();
      } catch (thrown) {
        error = thrown;
      }
      expect(isQuickInboxError(error, 'INVALID_ARGUMENT')).toBe(true);
      expect((error as Error).message).toBe(text);
    };
    const email = 'An Email is made by this package: get emails from an inbox, with inbox.waitForEmail() or inbox.getEmails(), or by id with quickinbox.getEmail(id).';
    refused(() => new Email(undefined as never, undefined as never), email);
    refused(() => new Email({ id: 'x' } as never, null as never), email);
    refused(() => new Email({} as never, {} as never), email);
    refused(() => new Email({ id: '1' } as never, { namespace: 7 } as never), email);
    refused(() => new Attachment(undefined as never, undefined as never), "An Attachment is made by this package: get an email's files as email.attachments.");
    refused(() => new Attachment({ id: 'a' } as never, 'download' as never), "An Attachment is made by this package: get an email's files as email.attachments.");
    refused(
      () => new SmsMessage('Your code is 123456' as never, '+15551234567'),
      'An SmsMessage is made by this package: get text messages from a phone, with phone.waitForSms() or phone.getMessages().',
    );
    refused(() => new Phone(undefined as never, undefined as never, undefined as never), 'A Phone is made by this package: get one with quickinbox.sms.getPhone().');
    refused(() => new SmsClient(undefined as never), 'An SmsClient is made by this package: use quickinbox.sms of a new QuickInbox().');
    refused(
      () => new Inbox(undefined as never, undefined as never, 'acme7x.x@quickinbox.net', undefined as never),
      'An Inbox is made by this package: get one with quickinbox.createInbox() or quickinbox.inbox(address).',
    );
  });

  test("an email whose list of files holds a broken entry keeps the others, and doesn't fail", () => {
    const raw = { id: 'e1', subject: 'Files', attachments: [null, 'x', [], { id: 'a1', filename: 'invoice.pdf', contentType: 'application/pdf', size: 12 }] };
    const email = new Email(raw as never, { namespace: 'acme7x' });
    expect(email.attachments.map((a) => a.filename)).toEqual(['invoice.pdf']);
  });

  test('a QuickInboxError of your own can be made in JavaScript without options', () => {
    const plain = new QuickInboxError('Something is wrong', undefined as never);
    expect(plain.message).toBe('Something is wrong');
    expect(plain.code).toBe('INVALID_ARGUMENT');
    expect(isQuickInboxError(plain)).toBe(true);
    expect(new QuickInboxError('x', null as never).code).toBe('INVALID_ARGUMENT');
    expect(new QuickInboxError('x', { code: 'TIMEOUT' }).code).toBe('TIMEOUT');
    const cause = new Error('inner');
    expect(new QuickInboxError('x', { code: 'NETWORK_ERROR', cause }).cause).toBe(cause);
  });
});
