import { QuickInbox } from '../../src/client.js';
import type { Runtime } from '../../src/context.js';
import { STORED_PART_LIMIT } from '../../src/email.js';
import type { QuickInboxError } from '../../src/errors.js';
import { answerLines, newHealth } from '../../src/inbox.js';
import { TEST_KEY, type LoggedRequest, type MockQuickInbox } from '../support/mock-server.js';
import { atMsIntoServerSecond, caught, expect, localPart, narrowClock, test, waitChecks } from '../support/setup.js';

/** A client as the fixtures make it, in a test whose time left is whatever `left()` says. */
function withTestTime(mock: MockQuickInbox, left: () => number): QuickInbox {
  const runtime: Runtime = { step: (_title, body) => body(), remainingMs: left };
  return new QuickInbox({ apiKey: TEST_KEY, baseUrl: mock.url, namespace: 'acme7x', pollInterval: 200, timeout: 5000 }, { runtime });
}

/** Waits until this machine's clock is `ms` into a second. */
async function atMsIntoSecond(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, (1000 + ms - (Date.now() % 1000)) % 1000));
}

/**
 * A fetch that, once `slow.on` is set, holds back the answer to each request whose URL `matches`
 * for `ms`, as a slow QuickInbox would, and gives up when the request is cancelled, as fetch does.
 * `slow.held` counts the requests it held back.
 */
function slowFetch(matches: (url: string) => boolean, ms: number): { fetch: typeof fetch; slow: { on: boolean; held: number } } {
  const slow = { on: false, held: 0 };
  const slowed = (async (input: string | URL | Request, init?: RequestInit) => {
    if (slow.on && matches(String(input))) {
      slow.held++;
      await new Promise<void>((resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) return reject(signal.reason);
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
      });
    }
    return fetch(input, init);
  }) as typeof fetch;
  return { fetch: slowed, slow };
}

test.describe('waiting for email', () => {
  test('waits for an email and reads it whole', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const local = localPart(inbox.address);
    mock.deliverLater(600, 'acme7x', {
      to: local,
      from: 'hello@app.example',
      subject: 'Confirm your email',
      text: 'Your verification code is 739201.',
      html: '<p>Your verification code is <b>739201</b>.</p><a href="https://app.example/verify?t=abcdef0123456789xyz">Verify</a>',
    });
    const email = await inbox.waitForEmail();
    expect(email.subject).toBe('Confirm your email');
    expect(email.to).toBe(inbox.address);
    expect(email.from).toBe('hello@app.example');
    expect(email.text).toContain('739201');
    expect(email.html).toContain('<b>739201</b>');
    expect(email.code).toBe('739201');
    expect(email.link).toBe('https://app.example/verify?t=abcdef0123456789xyz');
    expect(email.header('Message-ID')).toMatch(/@example\.com>$/);
    expect(email.truncated).toBe(false);
    expect(Math.abs(email.receivedAt.getTime() - Date.now())).toBeLessThan(5_000);
    expect(waitChecks(mock)[0]?.query).toMatchObject({ namespace: 'acme7x', to: local, view: 'list', limit: '100', offset: '0' });
  });

  test('waitForCode and waitForLink return the value', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const local = localPart(inbox.address);
    mock.deliver('acme7x', { to: local, subject: 'Welcome!', text: 'Thanks for joining. No code here.' });
    mock.deliverLater(400, 'acme7x', { to: local, subject: 'Your code', text: 'Code: 551230' });
    expect(await inbox.waitForCode()).toBe('551230');
    mock.deliver('acme7x', {
      to: local,
      subject: 'Reset your password',
      html: '<a href="https://app.example/privacy">Privacy</a> <a href="https://app.example/reset?token=Zx81kq2LmPq9Tt">Reset password</a>',
    });
    expect(await inbox.waitForLink()).toBe('https://app.example/reset?token=Zx81kq2LmPq9Tt');
  });

  test('each wait gives the next email, oldest first', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const local = localPart(inbox.address);
    mock.deliver('acme7x', { to: local, subject: 'first' });
    mock.deliver('acme7x', { to: local, subject: 'second' });
    expect((await inbox.waitForEmail()).subject).toBe('first');
    expect((await inbox.waitForEmail()).subject).toBe('second');
    expect((await inbox.waitForEmail({ includeSeen: true })).subject).toBe('first');
    const error = await caught(inbox.waitForEmail({ timeout: 600 }));
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toContain('an earlier wait on this inbox already returned it');
  });

  test('two waits at the same time never return the same email', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const local = localPart(inbox.address);
    mock.deliver('acme7x', { to: local, subject: 'one', text: 'code 111111' });
    mock.deliverLater(500, 'acme7x', { to: local, subject: 'two', text: 'code 222222' });
    const [a, b] = await Promise.all([inbox.waitForEmail(), inbox.waitForEmail()]);
    expect([a.subject, b.subject].sort()).toEqual(['one', 'two']);
    const codes = await Promise.all([
      inbox.waitForCode({ includeSeen: true }),
      inbox.waitForCode({ includeSeen: true }),
    ]);
    // includeSeen waits do not claim emails: both may read the oldest.
    expect(codes).toEqual(['111111', '111111']);
  });

  test('filters by subject, sender, body and a custom check', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const local = localPart(inbox.address);
    mock.deliver('acme7x', { to: local, subject: 'Newsletter', from: 'news@app.example', text: 'Hello' });
    mock.deliver('acme7x', { to: local, subject: 'Login alert', from: 'security@app.example', text: 'New sign-in from Chrome' });
    mock.deliver('acme7x', { to: local, subject: 'Login alert', from: 'security@app.example', text: 'New sign-in from Firefox' });
    expect((await inbox.waitForEmail({ subject: /login/i, body: 'firefox' })).text).toContain('Firefox');
    expect((await inbox.waitForEmail({ from: 'news@' })).subject).toBe('Newsletter');
    expect((await inbox.waitForEmail({ filter: (e) => e.text.includes('Chrome') })).text).toContain('Chrome');
  });

  test('bad filters are refused at once', async ({ client }) => {
    const inbox = await client().createInbox();
    expect((await caught(inbox.waitForEmail({ subject: 42 as never }))).code).toBe('INVALID_ARGUMENT');
    expect((await caught(inbox.waitForEmail({ filter: 'yes' as never }))).code).toBe('INVALID_ARGUMENT');
    expect((await caught(inbox.waitForEmail({ timeout: -5 }))).code).toBe('INVALID_ARGUMENT');
    expect((await caught(inbox.waitForEmail({ since: 'yesterday' as never }))).code).toBe('INVALID_ARGUMENT');
  });

  test('ignores mail to other addresses (when the API does not filter by address)', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.deliver('acme7x', { to: 'acme7x.someone-else', subject: 'not mine', text: 'code 111111' });
    mock.deliverLater(300, 'acme7x', { to: localPart(inbox.address), subject: 'mine', text: 'code 222222' });
    expect(await inbox.waitForCode()).toBe('222222');
  });

  test('works when the API filters by address', async ({ client, mock }) => {
    mock.supportsToFilter = true;
    const inbox = await client().createInbox();
    mock.deliver('acme7x', { to: 'acme7x.someone-else', subject: 'not mine' });
    mock.deliverLater(300, 'acme7x', { to: localPart(inbox.address), subject: 'mine' });
    expect((await inbox.waitForEmail()).subject).toBe('mine');
  });

  test('pages through a busy namespace', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'oldest and mine', text: 'PIN 4321' });
    for (let i = 0; i < 250; i++) mock.deliver('acme7x', { to: `acme7x.other${i}`, subject: `noise ${i}` });
    expect(await inbox.waitForCode()).toBe('4321');
    // While the emails are recent (one stored late may still come in below), a page starts 2 places early.
    expect(waitChecks(mock).map((r) => r.query.offset).slice(0, 3)).toEqual(['0', '98', '196']);
  });

  test('a short page (the API can end a page early) moves the next page on by what it really held', async ({ client, mock }) => {
    mock.maxPageSize = 60;
    const inbox = await client().createInbox();
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'mine, behind 70 newer ones', text: 'PIN 8642' });
    for (let i = 0; i < 70; i++) mock.deliver('acme7x', { to: `acme7x.other${i}`, subject: `noise ${i}` });
    expect(await inbox.waitForCode()).toBe('8642');
    expect(waitChecks(mock).map((r) => r.query.offset)).toEqual(['0', '58']);
  });

  test('mail deleted between two pages of a listing hides none of the older emails, and they keep their order', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const local = localPart(inbox.address);
    // Two emails a second, the first one alone, so "Mine 59" and "Mine 60" share a second.
    for (let i = 0; i < 150; i++) mock.deliver('acme7x', { to: local, subject: `Mine ${i}`, receivedAt: mock.nowSeconds() - 300 + Math.floor((i + 1) / 2) });
    const theirs = Array.from({ length: 10 }, (_, i) => mock.deliver('acme7x', { to: 'acme7x.other-test', subject: `Theirs ${i}` }));
    // Another test's deleteEmails() removes its 10 newer emails while this listing is between its
    // first page and its second: every older email moves up 10 places, past the second page's start.
    mock.onRequest = (request: LoggedRequest) => {
      if (request.path !== '/api/business/mail' || request.query.offset !== '100') return;
      mock.mail.set('acme7x', mock.mail.get('acme7x')!.filter((email) => !theirs.includes(email)));
      mock.onRequest = undefined;
    };
    const emails = await inbox.getEmails({ since: Date.now() - 600_000 });
    expect(emails.map((email) => email.subject)).toEqual(Array.from({ length: 150 }, (_, i) => `Mine ${i}`));
    // The second page started past what was read: the third starts as many places early again.
    expect(mock.requests.filter((r) => r.path === '/api/business/mail').map((r) => r.query.offset)).toEqual(['0', '100', '80']);
  });

  test('emails deleted above where a listing got to, while as many stored late come in below it, hide no email', async ({ client, mock }) => {
    mock.maxPageSize = 7;
    const inbox = await client().createInbox();
    const local = localPart(inbox.address);
    // Moves up by 1 (the page that starts 2 places early still holds an email read already), and
    // by 3 (it holds none: the listing reads the list from its top again).
    for (const [gone, offsets] of [[1, ['0', '5']], [3, ['0', '5', '0', '5']]] as const) {
      mock.mail.set('acme7x', []);
      const s = mock.nowSeconds();
      // Newest first: 7 emails of other tests, then this inbox's, then 3 older ones.
      for (let i = 0; i < 3; i++) mock.deliver('acme7x', { to: 'acme7x.older', subject: `Older ${i}`, receivedAt: s - 2 });
      mock.deliver('acme7x', { to: local, subject: 'Mine', receivedAt: s - 1 });
      const theirs = Array.from({ length: 7 }, (_, i) => mock.deliver('acme7x', { to: `acme7x.other-${i}`, subject: `Theirs ${i}`, receivedAt: s }));
      // Between the first page and the second, some of those 7 go, and as many emails received
      // before this inbox's but stored only now come in below it: the list is as long as it was.
      let lists = 0;
      const before = mock.requests.length;
      mock.onRequest = (request: LoggedRequest) => {
        if (request.method !== 'GET' || request.path !== '/api/business/mail' || request.query.to === undefined || ++lists !== 2) return;
        const doomed = theirs.slice(2, 2 + gone);
        mock.mail.set('acme7x', mock.mail.get('acme7x')!.filter((email) => !doomed.includes(email)));
        for (let i = 0; i < gone; i++) mock.deliver('acme7x', { to: 'acme7x.late', subject: `Stored late ${i}`, receivedAt: s - 3 });
      };
      try {
        expect((await inbox.getEmails()).map((email) => email.subject)).toEqual(['Mine']);
        expect(mock.requests.slice(before).filter((r) => r.path === '/api/business/mail').map((r) => r.query.offset)).toEqual(offsets);
      } finally {
        mock.onRequest = undefined;
      }
    }
  });

  test('emails deleted below where a listing got to, between its pages, cost it no list request more', async ({ client, mock }) => {
    mock.maxPageSize = 7;
    const inbox = await client().createInbox();
    const local = localPart(inbox.address);
    const s = mock.nowSeconds();
    // Newest first: 7 emails of other tests, then this inbox's, then 3 older ones of another test.
    const older = Array.from({ length: 3 }, (_, i) => mock.deliver('acme7x', { to: 'acme7x.older', subject: `Older ${i}`, receivedAt: s - 2 }));
    mock.deliver('acme7x', { to: local, subject: 'Mine', receivedAt: s - 1 });
    for (let i = 0; i < 7; i++) mock.deliver('acme7x', { to: `acme7x.other-${i}`, subject: `Theirs ${i}`, receivedAt: s });
    // Between the first page and the second, the 3 older ones go: the list is shorter, but nothing
    // above where the listing got to moved, so its second page still holds what was read, and ends it.
    let lists = 0;
    const before = mock.requests.length;
    mock.onRequest = (request: LoggedRequest) => {
      if (request.method !== 'GET' || request.path !== '/api/business/mail' || request.query.to === undefined || ++lists !== 2) return;
      mock.mail.set('acme7x', mock.mail.get('acme7x')!.filter((email) => !older.includes(email)));
    };
    try {
      expect((await inbox.getEmails()).map((email) => email.subject)).toEqual(['Mine']);
      expect(mock.requests.slice(before).filter((r) => r.path === '/api/business/mail').map((r) => r.query.offset)).toEqual(['0', '5']);
    } finally {
      mock.onRequest = undefined;
    }
  });

  test('a listing reads the list through while another test deletes an email between every two of its pages', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const local = localPart(inbox.address);
    for (let i = 0; i < 150; i++) mock.deliver('acme7x', { to: local, subject: `Mine ${i}`, receivedAt: mock.nowSeconds() - 300 + i });
    // Another test's emails, older than every email of this inbox, then newer ones: one of them
    // goes at each list request, as its deleteEmails() works through them one by one.
    const older = Array.from({ length: 100 }, (_, i) => mock.deliver('acme7x', { to: 'acme7x.other-test', subject: `Old ${i}`, receivedAt: mock.nowSeconds() - 500 + i }));
    const newer = Array.from({ length: 100 }, (_, i) => mock.deliver('acme7x', { to: 'acme7x.other-test', subject: `New ${i}`, receivedAt: mock.nowSeconds() - 100 + i }));
    for (const doomed of [older, newer]) {
      mock.onRequest = (request: LoggedRequest) => {
        if (request.method !== 'GET' || request.path !== '/api/business/mail') return;
        const gone = doomed.shift();
        if (gone) mock.mail.set('acme7x', mock.mail.get('acme7x')!.filter((email) => email !== gone));
      };
      const before = mock.requests.length;
      const emails = await inbox.getEmails({ since: Date.now() - 600_000 });
      expect(emails.map((email) => email.subject)).toEqual(Array.from({ length: 150 }, (_, i) => `Mine ${i}`));
      expect(mock.requests.slice(before).filter((r) => r.path === '/api/business/mail').length).toBeLessThanOrEqual(5);
    }
    mock.onRequest = undefined;
  });

  test('a wait finds an email behind hundreds of newer ones while another test deletes emails between its list pages', async ({ client, mock }) => {
    const inbox = await client().createInbox({ tag: 'shared-qa' });
    const local = localPart(inbox.address);
    mock.deliver('acme7x', { to: local, subject: 'Your code', text: 'Your code is 731904', receivedAt: mock.nowSeconds() - 400 });
    for (let i = 0; i < 300; i++) mock.deliver('acme7x', { to: local, subject: `Newsletter ${i}`, receivedAt: mock.nowSeconds() - 300 + i });
    const doomed = Array.from({ length: 50 }, (_, i) => mock.deliver('acme7x', { to: 'acme7x.other-test', subject: `Old ${i}`, receivedAt: mock.nowSeconds() - 500 + i }));
    mock.onRequest = (request: LoggedRequest) => {
      if (request.method !== 'GET' || request.path !== '/api/business/mail') return;
      const gone = doomed.shift();
      if (gone) mock.mail.set('acme7x', mock.mail.get('acme7x')!.filter((email) => email !== gone));
    };
    try {
      expect(await inbox.waitForCode({ subject: 'Your code', since: Date.now() - 600_000, timeout: 8000 })).toBe('731904');
    } finally {
      mock.onRequest = undefined;
    }
  });

  test('when emails are deleted too fast for a listing to read the list whole, it says so, and a wait reads the list again', async ({ client, mock }) => {
    mock.maxPageSize = 10;
    const inbox = await client().createInbox();
    const local = localPart(inbox.address);
    // 600 emails of another test, the oldest ones, that go 10 at each list request (from the
    // oldest on), so that every page may have moved up past the last one; then this inbox's
    // email, behind 50 newer ones.
    const theirs = Array.from({ length: 600 }, (_, i) => mock.deliver('acme7x', { to: 'acme7x.other-test', subject: `Old ${i}`, receivedAt: mock.nowSeconds() - 900 + i }));
    mock.deliver('acme7x', { to: local, subject: 'Your code', text: 'Your code is 552190', receivedAt: mock.nowSeconds() - 200 });
    for (let i = 0; i < 50; i++) mock.deliver('acme7x', { to: 'acme7x.newer-test', subject: `New ${i}`, receivedAt: mock.nowSeconds() - 100 + i });
    const deleting = (requests: number): void => {
      let left = requests;
      mock.onRequest = (request: LoggedRequest) => {
        if (request.method !== 'GET' || request.path !== '/api/business/mail' || left <= 0) return;
        left--;
        const gone = new Set(theirs.splice(0, 10));
        mock.mail.set('acme7x', mock.mail.get('acme7x')!.filter((email) => !gone.has(email)));
      };
    };
    deleting(50);
    const error = await caught(inbox.getEmails({ since: Date.now() - 3600_000 }));
    expect(error.code).toBe('TOO_MANY_EMAILS');
    expect(error.message).toContain('Emails in namespace "acme7x" were deleted so fast while this package read its list of emails since ');
    expect(error.message).toContain('that it could not read it whole (50 pages, ');
    expect(error.message).toContain('Try again once fewer emails are being deleted, or pass a later { since }.');
    expect((error.details as { deletedMeanwhile?: boolean }).deletedMeanwhile).toBe(true);
    // deleteEmails then deletes nothing: the list it would work through is not whole.
    theirs.push(...Array.from({ length: 500 }, (_, i) => mock.deliver('acme7x', { to: 'acme7x.other-test', subject: `Old more ${i}`, receivedAt: mock.nowSeconds() - 1200 + i })));
    deleting(50);
    const removing = await caught(inbox.deleteEmails({ since: Date.now() - 3600_000 }));
    expect(removing.code).toBe('TOO_MANY_EMAILS');
    expect((removing.details as { deletedMeanwhile?: boolean }).deletedMeanwhile).toBe(true);
    expect(mock.requests.some((r) => r.method === 'DELETE')).toBe(false);
    // A wait whose first listing that happened to: the next check reads the whole window again.
    theirs.push(...Array.from({ length: 500 }, (_, i) => mock.deliver('acme7x', { to: 'acme7x.other-test', subject: `Old again ${i}`, receivedAt: mock.nowSeconds() - 1500 + i })));
    deleting(50);
    try {
      expect(await inbox.waitForCode({ subject: 'Your code', since: Date.now() - 3600_000, timeout: 10_000 })).toBe('552190');
    } finally {
      mock.onRequest = undefined;
    }
    // The list really was too long: the window moves on, and the message says so.
    mock.maxPageSize = 2;
    mock.mail.set('acme7x', []);
    for (let i = 0; i < 120; i++) mock.deliver('acme7x', { to: 'acme7x.other-test', subject: `Noise ${i}` });
    const full = await caught(inbox.getEmails());
    expect(full.message).toContain('has more emails since ');
    expect((full.details as { deletedMeanwhile?: boolean }).deletedMeanwhile).toBeUndefined();
  });

  test('after a listing that deletes held back, expectNoEmail checks again, and a later listing that gets through clears it', async ({ client, mock }) => {
    mock.maxPageSize = 10;
    const inbox = await client().createInbox();
    const theirs: Array<ReturnType<MockQuickInbox['deliver']>> = [];
    const deleting = (requests: number): void => {
      theirs.push(...Array.from({ length: 600 }, (_, i) => mock.deliver('acme7x', { to: 'acme7x.other-test', subject: `Old ${i}`, receivedAt: mock.nowSeconds() - 900 + i })));
      let left = requests;
      mock.onRequest = (request: LoggedRequest) => {
        if (request.method !== 'GET' || request.path !== '/api/business/mail' || left <= 0) return;
        left--;
        const gone = new Set(theirs.splice(0, 10));
        mock.mail.set('acme7x', mock.mail.get('acme7x')!.filter((email) => !gone.has(email)));
      };
    };
    try {
      // The first check's listing is held back; the next ones read the list through, and nothing came.
      deleting(50);
      await inbox.expectNoEmail({ since: Date.now() - 3600_000, timeout: 2000 });
      // A wait that times out after that says nothing about emails deleted too fast.
      deleting(50);
      const error = await caught(inbox.waitForEmail({ subject: 'Never sent', since: Date.now() - 3600_000, timeout: 2500 }));
      expect(error.code).toBe('TIMEOUT');
      expect(error.message).not.toContain('deleted so fast');
      expect((error.details as { tooManyEmails?: boolean }).tooManyEmails).toBeUndefined();
    } finally {
      mock.onRequest = undefined;
    }
  });

  test('a wait whose listings deleted emails held back says so when it times out, also when the time cut its last listing', async ({ client, mock }) => {
    mock.maxPageSize = 10;
    const { fetch: slowed, slow } = slowFetch((url) => url.includes('/api/business/mail?'), 400);
    const inbox = await client({ fetch: slowed }).createInbox();
    const theirs = Array.from({ length: 600 }, (_, i) => mock.deliver('acme7x', { to: 'acme7x.other-test', subject: `Old ${i}`, receivedAt: mock.nowSeconds() - 900 + i }));
    // Another test deletes its old emails, 10 at each list request, so the first listing can't read
    // the list through. Then QuickInbox gets slow, and the time runs out in the next listing.
    let lists = 0;
    mock.onRequest = (request: LoggedRequest) => {
      if (request.method !== 'GET' || request.path !== '/api/business/mail') return;
      const gone = new Set(theirs.splice(0, 10));
      mock.mail.set('acme7x', mock.mail.get('acme7x')!.filter((email) => !gone.has(email)));
      if (++lists === 50) slow.on = true;
    };
    try {
      const error = await caught(inbox.waitForEmail({ subject: 'Never sent', since: Date.now() - 3600_000, timeout: 2500 }));
      expect(error.code).toBe('TIMEOUT');
      expect(lists).toBeGreaterThan(50);
      expect(error.message).toContain(
        'Emails in namespace "acme7x" were deleted so fast while a check read its list that it could not read it whole (it read ',
      );
      expect(error.message).toContain('so an email may have been missed.');
      expect(error.message).not.toContain('has more emails since');
      expect((error.details as { tooManyEmails?: boolean }).tooManyEmails).toBe(true);
    } finally {
      mock.onRequest = undefined;
    }
  });

  test('a page that emails deleted meanwhile left empty does not end the listing before its end', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const local = localPart(inbox.address);
    const mine = Array.from({ length: 105 }, (_, i) => mock.deliver('acme7x', { to: local, subject: `Mine ${i}`, receivedAt: mock.nowSeconds() - 300 + i }));
    // The 10 newest go between the first page and the second: the second, at 100, is past the
    // list's new end, but 5 emails are still to read before it.
    mock.onRequest = (request: LoggedRequest) => {
      if (request.path !== '/api/business/mail' || request.query.offset !== '100') return;
      const gone = new Set(mine.slice(-10));
      mock.mail.set('acme7x', mock.mail.get('acme7x')!.filter((email) => !gone.has(email)));
      mock.onRequest = undefined;
    };
    const emails = await inbox.getEmails({ since: Date.now() - 600_000 });
    expect(emails.map((email) => email.subject)).toEqual(Array.from({ length: 95 }, (_, i) => `Mine ${i}`));
    expect(mock.requests.filter((r) => r.path === '/api/business/mail').map((r) => r.query.offset)).toEqual(['0', '100', '80']);
  });

  test('later checks only list what is new', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    // Half an hour old: in the window of { since: an hour ago }, but long before the newest email.
    for (let i = 0; i < 150; i++) mock.deliver('acme7x', { to: `acme7x.other${i}`, subject: `noise ${i}`, receivedAt: mock.nowSeconds() - 1800 });
    mock.deliver('acme7x', { to: 'acme7x.other-recent', subject: 'recent noise' });
    mock.deliverLater(1200, 'acme7x', { to: localPart(inbox.address), subject: 'finally' });
    expect((await inbox.waitForEmail({ since: Date.now() - 3600_000 })).subject).toBe('finally');
    const checks = waitChecks(mock);
    // The first check reads both pages; later ones ask only for mail from shortly before the newest one.
    expect(checks.filter((r) => r.query.offset === '100')).toHaveLength(1);
    expect(Number(checks.at(-1)?.query.since)).toBeGreaterThanOrEqual(mock.nowSeconds() - 40);
  });

  test('a namespace that went quiet after a burst is not read again at every check', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    // Half an hour old, and nothing newer: later checks must still move on to when the first one ran.
    for (let i = 0; i < 150; i++) mock.deliver('acme7x', { to: `acme7x.other${i}`, subject: `noise ${i}`, receivedAt: mock.nowSeconds() - 1800 });
    mock.deliverLater(1500, 'acme7x', { to: localPart(inbox.address), subject: 'finally' });
    expect((await inbox.waitForEmail({ since: Date.now() - 3600_000 })).subject).toBe('finally');
    const checks = waitChecks(mock);
    const laterListings = checks.filter((r, i) => i > 0 && r.query.offset === '0');
    expect(laterListings.length).toBeGreaterThan(1);
    expect(checks.filter((r) => r.query.offset === '100')).toHaveLength(1);
    for (const check of laterListings) expect(Number(check.query.since)).toBeGreaterThanOrEqual(mock.nowSeconds() - 40);
  });
});

test.describe('what a timeout says', () => {
  test('never lists an email as arriving before the time it says the inbox was made', async ({ client, mock }) => {
    // QuickInbox stamps emails in whole seconds, and its clock is read from whole-second Date
    // headers: a moment after a second begins, an email of that second can read as the second before.
    await atMsIntoSecond(100);
    const inbox = await client().createInbox();
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Welcome' });
    const error = await caught(inbox.waitForEmail({ subject: 'nope', timeout: 300 }));
    const since = /arrived at this address since (\d\d:\d\d:\d\d) UTC, when the inbox was made, but none fit/.exec(error.message)?.[1];
    const arrived = /\n {2}- (\d\d:\d\d:\d\d) UTC "Welcome"/.exec(error.message)?.[1];
    expect(since, error.message).toBeDefined();
    expect(arrived, error.message).toBeDefined();
    expect(arrived! >= since!, error.message).toBe(true);
  });


  test("an email code wait's miss line keeps its tip for { alphanumeric: false }, the default, and not for a special request", async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Sign in', from: 'hi@app.example', text: 'Your code is AB12CD' });
    const tip = 'no one-time code found in it (for codes with letters pass { alphanumeric: true }, for another length { length }, or give a { pattern })';
    for (const options of [{}, { alphanumeric: false }]) {
      const error = await caught(inbox.waitForCode({ ...options, timeout: 700 }));
      expect(error.message).toContain(`"Sign in" from hi@app.example: ${tip}`);
    }
    for (const options of [{ length: 8 }, { alphanumeric: true, length: 8 }]) {
      const error = await caught(inbox.waitForCode({ ...options, timeout: 700 }));
      expect(error.message).toContain('"Sign in" from hi@app.example: no one-time code of the kind asked for found in it');
      expect(error.message).not.toContain('for codes with letters pass');
    }
  });

  test('lists what arrived and why each one did not fit, and spots a near-miss address', async ({ client, mock }) => {
    const inbox = await client().createInbox({ label: 'Welcome flow' });
    const local = localPart(inbox.address);
    mock.deliver('acme7x', { to: local, subject: 'Welcome aboard', from: 'hi@app.example', text: 'Glad you are here' });
    // The app dropped the random end of the address, and another test's inbox got mail too.
    mock.deliver('acme7x', { to: 'acme7x.welcome-flow', subject: 'Your code', text: 'Code 123456' });
    mock.deliver('acme7x', { to: 'acme7x.another-test-qwertyui', subject: 'Unrelated' });
    const error = await caught(inbox.waitForCode({ subject: 'Welcome', timeout: 1000 }));
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toContain(`No email with a one-time code (subject "Welcome") arrived at ${inbox.address}`);
    expect(error.message).toContain('1 email arrived at this address since');
    expect(error.message).toContain('"Welcome aboard" from hi@app.example: no one-time code found in it');
    expect(error.message).toContain('{ alphanumeric: true }');
    expect(error.message).toContain('an email went to acme7x.welcome-flow@quickinbox.net in the same namespace');
    expect(error.message).not.toContain('another-test');
    expect(error.details).toMatchObject({ address: inbox.address, timeoutMs: 1000, requestedTimeoutMs: 1000, cappedByTestTimeout: false });
    expect(error.details?.nearMisses).toEqual(['acme7x.welcome-flow@quickinbox.net']);
  });

  test('addresses that differ only in a number are other tests\' inboxes, not near misses', async ({ client, mock }) => {
    const inbox = await client().createInbox({ tag: 'qa-user-1' });
    mock.deliver('acme7x', { to: 'acme7x.qa-user-2', subject: 'for worker 2' });
    mock.deliver('acme7x', { to: 'acme7x.qa-usr-1', subject: 'a typo' });
    const error = await caught(inbox.waitForEmail({ timeout: 800 }));
    expect(error.details?.nearMisses).toEqual(['acme7x.qa-usr-1@quickinbox.net']);
    expect(error.message).not.toContain('qa-user-2');
  });

  test("tags numbered per worker are other tests' inboxes, whichever number is longer, and a slip is still named", async ({ client, mock }) => {
    const twelve = await client().createInbox({ tag: 'qa-user-12' });
    const order = await client().createInbox({ tag: 'order-42' });
    const plain = await client().createInbox({ tag: 'qa-user' });
    for (const tag of ['qa-user-1', 'qa-user-2', 'order-4', 'qa-user-', 'qa-usr-12']) mock.deliver('acme7x', { to: `acme7x.${tag}`, subject: `for ${tag}` });
    const near = async (inbox: typeof twelve): Promise<string[]> =>
      (((await caught(inbox.waitForEmail({ timeout: 700 }))).details?.nearMisses as string[] | undefined) ?? []).slice().sort();
    // Workers past 9 (they restart after a failure) give qa-user-12 next to qa-user-1.
    expect(await near(twelve)).toEqual(['acme7x.qa-user-@quickinbox.net', 'acme7x.qa-usr-12@quickinbox.net']);
    expect(await near(order)).not.toContain('acme7x.order-4@quickinbox.net');
    // A tag with no number next to the same tag numbered: other workers too.
    const ofPlain = await near(plain);
    expect(ofPlain).not.toContain('acme7x.qa-user-1@quickinbox.net');
    expect(ofPlain).not.toContain('acme7x.qa-user-2@quickinbox.net');
  });

  test('the near-miss hint looks a few pages back when the API filters by address', async ({ client, mock }) => {
    mock.supportsToFilter = true;
    mock.maxPageSize = 2;
    const inbox = await client().createInbox({ label: 'Reset password' });
    // The slip is the oldest, behind 5 newer emails: on the third page.
    mock.deliver('acme7x', { to: 'acme7x.reset-password', subject: 'Reset link' });
    for (let i = 0; i < 5; i++) mock.deliver('acme7x', { to: `acme7x.newer-noise-${i}`, subject: `noise ${i}` });
    const error = await caught(inbox.waitForLink({ timeout: 1500 }));
    expect(error.details?.nearMisses).toEqual(['acme7x.reset-password@quickinbox.net']);
  });

  test('a slow answer is named in the timeout, and how few checks it left only when that mattered', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.planned.push({ status: 200, path: '/api/business/mail', delayMs: 2200, body: { messages: [], total: 0 } });
    const many = await caught(inbox.waitForEmail({ timeout: 4500 }));
    expect(many.message).toContain('QuickInbox answered slowly: one request took 2.');
    expect(many.message).not.toContain('so there was time for only');
    mock.planned.push({ status: 200, path: '/api/business/mail', delayMs: 2200, body: { messages: [], total: 0 } });
    const once = await caught(inbox.waitForEmail({ timeout: 2600 }));
    expect(once.message).toContain(', so there was time for only 1 check.');
  });

  test('a slow answer says how few checks it left only when there was exactly one', () => {
    const slow = { ...newHealth(), slowestAnswerMs: 2500 };
    expect(answerLines({ ...slow, ok: 1 })).toEqual(['QuickInbox answered slowly: one request took 2.5 s, so there was time for only 1 check.']);
    expect(answerLines({ ...slow, ok: 3 })).toEqual(['QuickInbox answered slowly: one request took 2.5 s.']);
    // No check finished (the message's first line says so): never "time for only 0 check".
    expect(answerLines(slow)).toEqual(['QuickInbox answered slowly: one request took 2.5 s.']);
  });

  test('a timeout tells the "too many requests" answers QuickInbox gave apart from the ones that did not come from it', () => {
    const ownLine =
      'QuickInbox asked to slow down (HTTP 429, too many requests) 2 times, and the checks paused 3 s for it. ' +
      'Every request made with this API key counts, from every worker and CI job that uses it: run fewer workers at once, or give each CI job its own key. ' +
      'Need more? Email support@quickinbox.net.';
    const hint = 'Something between this machine and QuickInbox, such as a proxy or a firewall, most likely sent it.';
    const foreignLine = `An answer that did not come from the QuickInbox API asked to slow down (HTTP 429, too many requests) once, and the checks paused 2 s for it. ${hint}`;
    const own = { rateLimited: 2, rateLimitWaitMs: 3000, rateLimitKind: 'key' as const };
    const foreign = { foreignRateLimited: 1, foreignRateLimitWaitMs: 2000, foreignRateLimitHint: hint };
    expect(answerLines({ ...newHealth(), ok: 3, ...own })).toEqual([ownLine]);
    expect(answerLines({ ...newHealth(), ok: 3, ...foreign })).toEqual([foreignLine]);
    expect(answerLines({ ...newHealth(), ok: 3, ...own, ...foreign })).toEqual([ownLine, foreignLine]);
  });

  test('the near-miss hint still works once the API filters by address', async ({ client, mock }) => {
    mock.supportsToFilter = true;
    const inbox = await client().createInbox({ label: 'Reset password' });
    mock.deliver('acme7x', { to: 'acme7x.reset-password', subject: 'Reset link' });
    const error = await caught(inbox.waitForLink({ timeout: 800 }));
    expect(error.message).toContain('Nothing has arrived at this address since');
    expect(error.message).toContain('an email went to acme7x.reset-password@quickinbox.net');
  });

  test('the extra listing for near misses never makes a wait longer, also when QuickInbox is slow to give it', async ({ client }) => {
    // The extra listing is of the whole namespace (no `to`): QuickInbox is slow to give that one.
    const { fetch: slowed, slow } = slowFetch((url) => url.includes('/api/business/mail?') && !url.includes('to='), 1800);
    const inbox = await client({ fetch: slowed }).createInbox();
    slow.on = true;
    for (const timeout of [1000, 4000]) {
      slow.held = 0;
      const started = performance.now();
      const error = await caught(inbox.waitForEmail({ timeout }));
      expect(error.code).toBe('TIMEOUT');
      expect(performance.now() - started, `a wait of ${timeout} ms`).toBeLessThan(timeout + 400);
      expect(error.message).toContain('Nothing has arrived at this address since');
      // It was asked for (the wait's own listings saw no other address), and given up on in time.
      expect(slow.held, `a wait of ${timeout} ms`).toBe(1);
    }
  });

  test('the extra listing for near misses is made only when it can show what the wait\'s own listings could not', async ({ client, mock }) => {
    const inbox = await client().createInbox({ label: 'Reset password' });
    // The API lists the whole namespace (it ignores `to`, as today): the wait's own listings see the slip.
    mock.deliver('acme7x', { to: 'acme7x.reset-password', subject: 'Reset link' });
    const before = mock.requests.length;
    const seen = await caught(inbox.waitForLink({ timeout: 800 }));
    expect(seen.details?.nearMisses).toEqual(['acme7x.reset-password@quickinbox.net']);
    expect(mock.requests.slice(before).filter((r) => r.path === '/api/business/mail' && r.query.to === undefined)).toHaveLength(0);
    // Once the API lists only this address, only the extra listing can see the slip.
    mock.supportsToFilter = true;
    const after = mock.requests.length;
    const listed = await caught(inbox.waitForLink({ timeout: 800 }));
    expect(listed.details?.nearMisses).toEqual(['acme7x.reset-password@quickinbox.net']);
    expect(mock.requests.slice(after).filter((r) => r.path === '/api/business/mail' && r.query.to === undefined)).toHaveLength(1);
  });

  test('a timeout with nothing at all says so, with tips', async ({ client }) => {
    const inbox = await client().createInbox();
    const error = await caught(inbox.waitForEmail({ timeout: 500 }));
    expect(error.message).toContain('Nothing has arrived at this address since');
    expect(error.message).toContain(', when the inbox was made.');
    expect(error.message).toContain('https://quickinbox.net/business-workspace');
    expect(error.message).toContain('{ timeout: 120_000 }');
  });

  test('a wait outlasts failed checks, and its timeout says how many failed', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    for (let i = 0; i < 3; i++) mock.planned.push({ status: 503, path: '/api/business/mail', body: { error: 'Namespace mail storage is unavailable. Retry shortly.' } });
    // A check that fails takes about 2 s (it is retried twice first), so give the wait time for more.
    const error = await caught(inbox.waitForEmail({ timeout: 5000 }));
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toMatch(/1 of \d+ checks failed, with: QuickInbox had a problem on its side/);
    expect(error.details?.failedChecks).toBe(1);
  });

  test('a failed check does not end the wait when a later one finds the email', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    for (let i = 0; i < 3; i++) mock.planned.push({ status: 503, path: '/api/business/mail', body: { error: 'Namespace mail storage is unavailable. Retry shortly.' } });
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'made it anyway' });
    expect((await inbox.waitForEmail({ timeout: 4500 })).subject).toBe('made it anyway');
  });

  test('when no check gets through, the wait ends with the real error, not TIMEOUT', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    for (let i = 0; i < 40; i++) mock.planned.push({ status: 503, path: '/api/business/mail', body: { error: 'Namespace mail storage is unavailable. Retry shortly.' } });
    const error = await caught(inbox.waitForEmail({ timeout: 1500 }));
    expect(error.code).toBe('SERVER_ERROR');
    expect(error.message).toContain('Namespace mail storage is unavailable');
  });

  test('when no check finishes in time, the timeout says it is not known what arrived', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Your code', text: 'Your code is 123456' });
    for (let i = 0; i < 5; i++) mock.planned.push({ status: 200, path: '/api/business/mail', delayMs: 3000, body: { messages: [], total: 0 } });
    const error = await caught(inbox.waitForCode({ timeout: 1200 }));
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toContain(`No check of ${inbox.address} finished within`);
    expect(error.message).toContain('so it is not known whether the email with a one-time code arrived');
    expect(error.message).toContain('QuickInbox answered slowly');
    // The first line already says no check finished: no "time for only 0 check".
    expect(error.message).not.toContain('time for only');
    expect(error.message).not.toContain('Nothing has arrived');
    expect(error.message).not.toContain('Check that your app sends');
    expect(error.details?.noCheckFinished).toBe(true);
    expect(error.details?.slowAnswer).toBe(true);
  });

  test('a wait that listed the emails but ran out of time reading them says what arrived, and how to need fewer reads', async ({ client, mock }) => {
    const { fetch: slowed, slow } = slowFetch((url) => /\/api\/business\/mail\/[^/?]+\?/.test(url), 150);
    const qi = client({ fetch: slowed });
    for (let i = 0; i < 40; i++) mock.deliver('acme7x', { to: 'acme7x.shared-qa', subject: `Newsletter ${i}`, text: 'No code here.', receivedAt: mock.nowSeconds() - 600 + i });
    const inbox = await qi.inbox('acme7x.shared-qa@quickinbox.net');
    slow.on = true;
    const error = await caught(inbox.waitForCode({ since: Date.now() - 3_600_000, timeout: 2000 }));
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).not.toContain('it is not known whether');
    expect(error.message).toContain('40 emails arrived at this address since');
    expect(error.message).toContain('"Newsletter 39" from noreply@example.com: not read yet: the time ran out first');
    expect(error.message).toContain('  (and 30 older ones)');
    expect(error.message).toContain(
      'The time ran out while the emails that arrived were being read, one by one: a later { since }, or a { subject } or { from } filter',
    );
    expect(error.details?.noCheckFinished).toBeUndefined();
    expect(error.details?.arrived).toHaveLength(40);
  });

  test('a failed check, then a listing that got through but ran out of time reading, ends with TIMEOUT, not the old error', async ({ client, mock }) => {
    const { fetch: slowed, slow } = slowFetch((url) => /\/api\/business\/mail\/[^/?]+\?/.test(url), 150);
    const qi = client({ fetch: slowed });
    for (let i = 0; i < 40; i++) mock.deliver('acme7x', { to: 'acme7x.shared-qa', subject: `Newsletter ${i}`, text: 'No code here.', receivedAt: mock.nowSeconds() - 600 + i });
    const inbox = await qi.inbox('acme7x.shared-qa@quickinbox.net');
    slow.on = true;
    for (let i = 0; i < 3; i++) mock.planned.push({ status: 503, path: '/api/business/mail', body: { error: 'Namespace mail storage is unavailable. Retry shortly.' } });
    const error = await caught(inbox.waitForCode({ since: Date.now() - 3_600_000, timeout: 3500 }));
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toContain('40 emails arrived at this address since');
    // The second check was cut while it read: it counts, though it neither failed nor got through.
    expect(error.message).toContain('1 of 2 checks failed, with: QuickInbox had a problem on its side');
  });

  test('a timeout gives the date of an email from another day, and no start time for a since at or before 1970', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const now = new Date();
    // Noon (UTC) three days ago, far from a change of date.
    const old = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 3, 12) / 1000);
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'From days ago', receivedAt: old });
    const error = await caught(inbox.waitForEmail({ since: 0, subject: 'Nope', timeout: 600 }));
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toContain('1 email arrived at this address, but none fit:');
    const day = new Date(old * 1000).toISOString().slice(0, 10);
    expect(error.message).toMatch(new RegExp(`  - ${day} (12:00:00|11:59:59) UTC "From days ago" from noreply@example\\.com: subject doesn't match "Nope"`));
    // A time of today's has no date.
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Today' });
    const today = await caught(inbox.waitForEmail({ subject: 'Nope', timeout: 600 }));
    expect(today.message).toMatch(/arrived at this address since \d\d:\d\d:\d\d UTC, when the inbox was made, but none fit:/);
    expect(today.message).toMatch(/\n  - \d\d:\d\d:\d\d UTC "Today" from/);
  });

  test('a failed listing, then a last check whose listing got through but whose first read the time cut at once, ends with TIMEOUT', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Your code', text: 'Your code is 482910' });
    // The first check's listing fails (it is retried twice). The second check's gets through, and
    // then the minute is all but gone (this machine's clock jumps ahead): it can't read the email.
    for (let i = 0; i < 3; i++) mock.planned.push({ status: 503, path: '/api/business/mail', body: { error: 'Namespace mail storage is unavailable. Retry shortly.' } });
    const realNow = performance.now.bind(performance);
    const started = realNow();
    let jumped = 0;
    let lists = 0;
    mock.onRequest = (request: LoggedRequest) => {
      if (request.method === 'GET' && request.path === '/api/business/mail' && request.query.to !== undefined && ++lists === 4) {
        jumped = started + 60_000 - 20 - realNow();
      }
    };
    performance.now = () => realNow() + jumped;
    try {
      const error = await caught(inbox.waitForCode({ timeout: 60_000 }));
      expect(lists).toBe(4);
      // QuickInbox answers again, and what arrived is known: not the first check's old error.
      expect(error.code).toBe('TIMEOUT');
      expect(error.message).toContain('"Your code" from noreply@example.com: not read yet: the time ran out first');
      expect(error.message).toContain('1 of 2 checks failed, with: QuickInbox had a problem on its side');
    } finally {
      performance.now = realNow;
      mock.onRequest = undefined;
    }
  });

  test('a listed email that QuickInbox never serves ends the wait with its error, not TIMEOUT', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const email = mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Your code', text: 'Your code is 123456' });
    for (let i = 0; i < 60; i++) mock.planned.push({ status: 503, path: `/api/business/mail/${email.id}`, body: { error: 'Namespace mail storage is unavailable. Retry shortly.' } });
    const error = await caught(inbox.waitForCode({ timeout: 4000 }));
    expect(error.code).toBe('SERVER_ERROR');
    expect(error.message).toContain('Namespace mail storage is unavailable');
  });

  test('a listed email QuickInbox never serves ends the wait with its error also when the time runs out just before the last check reads it', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const email = mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Your code', text: 'Your code is 123457' });
    for (let i = 0; i < 60; i++) mock.planned.push({ status: 503, path: `/api/business/mail/${email.id}`, body: { error: 'Namespace mail storage is unavailable. Retry shortly.' } });
    // The first check lists the email and can't read it. The second lists it, and then the minute
    // is all but gone (this machine's clock jumps ahead): it can't even try to read it.
    const realNow = performance.now.bind(performance);
    const started = realNow();
    let jumped = 0;
    let lists = 0;
    mock.onRequest = (request: LoggedRequest) => {
      if (request.method === 'GET' && request.path === '/api/business/mail' && ++lists === 2) jumped = started + 60_000 - 20 - realNow();
    };
    performance.now = () => realNow() + jumped;
    try {
      const error = await caught(inbox.waitForCode({ timeout: 60_000 }));
      expect(lists).toBe(2);
      expect(error.code).toBe('SERVER_ERROR');
      expect(error.message).toContain('Namespace mail storage is unavailable');
    } finally {
      performance.now = realNow;
      mock.onRequest = undefined;
    }
  });

  test('an older email QuickInbox cannot serve keeps a newer one from being returned for one check only', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const local = localPart(inbox.address);
    const welcome = mock.deliver('acme7x', { to: local, subject: 'Welcome' });
    mock.deliver('acme7x', { to: local, subject: 'Your code', text: 'Your code is 246810' });
    for (let i = 0; i < 60; i++) mock.planned.push({ status: 503, path: `/api/business/mail/${welcome.id}`, body: { error: 'Namespace mail storage is unavailable. Retry shortly.' } });
    expect(await inbox.waitForCode({ timeout: 9000 })).toBe('246810');
    // Read in the first check, held back, and returned at the next one without being read again.
    expect(mock.requests.filter((r) => r.path.startsWith('/api/business/mail/') && !r.path.endsWith(welcome.id))).toHaveLength(1);
  });

  test('when an older email can not be read once, a newer one waits, so waits still return the emails in the order they came', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const local = localPart(inbox.address);
    const first = mock.deliver('acme7x', { to: local, subject: 'First' });
    mock.deliver('acme7x', { to: local, subject: 'Second' });
    for (let i = 0; i < 3; i++) mock.planned.push({ status: 503, path: `/api/business/mail/${first.id}`, body: { error: 'Namespace mail storage is unavailable. Retry shortly.' } });
    expect((await inbox.waitForEmail({ timeout: 9000 })).subject).toBe('First');
    expect((await inbox.waitForEmail({ timeout: 2000 })).subject).toBe('Second');
  });

  test('a timeout names an email that could not be read, and does not say that none fit', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const local = localPart(inbox.address);
    // The first check finds nothing; at the second, an email has come that QuickInbox can't serve.
    let lists = 0;
    mock.onRequest = (request: LoggedRequest) => {
      if (request.method !== 'GET' || request.path !== '/api/business/mail' || ++lists !== 2) return;
      const email = mock.deliver('acme7x', { to: local, subject: 'Your code', text: 'Your code is 135790' });
      for (let i = 0; i < 60; i++) mock.planned.push({ status: 503, path: `/api/business/mail/${email.id}`, body: { error: 'Namespace mail storage is unavailable. Retry shortly.' } });
    };
    try {
      const error = await caught(inbox.waitForCode({ timeout: 4000 }));
      expect(error.code).toBe('TIMEOUT');
      expect(error.message).toContain('1 email arrived at this address since');
      expect(error.message).toContain(', but none fit or was read in time:');
      expect(error.message).toContain('"Your code" from noreply@example.com: could not be read: QuickInbox had a problem on its side');
      expect(error.message).toMatch(/(1 of \d+ checks failed, with|\d of \d+ checks failed, the last of them with): QuickInbox had a problem on its side/);
      expect(error.message).not.toContain('one by one');
      expect(error.message).not.toContain('not read yet');
    } finally {
      mock.onRequest = undefined;
    }
  });

  test('an email that fits, held back behind one that could not be read, says so when the time runs out', async ({ client, mock }) => {
    let slowId = '';
    const { fetch: slowed, slow } = slowFetch((url) => slowId !== '' && url.includes(`/api/business/mail/${slowId}?`), 600);
    slow.on = true;
    const inbox = await client({ fetch: slowed, pollInterval: 200 }).createInbox();
    const local = localPart(inbox.address);
    // The first check finds nothing. At the second, the older of two new emails can't be read
    // (a rate limit too long to wait out), and the newer one fits: it waits for the next check,
    // and its slow read leaves no time for one.
    let lists = 0;
    mock.onRequest = (request: LoggedRequest) => {
      if (request.method !== 'GET' || request.path !== '/api/business/mail' || ++lists !== 2) return;
      const welcome = mock.deliver('acme7x', { to: local, subject: 'Welcome' });
      slowId = mock.deliver('acme7x', { to: local, subject: 'Your code', text: 'Your code is 864200' }).id;
      mock.planned.push({
        status: 429,
        path: `/api/business/mail/${welcome.id}`,
        headers: { 'retry-after': '60' },
        body: { error: 'Too many requests. Please slow down.', rateLimited: true, retryAfter: 60 },
      });
    };
    try {
      const error = await caught(inbox.waitForCode({ timeout: 1300 }));
      expect(error.code).toBe('TIMEOUT');
      expect(error.message).toContain(', but none fit or was read in time:');
      expect(error.message).toContain('"Welcome" from noreply@example.com: could not be read: QuickInbox rate limit reached');
      expect(error.message).toContain(
        '"Your code" from noreply@example.com: it fits, but an older email could not be read yet, and the time ran out before the wait could return it',
      );
    } finally {
      mock.onRequest = undefined;
    }
  });

  test('an email read after it could not be read once, then held back behind an older one listed late, is named as held back', async ({ client, mock }) => {
    let slowId = '';
    const { fetch: slowed, slow } = slowFetch((url) => slowId !== '' && url.includes(`/api/business/mail/${slowId}?`), 800);
    const inbox = await client({ fetch: slowed, pollInterval: 200 }).createInbox();
    const local = localPart(inbox.address);
    const limited = (id: string) => ({
      status: 429,
      path: `/api/business/mail/${id}`,
      headers: { 'retry-after': '60' },
      body: { error: 'Too many requests. Please slow down.', rateLimited: true, retryAfter: 60 },
    });
    // The first check finds nothing. At the second, the email with the code can't be read (a rate
    // limit too long to wait out). At the third it is read, slowly, and fits, but an older email
    // can't be read: QuickInbox lists an email once it has stored it, so one received a moment
    // earlier can show up after a newer one. The code waits for a next check, and there is no time for one.
    let lists = 0;
    let code = '';
    mock.onRequest = (request: LoggedRequest) => {
      if (request.method !== 'GET' || request.path !== '/api/business/mail' || request.query.to === undefined) return;
      lists++;
      if (lists === 2) {
        code = mock.deliver('acme7x', { to: local, subject: 'Your code', text: 'Your code is 864201' }).id;
        mock.planned.push(limited(code));
      } else if (lists === 3) {
        const welcome = mock.deliver('acme7x', { to: local, subject: 'Welcome', receivedAt: mock.nowSeconds() - 5 });
        mock.planned.push(limited(welcome.id));
        slowId = code;
        slow.on = true;
      }
    };
    try {
      const error = await caught(inbox.waitForCode({ since: Date.now() - 60_000, timeout: 1700 }));
      expect(error.code).toBe('TIMEOUT');
      expect(lists).toBe(3);
      expect(error.message).toContain('"Welcome" from noreply@example.com: could not be read: QuickInbox rate limit reached');
      expect(error.message).toContain(
        '"Your code" from noreply@example.com: it fits, but an older email could not be read yet, and the time ran out before the wait could return it',
      );
    } finally {
      mock.onRequest = undefined;
    }
  });

  test('an email that fits stays named as held back when the next check runs out of time reading the older one again', async ({ client, mock }) => {
    let welcomeId = '';
    let welcomeReads = 0;
    // Every read of the older email after its first hangs past the wait's end.
    const { fetch: slowed, slow } = slowFetch((url) => welcomeId !== '' && url.includes(`/api/business/mail/${welcomeId}?`) && ++welcomeReads > 1, 10_000);
    slow.on = true;
    const inbox = await client({ fetch: slowed, pollInterval: 200 }).createInbox();
    const local = localPart(inbox.address);
    welcomeId = mock.deliver('acme7x', { to: local, subject: 'Welcome' }).id;
    mock.deliver('acme7x', { to: local, subject: 'Your code', text: 'Your code is 864202' });
    // Its first read meets a rate limit too long to wait out: the code is held back for a check.
    mock.planned.push({
      status: 429,
      path: `/api/business/mail/${welcomeId}`,
      headers: { 'retry-after': '60' },
      body: { error: 'Too many requests. Please slow down.', rateLimited: true, retryAfter: 60 },
    });
    const error = await caught(inbox.waitForCode({ timeout: 2500 }));
    expect(error.code).toBe('TIMEOUT');
    expect(welcomeReads).toBe(2);
    expect(error.message).toContain('"Welcome" from noreply@example.com: could not be read: QuickInbox rate limit reached');
    expect(error.message).toContain(
      '"Your code" from noreply@example.com: it fits, but an older email could not be read yet, and the time ran out before the wait could return it',
    );
  });

  test('an email whose read the time cut, with nothing read before it in that check, gets no tip about reading many emails', async ({ client, mock }) => {
    const { fetch: slowed, slow } = slowFetch((url) => /\/api\/business\/mail\/[^/?]+\?/.test(url), 600);
    const inbox = await client({ fetch: slowed }).createInbox();
    const local = localPart(inbox.address);
    slow.on = true;
    mock.deliver('acme7x', { to: local, subject: 'Your code', text: 'Your code is 975310' });
    const one = await caught(inbox.waitForCode({ timeout: 400 }));
    expect(one.code).toBe('TIMEOUT');
    expect(one.message).toContain('1 email arrived at this address since');
    expect(one.message).toContain(', but none fit or was read in time:');
    expect(one.message).toContain('"Your code" from noreply@example.com: not read yet: the time ran out first');
    expect(one.message).not.toContain('one by one');
    // One read before it in that check: then reading them one by one took the time.
    const other = await client({ fetch: slowed }).createInbox();
    mock.deliver('acme7x', { to: localPart(other.address), subject: 'Welcome', text: 'Hi there.' });
    mock.deliver('acme7x', { to: localPart(other.address), subject: 'Your code', text: 'Your code is 975311' });
    const two = await caught(other.waitForCode({ timeout: 1000 }));
    expect(two.message).toContain('"Welcome" from noreply@example.com: no one-time code found in it');
    expect(two.message).toContain('"Your code" from noreply@example.com: not read yet: the time ran out first');
    expect(two.message).toContain('The time ran out while the emails that arrived were being read, one by one');
  });

  test('the tip to wait longer names a longer timeout than the wait had', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    // Two and a half minutes go by during the first check, so this machine needn't wait them out.
    const realNow = performance.now.bind(performance);
    let jumped = 0;
    performance.now = () => realNow() + jumped;
    mock.onRequest = (request: LoggedRequest) => {
      if (request.path === '/api/business/mail' && request.query.offset === '0') jumped = 150_000;
    };
    try {
      const error = await caught(inbox.waitForEmail({ subject: 'Your code', timeout: 150_000 }));
      expect(error.code).toBe('TIMEOUT');
      expect(error.message).toContain('  - A slow sender? Wait longer with { timeout: 300_000 }.');
      expect(error.message).not.toContain('120_000');
      // A first check whose second page the time cut: no check finished.
      for (let i = 0; i < 150; i++) mock.deliver('acme7x', { to: `acme7x.other${i}`, subject: `noise ${i}` });
      jumped = 0;
      const none = await caught(inbox.waitForEmail({ subject: 'Your code', timeout: 150_000 }));
      expect(none.message).toContain('so it is not known whether');
      expect(none.message).toContain('  - Wait longer with { timeout: 300_000 }, and try again shortly.');
    } finally {
      performance.now = realNow;
      mock.onRequest = undefined;
    }
  });

  test("when the test's own timeout cut the wait, no tip says to wait longer with { timeout }", async ({ mock }) => {
    const inbox = await withTestTime(mock, () => 1500).createInbox();
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Welcome' });
    const error = await caught(inbox.waitForEmail({ subject: 'Your code' }));
    expect(error.code).toBe('TIMEOUT');
    expect(error.details?.cappedByTestTimeout).toBe(true);
    expect(error.message).toContain('"Welcome" from noreply@example.com: subject doesn\'t match "Your code"');
    expect(error.message).not.toContain('{ timeout: 120_000 }');
    expect(error.message).toContain('Give the test more time with test.setTimeout(120_000) or test.slow().');
    // When the test's own timeout is known, the tip asks for more than it.
    const known = new QuickInbox(
      { apiKey: TEST_KEY, baseUrl: mock.url, namespace: 'acme7x', pollInterval: 200, timeout: 5000 },
      { runtime: { step: (_title, body) => body(), remainingMs: () => 1500, timeLimit: () => ({ kind: 'test', ms: 120_000 }) } },
    );
    const knownInbox = await known.inbox(inbox.address);
    const longer = await caught(knownInbox.waitForEmail({ subject: 'Your code', since: Date.now() - 60_000 }));
    expect(longer.message).toContain("Give the test more time with test.setTimeout(240_000) or test.slow() (the test's timeout is 2 min now).");
    // Nothing got through: the tip there leaves out the longer { timeout } too.
    for (let i = 0; i < 40; i++) mock.planned.push({ status: 200, path: '/api/business/mail', delayMs: 3000, body: { messages: [], total: 0 } });
    const none = await caught(inbox.waitForEmail({ subject: 'Your code' }));
    expect(none.message).toContain('so it is not known whether');
    expect(none.message).toContain('  - Try again shortly.');
    expect(none.message).not.toContain('{ timeout: 120_000 }');
  });

  test('a long email is marked truncated, and misses say why', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Huge newsletter', text: 'word '.repeat(4000) });
    const error = await caught(inbox.waitForCode({ timeout: 600 }));
    expect(error.message).toContain(
      '(this email looks cut: its text is as long as the part QuickInbox keeps. ' +
        'QuickInbox keeps only the start of an email that is too long, so what you look for may come after the cut)',
    );
    const [email] = await inbox.getEmails();
    expect(email?.truncated).toBe(true);
    const noCode = await caught(() => email!.getCode());
    expect(noCode.code).toBe('CODE_NOT_FOUND');
    expect(noCode.message).toContain('QuickInbox keeps only the start of an email that is too long');
    // Public wording names no internal size.
    expect(noCode.message).not.toMatch(/\d{1,3},\d{3}|\d{5}/);
    expect(noCode.details?.truncated).toBe(true);
  });

  test("QuickInbox's own truncated flag wins over the guess, both ways", async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'cut by QuickInbox', text: 'short', truncated: true });
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'long but whole', text: 'word '.repeat(4000), truncated: false });
    const [cut, whole] = await inbox.getEmails();
    expect(cut?.truncated).toBe(true);
    const noCode = await caught(() => cut!.getCode());
    expect(noCode.message).toContain('QuickInbox kept only the start of this email');
    expect(whole?.truncated).toBe(false);
  });

  test('HTML that lost its end counts as cut when it leaves its layout open, or is a long document', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const to = localPart(inbox.address);
    // QuickInbox cuts before an unfinished tag, so a long inline image can leave a short part.
    mock.deliver('acme7x', { to, subject: 'open table', text: '', html: '<table><tr><td><p>Your order</p>' });
    mock.deliver('acme7x', { to, subject: 'long open page', text: '', html: `<html><body>${'<p>A line of the newsletter.</p>'.repeat(80)}` });
    mock.deliver('acme7x', { to, subject: 'short page without end tags', text: '', html: '<html><body><p>Hello</p>' });
    mock.deliver('acme7x', { to, subject: 'short fragment', text: '', html: '<div>Order 1</div>' });
    mock.deliver('acme7x', { to, subject: 'whole page', text: '', html: '<html><body><p>Hi</p></body></html>' });
    // "--!>" ends a comment, as browsers read it: the end tags after it count.
    mock.deliver('acme7x', { to, subject: 'whole page with a comment', text: '', html: '<html><body><div><p>Hi</p><!-- note --!></div></body></html>' });
    const emails = await inbox.getEmails();
    expect(emails.map((e) => [e.subject, e.truncated])).toEqual([
      ['open table', true],
      ['long open page', true],
      ['short page without end tags', false],
      ['short fragment', false],
      ['whole page', false],
      ['whole page with a comment', false],
    ]);
  });

  test("a click tracker's token that holds a word like \"otp\" by chance says nothing about the link", async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const to = localPart(inbox.address);
    // "…WbN5-OtPa7…" holds "otp": as a word in the address, that would count for the link.
    const tracked = (token: string): string => `https://u1234567.ct.sendgrid.net/ls/click?upn=u001.${token}`;
    const chance = tracked('kq8Zr3Yp1WbN5-OtPa7XcVd2Lm9QeT4');
    const verify = tracked('Hs4Kd8Jf2Lq7Wm3Np6Rt9Vx1Zb5CgY8');
    const logo = `<a href="${chance}"><img src="https://cdn.acme.example/logo.png" alt="Acme"></a>`;
    const receipt = tracked('Pq2Wx7Rt4Yz9Bn3Mk8Lj5Hg6Fd1Sa0Qw');
    const footer = `<a href="${tracked('Zx9Cv8Bn7Mq6Lw5Ke4Jr3Ht2Gy1Fu0Ai')}">Unsubscribe</a> <a href="${tracked('Mn1Bv2Cx3Zl4Kj5Hg6Fd7Sa8Qp9Wo0Ei')}">Privacy</a>`;
    mock.deliver('acme7x', { to, subject: 'whole', text: '', html: `<html><body><a href="${chance}">Continue</a><p>Confirm your address:</p><a href="${verify}">Verify my email</a></body></html>` });
    mock.deliver('acme7x', { to, subject: 'cut', text: '', html: `<div><p>Thanks for your order.</p><a href="${chance}">Continue shopping</a>` });
    mock.deliver('acme7x', { to, subject: 'cut logo', text: '', html: `<div>${logo}<p>Thanks for your order.</p>` });
    mock.deliver('acme7x', { to, subject: 'receipt', text: '', html: `<html><body>${logo}<p>Thanks for your order.</p><a href="${receipt}">Download your receipt</a><p>${footer}</p></body></html>` });
    const [whole, cut, cutLogo, withReceipt] = await inbox.getEmails();
    expect(whole?.link).toBe(verify);
    expect(whole?.getLink()).toBe(verify);
    expect(cut?.truncated).toBe(true);
    expect(cut?.link).toBeNull();
    expect((await caught(() => cut!.getLink())).message).toContain('None was picked, because this email looks cut');
    expect(cutLogo?.truncated).toBe(true);
    expect(cutLogo?.link).toBeNull();
    expect(withReceipt?.truncated).toBe(false);
    expect(withReceipt?.link).toBe(receipt);
  });

  test('a short page without end tags keeps its one link; in a cut email no link is guessed, and the misses say why', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const to = localPart(inbox.address);
    const link = 'https://app.example/a/x7Kp';
    mock.deliver('acme7x', { to, subject: 'short', text: '', html: `<html><body><p>Your Acme account is ready.</p><a href="${link}">Acme</a>` });
    mock.deliver('acme7x', { to, subject: 'cut', text: '', html: `<html><body><table><tr><td><a href="${link}">Acme</a>${'<p>Newsletter text.</p>'.repeat(10)}` });
    const [short, cut] = await inbox.getEmails();
    expect(short?.truncated).toBe(false);
    expect(short?.findLink()).toBe(link);
    expect(cut?.truncated).toBe(true);
    // The one link left could be a logo, and the link meant may have come after the cut.
    expect(cut?.findLink()).toBeNull();
    expect(cut?.findLink({ host: 'app.example' })).toBeNull();
    expect(cut?.findLink({ match: '/a/' })).toBe(link);
    const error = await caught(() => cut!.getLink());
    expect(error.code).toBe('LINK_NOT_FOUND');
    const why = 'this email looks cut (its HTML stops with a <div> or <table> still open)';
    expect(error.message).toContain(
      `None was picked, because ${why}, and QuickInbox keeps only the start of an email that is too long, so the link meant may have come after the cut: ` +
        'pass { match: "part of the link or its text" } to pick one.',
    );
    expect((await caught(() => cut!.getLink({ host: 'app.example' }))).message).toContain('None was picked, because');
    // No link on that host at all: nothing to pick, so no talk of picking. The message says the
    // { host } passed fits none, and offers only { match }: in a cut email { host } can't pick an
    // ordinary link either.
    const otherHost = await caught(() => cut!.getLink({ host: 'other.example' }));
    expect(otherHost.message).not.toContain('None was picked');
    expect(otherHost.message).not.toContain('{ host: ');
    expect(otherHost.message).toContain(
      'No link fits the { host } you passed: compare it with the links above, or pass { match: "part of the link or its text" } to pick one. ' +
        '(this email looks cut: its HTML stops with a <div> or <table> still open. ' +
        'QuickInbox keeps only the start of an email that is too long, so what you look for may come after the cut)',
    );
    // A wait's timeout says the same.
    const waited = await caught(inbox.waitForLink({ subject: 'cut', timeout: 600 }));
    expect(waited.message).toContain(`no verification or sign-in link in it: it has 1 link, but none was picked, because ${why}`);
    const onHost = await caught(inbox.waitForLink({ subject: 'cut', host: 'app.example', timeout: 600 }));
    expect(onHost.message).toContain('no matching link in it: it has 1 link on app.example, but none was picked, because');
    const elsewhere = await caught(inbox.waitForLink({ subject: 'cut', host: 'other.example', timeout: 600 }));
    expect(elsewhere.message).toContain('no matching link in it: it has no link on other.example (1 other) (this email looks cut: its HTML stops');
  });

  test('in an email that looks cut, a link that only says "go on" or has a token never wins', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const to = localPart(inbox.address);
    const sent: Array<[string, string]> = [
      ['go on', '<div><p>Thanks for your order.</p><a href="https://shop.example/cart">Continue shopping</a>'],
      ['open', '<div><p>Welcome.</p><a href="https://app.example/home">Open the app</a>'],
      ['complete', '<div><p>Almost there.</p><a href="https://app.example/profile">Complete your profile</a>'],
      ['token', '<div><p>Your order shipped.</p><a href="https://shop.example/track?ref=a8F3kQ9zLm2xV7pR">See the parcel</a>'],
    ];
    for (const [subject, html] of sent) mock.deliver('acme7x', { to, subject, text: '', html });
    const emails = await inbox.getEmails();
    expect(emails).toHaveLength(sent.length);
    for (const email of emails) {
      expect(email.truncated, email.subject).toBe(true);
      expect(email.link, email.subject).toBeNull();
      expect((await caught(() => email.getLink())).message, email.subject).toContain(
        'None was picked, because this email looks cut (its HTML stops with a <div> or <table> still open), and QuickInbox keeps only the start of an email that is too long',
      );
    }
    // A link that says what it is still wins in a cut email, by its text or by its address.
    mock.deliver('acme7x', { to, subject: 'verify', text: '', html: '<div><a href="https://app.example/home">Verify your email</a>' });
    mock.deliver('acme7x', { to, subject: 'by address', text: '', html: '<div><a href="https://app.example/confirm?t=a8F3kQ9zLm2xV7pR">Go</a>' });
    const later = await inbox.getEmails();
    expect(later.find((e) => e.subject === 'verify')?.link).toBe('https://app.example/home');
    expect(later.find((e) => e.subject === 'by address')?.link).toBe('https://app.example/confirm?t=a8F3kQ9zLm2xV7pR');
  });

  test('a second HTML part cut after the first one ends looks cut, and an empty comment hides nothing', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const to = localPart(inbox.address);
    const newsletter = '<p>A line of the newsletter.</p>'.repeat(80);
    mock.deliver('acme7x', { to, subject: 'two parts', text: '', html: '<html><body><p>Part one</p></body></html><html><body><div><p>Part two</p>' });
    // "<!-->" and "<!--->" are whole (empty) comments: the page after them still ends.
    mock.deliver('acme7x', { to, subject: 'empty comment', text: '', html: `<html><body><!-->${newsletter}</body></html>` });
    mock.deliver('acme7x', { to, subject: 'empty comment with a dash', text: '', html: `<html><body><!--->${newsletter}</body></html>` });
    const emails = await inbox.getEmails();
    const bySubject = (subject: string) => emails.find((e) => e.subject === subject)!;
    expect(bySubject('two parts').truncated).toBe(true);
    expect(bySubject('empty comment').truncated).toBe(false);
    expect(bySubject('empty comment with a dash').truncated).toBe(false);
  });

  test('an email QuickInbox says it cut: its misses say so, with no size, and getLink offers only { match }', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const html = '<p>Your Acme account is ready.</p><a href="https://app.example/a/xKp">Acme</a>';
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'cut by QuickInbox', text: '', html, truncated: true });
    const [email] = await inbox.getEmails();
    const noLink = await caught(() => email!.getLink());
    expect(noLink.message).toContain(
      'None was picked, because QuickInbox kept only the start of this email, and the link meant may have come after the cut: ' +
        'pass { match: "part of the link or its text" } to pick one.',
    );
    const noCode = await caught(() => email!.getCode());
    expect(noCode.message).toContain('(QuickInbox kept only the start of this email, so what you look for may come after the cut)');
    for (const message of [noLink.message, noCode.message]) expect(message).not.toMatch(/\d{1,3},\d{3}|\d{5}/);
  });

  test('a cut is spotted a little under the stored size and past comments, and the misses say why the email looks cut', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const to = localPart(inbox.address);
    // QuickInbox drops the tag a cut falls in, so a cut part can end up to a long tag's length short.
    const image = `<img alt="" src="data:image/png;base64,${'A'.repeat(1500)}">`;
    const newsletter = '<p>A line of the newsletter.</p>'.repeat(80);
    const sent: Array<[string, string, string | null]> = [
      ['at the size', `<div>${'x'.repeat(STORED_PART_LIMIT)}</div>`, 'its HTML is as long as the part QuickInbox keeps'],
      ['a little under the size', `<div>${'x'.repeat(STORED_PART_LIMIT - 400)}</div>`, 'its HTML is nearly as long as the part QuickInbox keeps, and stops before its end'],
      ['under the size by a long tag', `<div>${image}${'x'.repeat(STORED_PART_LIMIT - 1200 - image.length)}</div>`, 'its HTML is nearly as long'],
      ['well under the size', `<div>${'x'.repeat(STORED_PART_LIMIT - 1200)}</div>`, null],
      // Outlook's comments hold tags of their own: they don't count.
      ['end tags only in a comment', `<html><body><!--[if mso]></body></html><![endif]-->${newsletter}`, 'its HTML page stops before its end, with no </body> or </html>'],
      ['a div only in a comment', '<!--[if mso]><div style="width:600px"><![endif]--><p>Hello</p>', null],
      ['open layout', '<table><tr><td><p>Your order</p>', 'its HTML stops with a <div> or <table> still open'],
    ];
    for (const [subject, html] of sent) mock.deliver('acme7x', { to, subject, text: '', html });
    const emails = await inbox.getEmails();
    for (const [subject, , why] of sent) {
      const email = emails.find((e) => e.subject === subject)!;
      expect(email.truncated, subject).toBe(why !== null);
      if (why === null) continue;
      const noCode = await caught(() => email.getCode());
      expect(noCode.message, subject).toContain(`(this email looks cut: ${why}`);
      expect(noCode.message, subject).not.toMatch(/\d{1,3},\d{3}|\d{5}/);
    }
  });

  test('the timeout tips name held-back mail and the month\'s allowance also when the only email was already returned', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Your code', text: 'Your code is 135790' });
    expect(await inbox.waitForCode()).toBe('135790');
    // The resend never came.
    const error = await caught(inbox.waitForCode({ timeout: 600 }));
    expect(error.message).toContain('an earlier wait on this inbox already returned it');
    expect(error.message).toContain('QuickInbox may hold back mail from one sender, or from senders new to the account, for a while');
    expect(error.message).toContain(
      "  - Or the account's email allowance for the month may be used up: see the Usage page of the Workspace. Upgrade the plan, or email support@quickinbox.net for more.",
    );
    for (const line of error.message.split('\n').filter((l) => /hold back|allowance/.test(l))) expect(line).not.toMatch(/\d/);
    // An email that is new to the wait, but doesn't fit, did arrive: no such tips then.
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Welcome', text: 'No code here' });
    const other = await caught(inbox.waitForCode({ timeout: 600 }));
    expect(other.message).toContain('"Welcome"');
    expect(other.message).not.toContain('hold back');
    expect(other.message).not.toContain('allowance for the month');
  });
});

test.describe("waits near the test's own timeout", () => {
  test('a wait with almost none of the test left fails at once, blaming the time, not QuickInbox', async ({ mock }) => {
    let left = 60_000;
    const inbox = await withTestTime(mock, () => left).createInbox();
    left = 250;
    const started = performance.now();
    const error = await caught(inbox.waitForEmail());
    expect(performance.now() - started).toBeLessThan(100);
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toBe(
      `Could not wait for the email at ${inbox.address}: the test itself had only 250 ms left, too little to check at all. ` +
        'Give the test more time with test.setTimeout(120_000) or test.slow().',
    );
    expect(error.details).toEqual({ address: inbox.address, timeoutMs: 50, requestedTimeoutMs: 5000, cappedByTestTimeout: true });
    expect((await caught(inbox.waitForCode())).message).toContain('Could not wait for the email with a one-time code at');
    // With a little more left, the wait checks in the time there is.
    left = 400;
    const short = await caught(inbox.waitForEmail());
    expect(short.message).not.toContain('too little to check at all');
    expect(short.message).toContain('The wait stopped early because the test itself had only 400 ms left.');
  });

  test("expectNoEmail that the test's own timeout cuts says so, and asks for more time than the test has", async ({ mock }) => {
    let end = performance.now() + 60_000;
    const runtime: Runtime = { step: (_title, body) => body(), remainingMs: () => end - performance.now(), timeLimit: () => ({ kind: 'test', ms: 90_000 }) };
    const qi = new QuickInbox({ apiKey: TEST_KEY, baseUrl: mock.url, namespace: 'acme7x', pollInterval: 200, timeout: 5000 }, { runtime });
    const inbox = await qi.createInbox();
    const more = "Give the test more time with test.setTimeout(180_000) or test.slow() (the test's timeout is 90 s now).";
    end = performance.now() + 300;
    const none = await caught(inbox.expectNoEmail({ timeout: 5000 }));
    expect(none.message).toContain(`too little to check at all. ${more}`);
    end = performance.now() + 3000;
    const part = await caught(inbox.expectNoEmail({ timeout: 5000 }));
    expect(part.code).toBe('TIMEOUT');
    expect(part.message).toContain(`Could not watch ${inbox.address} for the full 5 s: the test itself had only `);
    expect(part.message).toContain(`No email arrived in that time, but one could still come. ${more}`);
    // The test has the time asked for, but not that and the last check after it: the watch is cut short.
    end = performance.now() + 2000;
    const close = await caught(inbox.expectNoEmail({ timeout: 900 }));
    expect(close.message).toContain(`Could not watch ${inbox.address} for the full 900 ms: the test itself had only `);
    expect(close.message).toContain(`No email arrived in that time, but one could still come. ${more}`);
    // Cut by only a little: the time checked is given in finer units, so it never reads as the full time.
    end = performance.now() + 2680;
    const little = await caught(inbox.expectNoEmail({ timeout: 1200 }));
    expect(little.message).toMatch(
      /for the full 1\.2 s: the test itself had only 2\.7 s left \(the last check runs after the watched time\), so only 11\d\d ms were checked\./,
    );
  });

  test("a wait's times in its details are whole milliseconds", async ({ mock }) => {
    let left = 60_000;
    const inbox = await withTestTime(mock, () => left).createInbox();
    left = 1100.37;
    const error = (await caught(inbox.waitForEmail({ timeout: 10_000 }))) as QuickInboxError;
    expect(error.code).toBe('TIMEOUT');
    const details = error.details as { timeoutMs: number; slowestAnswerMs?: number };
    expect(details.timeoutMs).toBe(900);
    expect(details.slowestAnswerMs).toBeGreaterThan(0);
    expect(Number.isInteger(details.slowestAnswerMs)).toBe(true);
  });
});

test.describe('time windows and clocks', () => {
  test('since skips older emails, and finds them when asked', async ({ client, mock }) => {
    const inbox = await client().createInbox({ tag: 'reused' });
    mock.deliver('acme7x', { to: 'acme7x.reused', subject: 'old', receivedAt: mock.nowSeconds() - 3600 });
    mock.deliverLater(300, 'acme7x', { to: 'acme7x.reused', subject: 'new' });
    expect((await inbox.waitForEmail()).subject).toBe('new');
    const older = await inbox.waitForEmail({ since: Date.now() - 2 * 3600_000 });
    expect(older.subject).toBe('old');
  });

  test('a fixed address skips the emails that were already there when the inbox was made', async ({ client, mock }) => {
    const qi = client();
    mock.deliver('acme7x', { to: 'acme7x.shared-signup', subject: 'left over from the last run', text: 'code 999999' });
    const inbox = await qi.createInbox({ tag: 'shared-signup' });
    mock.deliverLater(400, 'acme7x', { to: 'acme7x.shared-signup', subject: 'this run', text: 'code 123123' });
    expect(await inbox.waitForCode()).toBe('123123');
    expect((await inbox.getEmails()).map((e) => e.subject)).toEqual(['this run']);
    // With since, the older one counts again.
    const old = await inbox.waitForEmail({ since: Date.now() - 60_000 });
    expect(old.subject).toBe('left over from the last run');
    // The same for an address opened with inbox().
    const again = await qi.inbox('acme7x.shared-signup@quickinbox.net');
    const error = await caught(again.waitForEmail({ timeout: 500 }));
    expect(error.message).toContain('Nothing new has arrived at this address since');
    expect(error.message).toContain('2 emails were already at this address when the inbox was made; waits skip those (pass { since } to include them):');
    expect(error.details?.alreadyThere).toHaveLength(2);
    expect(error.details?.arrived).toEqual([]);
  });

  test('an email QuickInbox stamps surely after a fixed-address inbox was made, while its first listing runs, is not taken for one already there', async ({ client, mock }) => {
    const qi = client();
    // QuickInbox's clock is known closely, and the inbox is made late in a second.
    const scratch = await qi.createInbox();
    await narrowClock(() => scratch.getEmails());
    await atMsIntoServerSecond(mock, 600);
    // An email from that same second may be one from before the inbox was made: it counts as already there.
    mock.deliver('acme7x', { to: 'acme7x.fixed-race', subject: 'left over', text: 'code 999999' });
    let listings = 0;
    mock.onRequest = (request) => {
      mock.latencyMs = 0;
      if (request.path !== '/api/business/mail' || listings++ > 0) return;
      // The inbox's first listing is slow, and an email comes while it runs, in the next second.
      mock.latencyMs = 700;
      mock.deliverLater(500, 'acme7x', { to: 'acme7x.fixed-race', subject: 'this run', text: 'code 123123' });
    };
    const inbox = await qi.createInbox({ tag: 'fixed-race' });
    expect(listings).toBe(1);
    expect(await inbox.waitForCode({ timeout: 3000 })).toBe('123123');
    expect((await inbox.getEmails()).map((e) => e.subject)).toEqual(['this run']);
  });

  test("without QuickInbox's clock (its answers carry no Date header), an email from the second a fixed-address inbox was made counts as already there", async ({ client, mock }) => {
    mock.sendDate = false;
    const qi = client();
    await atMsIntoServerSecond(mock, 100);
    mock.deliver('acme7x', { to: 'acme7x.fixed-noclock', subject: 'left over', text: 'code 999999' });
    const inbox = await qi.createInbox({ tag: 'fixed-noclock' });
    mock.deliverLater(300, 'acme7x', { to: 'acme7x.fixed-noclock', subject: 'this run', text: 'code 123123' });
    expect(await inbox.waitForCode({ timeout: 3000 })).toBe('123123');
  });

  test('a since you give leaves out an email from the second before it, which the query still asks for: an older code is not returned for a resend', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    // QuickInbox's clock is known closely, and `since` is well into a second: the query asks from
    // the second before it, and the first code came in that second.
    await narrowClock(() => inbox.getEmails());
    await atMsIntoServerSecond(mock, 400);
    const since = Date.now();
    const second = Math.floor(since / 1000) - 1;
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Your code', text: 'Your code is 111111', receivedAt: second });
    mock.deliverLater(300, 'acme7x', { to: localPart(inbox.address), subject: 'Your new code', text: 'Your code is 222222' });
    expect(await inbox.waitForCode({ since })).toBe('222222');
    expect((await inbox.getEmails({ since })).map((e) => e.subject)).toEqual(['Your new code']);
    expect(mock.requests.filter((r) => r.path === '/api/business/mail').at(-1)?.query.since).toBe(String(second));
  });

  test("uses QuickInbox's clock when QuickInbox is ahead", async ({ client, mock }) => {
    mock.clockOffsetMs = 10 * 60_000;
    const inbox = await client().createInbox();
    mock.deliverLater(300, 'acme7x', { to: localPart(inbox.address), subject: 'from the future' });
    const email = await inbox.waitForEmail();
    expect(email.subject).toBe('from the future');
    // Times are given by this machine's clock.
    expect(Math.abs(inbox.createdAt.getTime() - Date.now())).toBeLessThan(5_000);
    expect(Math.abs(email.receivedAt.getTime() - Date.now())).toBeLessThan(5_000);
  });

  test("a step back of this machine's clock during a check does not hide the emails still to come", async ({ client, mock }) => {
    const realNow = Date.now;
    let armed = false;
    let mailCalls = 0;
    // Right after the first page of the wait's first check, this machine's clock goes back a
    // minute (an NTP step, or a VM resumed). QuickInbox's clock, which stamps the emails, does not.
    const stepping = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await fetch(input, init);
      if (armed && String(input).includes('/api/business/mail?') && ++mailCalls === 1) {
        Date.now = () => realNow.call(Date) - 60_000;
        mock.clockOffsetMs = 60_000;
      }
      return response;
    }) as typeof fetch;
    mock.maxPageSize = 1;
    const inbox = await client({ fetch: stepping }).createInbox();
    mock.deliver('acme7x', { to: 'acme7x.another-test-a', subject: 'not this one' });
    mock.deliver('acme7x', { to: 'acme7x.another-test-b', subject: 'nor this one' });
    try {
      armed = true;
      mock.deliverLater(1500, 'acme7x', { to: localPart(inbox.address), subject: 'after the step' });
      expect((await inbox.waitForEmail({ timeout: 5000 })).subject).toBe('after the step');
      expect(mailCalls).toBeGreaterThan(1);
    } finally {
      Date.now = realNow;
    }
  });

  test("a change of this machine's clock does not stretch or cut a wait, or the time expectNoEmail watches", async ({ client }) => {
    const inbox = await client().createInbox();
    const realNow = Date.now;
    for (const stepMs of [-60_000, 60_000]) {
      for (const call of ['waitForEmail', 'expectNoEmail'] as const) {
        const started = performance.now();
        const step = setTimeout(() => {
          Date.now = () => realNow.call(Date) + stepMs;
        }, 300);
        try {
          if (call === 'waitForEmail') expect((await caught(inbox.waitForEmail({ timeout: 1500 }))).code).toBe('TIMEOUT');
          else await inbox.expectNoEmail({ timeout: 1500 });
        } finally {
          clearTimeout(step);
          Date.now = realNow;
        }
        const took = performance.now() - started;
        expect(took, `${call}, clock moved by ${stepMs / 1000} s`).toBeGreaterThan(1400);
        expect(took, `${call}, clock moved by ${stepMs / 1000} s`).toBeLessThan(3500);
      }
    }
  });

  test.describe("steps of this machine's clock", () => {
    const realNow = Date.now;
    const timers: ReturnType<typeof setTimeout>[] = [];
    /**
     * From `atMs` on, this machine's clock is `stepMs` off the real time, and QuickInbox's is not.
     * `alsoQuickInbox` moves QuickInbox's clock with it, as when this machine slept.
     */
    const stepClock = (mock: { clockOffsetMs: number }, atMs: number, stepMs: number, alsoQuickInbox = false): void => {
      const step = (): void => {
        Date.now = () => realNow.call(Date) + stepMs;
        mock.clockOffsetMs = alsoQuickInbox ? 0 : -stepMs;
      };
      if (atMs <= 0) step();
      else timers.push(setTimeout(step, atMs));
    };
    test.afterEach(() => {
      for (const timer of timers.splice(0)) clearTimeout(timer);
      Date.now = realNow;
    });

    test('expectNoEmail sees an email that arrives after the clock steps forward during the watch', async ({ client, mock }) => {
      const inbox = await client().createInbox();
      stepClock(mock, 500, 60_000);
      mock.deliverLater(1200, 'acme7x', { to: localPart(inbox.address), subject: 'Second welcome' });
      const error = await caught(inbox.expectNoEmail({ timeout: 3000 }));
      expect(error.code).toBe('UNEXPECTED_EMAIL');
      expect(error.message).toContain('Second welcome');
    });

    test('expectNoEmail sees an email that arrives after this machine slept during the watch', async ({ client, mock }) => {
      const inbox = await client().createInbox();
      // Asleep: the system clock and QuickInbox's moved on a minute, this process's monotonic clock did not.
      stepClock(mock, 500, 60_000, true);
      mock.deliverLater(1200, 'acme7x', { to: localPart(inbox.address), subject: 'Second welcome' });
      const error = await caught(inbox.expectNoEmail({ timeout: 3000 }));
      expect(error.code).toBe('UNEXPECTED_EMAIL');
    });

    test('a step back during a wait with since does not drop the email', async ({ client, mock }) => {
      const inbox = await client().createInbox();
      const since = Date.now();
      stepClock(mock, 300, -60_000);
      mock.deliverLater(1000, 'acme7x', { to: localPart(inbox.address), subject: 'Your code', text: 'Your code is 482913' });
      expect(await inbox.waitForCode({ since, timeout: 5000 })).toBe('482913');
    });

    test("since: an email's receivedAt still works after the clock stepped", async ({ client, mock }) => {
      const inbox = await client().createInbox();
      mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Your code', text: 'Code 111111' });
      const first = await inbox.waitForEmail();
      await new Promise((resolve) => setTimeout(resolve, 1100));
      stepClock(mock, 0, -60_000);
      mock.deliverLater(1000, 'acme7x', { to: localPart(inbox.address), subject: 'Your new code', text: 'Code 222222' });
      expect(await inbox.waitForCode({ since: first.receivedAt, timeout: 5000 })).toBe('222222');
      // Once the caller changes that Date, it is a time on this machine's clock again: with the
      // clock a minute behind now, that is later than the call's start, so it counts as that
      // start, after both emails as QuickInbox sees it.
      first.receivedAt.setTime(first.receivedAt.getTime() + 1);
      await new Promise((resolve) => setTimeout(resolve, 1100));
      expect(await inbox.getEmails({ since: first.receivedAt })).toEqual([]);
    });

    test('a step forward before createInbox, with no QuickInbox answer since, does not put the inbox in the future', async ({ client, mock }) => {
      const qi = client();
      await qi.createInbox();
      // The namespace is known now: the next createInbox needs no request of its own.
      stepClock(mock, 0, 60_000);
      const inbox = await qi.createInbox();
      mock.deliverLater(800, 'acme7x', { to: localPart(inbox.address), subject: 'Welcome' });
      expect((await inbox.waitForEmail({ timeout: 5000 })).subject).toBe('Welcome');
    });

    test('a step forward before a wait with since, with no QuickInbox answer since, does not put since in the future', async ({ client, mock }) => {
      const inbox = await client().createInbox();
      stepClock(mock, 0, 60_000);
      const since = Date.now();
      mock.deliverLater(800, 'acme7x', { to: localPart(inbox.address), subject: 'Your code', text: 'Code 482913' });
      expect(await inbox.waitForCode({ since, timeout: 5000 })).toBe('482913');
    });

    test('a step forward before getEmails or deleteEmails with since, with no QuickInbox answer since, still finds the emails', async ({ client, mock }) => {
      const inbox = await client().createInbox();
      mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Just now' });
      stepClock(mock, 0, 60_000);
      expect((await inbox.getEmails({ since: Date.now() - 30_000 })).map((e) => e.subject)).toEqual(['Just now']);
      stepClock(mock, 0, 120_000);
      expect(await inbox.deleteEmails({ since: Date.now() - 30_000 })).toBe(1);
    });

    test("a step during createInbox's own request does not put the inbox in the future", async ({ client, mock }) => {
      let armed = true;
      const stepping = (async (input: string | URL | Request, init?: RequestInit) => {
        const response = await fetch(input, init);
        if (armed && String(input).includes('/api/business/namespaces')) {
          armed = false;
          stepClock(mock, 0, 60_000);
        }
        return response;
      }) as typeof fetch;
      const qi = client({ fetch: stepping });
      // An answer before, so QuickInbox's clock is known (as in any test after the first one).
      await qi.sms.listNumbers();
      const inbox = await qi.createInbox();
      expect(armed).toBe(false);
      mock.deliverLater(800, 'acme7x', { to: localPart(inbox.address), subject: 'Welcome' });
      expect((await inbox.waitForEmail({ timeout: 5000 })).subject).toBe('Welcome');
    });

    test("when QuickInbox's clock can't be read again after a step, making an inbox fails instead of hiding the emails to come", async ({ client, mock }) => {
      const qi = client();
      await qi.createInbox(); // The namespace and QuickInbox's clock are known now.
      stepClock(mock, 0, 60_000);
      // Reading QuickInbox's clock again gets no answer, also when tried again.
      for (let i = 0; i < 3; i++) mock.planned.push({ status: 0, drop: true, path: '/api/business/namespaces' });
      const error = await caught(qi.createInbox());
      expect(error.code).toBe('NETWORK_ERROR');
      expect(mock.planned).toHaveLength(0);
      // Once QuickInbox answers again, the inbox starts on its clock and sees what arrives.
      const inbox = await qi.createInbox();
      mock.deliverLater(500, 'acme7x', { to: localPart(inbox.address), subject: 'Welcome' });
      expect((await inbox.waitForEmail({ timeout: 4000 })).subject).toBe('Welcome');
    });

    test("when QuickInbox's clock can't be read again after a step, getEmails and deleteEmails with since fail instead of leaving emails out", async ({ client, mock }) => {
      const inbox = await client().createInbox();
      mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Just now' });
      stepClock(mock, 0, 60_000);
      const dropped = (): void => {
        for (let i = 0; i < 3; i++) mock.planned.push({ status: 0, drop: true, path: '/api/business/namespaces' });
      };
      dropped();
      expect((await caught(inbox.getEmails({ since: Date.now() - 30_000 }))).code).toBe('NETWORK_ERROR');
      dropped();
      expect((await caught(inbox.deleteEmails({ since: Date.now() - 30_000 }))).code).toBe('NETWORK_ERROR');
      expect(mock.planned).toHaveLength(0);
      expect((await inbox.getEmails({ since: Date.now() - 30_000 })).map((e) => e.subject)).toEqual(['Just now']);
      expect(await inbox.deleteEmails({ since: Date.now() - 30_000 })).toBe(1);
    });

    test("a wait whose reading of QuickInbox's clock fails reads it again at its next check, and finds the email", async ({ client, mock }) => {
      const inbox = await client().createInbox();
      stepClock(mock, 0, 60_000);
      const since = Date.now();
      for (let i = 0; i < 3; i++) mock.planned.push({ status: 0, drop: true, path: '/api/business/namespaces' });
      mock.deliverLater(2500, 'acme7x', { to: localPart(inbox.address), subject: 'Your code', text: 'Your code is 482913' });
      expect(await inbox.waitForCode({ since, timeout: 8000 })).toBe('482913');
      expect(mock.planned).toHaveLength(0);
    });

    test("reading QuickInbox's clock again stays inside the wait's own time when QuickInbox is slow", async ({ client, mock }) => {
      const { fetch: slowed, slow } = slowFetch((url) => url.includes('/api/business/namespaces'), 4000);
      const inbox = await client({ fetch: slowed }).createInbox();
      stepClock(mock, 0, 60_000);
      slow.on = true;
      const started = performance.now();
      const error = await caught(inbox.waitForEmail({ since: Date.now(), timeout: 1000 }));
      expect(error.code).toBe('TIMEOUT');
      expect(performance.now() - started).toBeLessThan(1600);
      // A watch with since checks nothing until the clock is read: then it sees what came meanwhile.
      // Its last check runs after the watched time, as always, here once the clock was read.
      const watch = performance.now();
      mock.deliverLater(500, 'acme7x', { to: localPart(inbox.address), subject: 'Second welcome' });
      const seen = await caught(inbox.expectNoEmail({ since: Date.now(), timeout: 1000 }));
      expect(seen.code).toBe('UNEXPECTED_EMAIL');
      expect(performance.now() - watch).toBeLessThan(5500);
    });

    test("a rate limit on reading QuickInbox's clock again is not waited out: its answer tells the clock", async ({ client, mock }) => {
      const inbox = await client().createInbox();
      stepClock(mock, 0, 60_000);
      const before = mock.requests.length;
      mock.planned.push({
        status: 429,
        body: { error: 'Too many requests with this API key. Please slow down.' },
        headers: { 'retry-after': '3' },
        path: '/api/business/namespaces',
      });
      const since = Date.now();
      mock.deliverLater(300, 'acme7x', { to: localPart(inbox.address), subject: 'Welcome' });
      const started = performance.now();
      expect((await inbox.waitForEmail({ since, timeout: 5000 })).subject).toBe('Welcome');
      expect(performance.now() - started).toBeLessThan(2500);
      expect(mock.requests.slice(before).filter((r) => r.path === '/api/business/namespaces')).toHaveLength(1);
    });

    test('a step of this machine\'s clock under a second does not hide an email that came after since', async ({ client, mock }) => {
      const inbox = await client().createInbox();
      await narrowClock(() => inbox.getEmails());
      // Too small to count as a step on its own: QuickInbox's clock is not read again.
      stepClock(mock, 0, 800);
      await atMsIntoServerSecond(mock, 500);
      const since = Date.now();
      mock.deliverLater(250, 'acme7x', { to: localPart(inbox.address), subject: 'After since', text: 'Code 123456' });
      expect((await inbox.waitForEmail({ since, timeout: 3000 })).subject).toBe('After since');
    });

    test('expectNoEmail sees an email at the very end of the watch, also when this machine\'s clock stepped back under a second', async ({ client, mock }) => {
      let watchStart = Number.POSITIVE_INFINITY;
      let stepped = false;
      const stepping = (async (input: string | URL | Request, init?: RequestInit) => {
        const response = await fetch(input, init);
        // The check at the end of the watch: the only listing after 2.9 s (the first runs at once,
        // and the poll interval is longer than the watch). Not "after 3 s": Node's timers can wake a
        // millisecond or two early, and then that check starts, and can even answer, just before 3 s.
        if (!stepped && String(input).includes('/api/business/mail?') && performance.now() >= watchStart + 2900) {
          stepped = true;
          stepClock(mock, 0, -900);
          // That last answer comes back a little later, as a slow one would.
          await new Promise((resolve) => setTimeout(resolve, 900));
        }
        return response;
      }) as typeof fetch;
      const inbox = await client({ fetch: stepping, pollInterval: 5000 }).createInbox();
      await narrowClock(() => inbox.getEmails());
      // Half a second into a QuickInbox second: the watch ends half a second into one too.
      await atMsIntoServerSecond(mock, 500);
      watchStart = performance.now();
      const watch = caught(inbox.expectNoEmail({ timeout: 3000 }));
      // 2.52 s in: in the QuickInbox second in which the watch ends, before its end.
      setTimeout(() => mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Second welcome' }), 2520);
      const error = await watch;
      expect(stepped).toBe(true);
      expect(error.code).toBe('UNEXPECTED_EMAIL');
      expect(error.message).toContain('Second welcome');
    });

    test('a since taken before this machine\'s clock stepped back counts from the call\'s start, so later emails still count', async ({ client, mock }) => {
      const inbox = await client().createInbox();
      const since = Date.now();
      stepClock(mock, 0, -60_000);
      mock.deliverLater(1000, 'acme7x', { to: localPart(inbox.address), subject: 'Your code', text: 'Your code is 482913' });
      expect(await inbox.waitForCode({ since, timeout: 5000 })).toBe('482913');
    });
  });

  test('a wait with a since before 1970, even one too early for a Date, reads from the start and ends with TIMEOUT', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Hello', from: 'hi@app.example', text: 'No code here' });
    for (const since of [-Number.MAX_VALUE, Number.MIN_SAFE_INTEGER, new Date(-8.64e15), -5]) {
      const error = await caught(inbox.waitForCode({ since, timeout: 600 }));
      expect(error.code).toBe('TIMEOUT');
      expect(error.message).toContain('"Hello" from hi@app.example: no one-time code found in it');
      expect(error.details?.since).toBe('1970-01-01T00:00:00.000Z');
    }
    expect((await inbox.getEmails({ since: -Number.MAX_VALUE })).map((email) => email.subject)).toEqual(['Hello']);
  });

  test('a since later than the call\'s start counts as its start', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.deliverLater(400, 'acme7x', { to: localPart(inbox.address), subject: 'Your code', text: 'Your code is 482913' });
    expect(await inbox.waitForCode({ since: Date.now() + 3_600_000, timeout: 4000 })).toBe('482913');
  });

  test("uses QuickInbox's clock when QuickInbox is behind", async ({ client, mock }) => {
    mock.clockOffsetMs = -10 * 60_000;
    const inbox = await client().createInbox();
    mock.deliverLater(300, 'acme7x', { to: localPart(inbox.address), subject: 'from the past' });
    const email = await inbox.waitForEmail();
    expect(email.subject).toBe('from the past');
    expect(Math.abs(email.receivedAt.getTime() - Date.now())).toBeLessThan(5_000);
  });

  test('a since you give is on your clock, even when QuickInbox is behind', async ({ client, mock }) => {
    mock.clockOffsetMs = -10 * 60_000;
    const inbox = await client().createInbox({ tag: 'clock-check' });
    // Two minutes ago, by QuickInbox's clock.
    mock.deliver('acme7x', { to: 'acme7x.clock-check', subject: 'two minutes ago', receivedAt: mock.nowSeconds() - 120 });
    mock.deliverLater(300, 'acme7x', { to: 'acme7x.clock-check', subject: 'just now' });
    expect((await inbox.waitForEmail({ since: Date.now() - 60_000 })).subject).toBe('just now');
    expect((await inbox.waitForEmail({ since: new Date(Date.now() - 180_000) })).subject).toBe('two minutes ago');
  });

  test('a signal cancels the wait', async ({ client }) => {
    const inbox = await client().createInbox();
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('test is over')), 300);
    const error = await caught(inbox.waitForEmail({ signal: controller.signal }));
    expect(error.code).toBe('ABORTED');
    expect(error.message).toContain('test is over');
  });
});

test.describe('addresses, lists and deletes', () => {
  test('inbox() watches an address you already have, in your namespace only', async ({ client, mock }) => {
    const qi = client();
    const inbox = await qi.inbox('ACME7X.Shared-User@QuickInbox.net');
    expect(inbox.address).toBe('acme7x.shared-user@quickinbox.net');
    mock.deliverLater(200, 'acme7x', { to: 'acme7x.shared-user', subject: 'hello' });
    expect((await inbox.waitForEmail()).subject).toBe('hello');
    for (const bad of ['someone@example.com', 'acme7x@quickinbox.net', 'acme7x.@quickinbox.net', 'other.user@quickinbox.net']) {
      expect((await caught(qi.inbox(bad))).code).toBe('INVALID_ARGUMENT');
    }
  });

  test('getEmails lists, deleteEmails cleans up, deleteEmail says when it was already gone', async ({ client, mock }) => {
    const qi = client();
    const inbox = await qi.createInbox();
    const local = localPart(inbox.address);
    const a = mock.deliver('acme7x', { to: local, subject: 'a' });
    mock.deliver('acme7x', { to: local, subject: 'b' });
    mock.deliver('acme7x', { to: 'acme7x.other', subject: 'c' });
    expect((await inbox.getEmails()).map((e) => e.subject)).toEqual(['a', 'b']);
    expect((await qi.getEmail(a.id)).subject).toBe('a');
    expect(await inbox.deleteEmails()).toBe(2);
    expect(await inbox.getEmails()).toEqual([]);
    expect(mock.mail.get('acme7x')).toHaveLength(1);
    // The real API answers 200 { deleted: false } for an email that is already gone.
    expect(await qi.deleteEmail(a.id)).toBe(false);
    expect((await caught(qi.getEmail(a.id))).code).toBe('NOT_FOUND');
    expect((await caught(qi.getEmail({ id: a.id } as never))).message).toContain('Pass email.id, not the email itself.');
    expect((await caught(qi.deleteEmail('..'))).code).toBe('INVALID_ARGUMENT');
  });

  test('a delete whose answer was lost, then retried, still counts', async ({ client, mock }) => {
    const qi = client();
    const inbox = await qi.createInbox();
    const email = mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'gone after the first try' });
    mock.planned.push({ status: 0, method: 'DELETE', path: `/api/business/mail/${email.id}`, dropAfterAction: true });
    expect(await qi.deleteEmail(email.id)).toBe(true);
    expect(mock.requests.filter((r) => r.method === 'DELETE')).toHaveLength(2);
  });

  test("a key that can read but not delete the namespace's mail gets FORBIDDEN, not a silent false", async ({ client, mock }) => {
    mock.memberKey = true;
    const qi = client();
    const inbox = await qi.createInbox();
    const email = mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'stays' });
    const one = await caught(qi.deleteEmail(email.id));
    expect(one.code).toBe('FORBIDDEN');
    expect(one.message).toContain('Only the person who made the namespace, or a team Owner or Admin');
    expect((await caught(inbox.deleteEmails())).code).toBe('FORBIDDEN');
    expect(mock.mail.get('acme7x')).toHaveLength(1);
  });

  test('deleteEmails({ since }) also clears older mail at a fixed address', async ({ client, mock }) => {
    mock.deliver('acme7x', { to: 'acme7x.fixed', subject: 'yesterday', receivedAt: mock.nowSeconds() - 20 * 3600 });
    mock.deliver('acme7x', { to: 'acme7x.fixed', subject: 'an hour ago', receivedAt: mock.nowSeconds() - 3600 });
    const inbox = await client().createInbox({ tag: 'fixed' });
    expect(await inbox.deleteEmails()).toBe(0);
    expect(await inbox.deleteEmails({ since: Date.now() - 24 * 3600_000 })).toBe(2);
    expect(mock.mail.get('acme7x')).toHaveLength(0);
  });

  test('a namespace with more emails than one listing reads gives TOO_MANY_EMAILS, not a short list', async ({ client, mock }) => {
    mock.maxPageSize = 2;
    const inbox = await client().createInbox();
    for (let i = 0; i < 120; i++) mock.deliver('acme7x', { to: `acme7x.other${i}`, subject: `noise ${i}` });
    const error = await caught(inbox.getEmails());
    expect(error.code).toBe('TOO_MANY_EMAILS');
    expect(error.message).toContain('Pass a later { since }');
    expect((await caught(inbox.deleteEmails())).code).toBe('TOO_MANY_EMAILS');
    // Passing would claim more than was checked.
    expect((await caught(inbox.expectNoEmail({ timeout: 500 }))).code).toBe('TOO_MANY_EMAILS');
  });

  test('attachments can be listed and downloaded', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.deliver('acme7x', {
      to: localPart(inbox.address),
      subject: 'Your invoice',
      text: 'Attached.',
      attachments: [{ id: 'a1', filename: 'invoice.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.7 test') }],
    });
    const email = await inbox.waitForEmail();
    expect(email.attachments).toHaveLength(1);
    expect(email.attachments[0]?.filename).toBe('invoice.pdf');
    expect(email.attachments[0]?.size).toBe(13);
    expect((await email.attachments[0]!.download()).toString()).toBe('%PDF-1.7 test');
  });

  test('getCode and getLink explain what they saw', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.deliver('acme7x', {
      to: localPart(inbox.address),
      subject: 'Hello',
      text: 'Nothing to see',
      html: '<a href="https://app.example/terms">Terms</a><a href="https://app.example/privacy">Privacy</a>',
    });
    const email = await inbox.waitForEmail();
    const noCode = await caught(() => email.getCode());
    expect(noCode.code).toBe('CODE_NOT_FOUND');
    expect(noCode.message).toContain('Nothing to see');
    const noLink = await caught(() => email.getLink());
    expect(noLink.code).toBe('LINK_NOT_FOUND');
    expect(noLink.message).toContain('https://app.example/terms');
    // The hint's host is a placeholder, so nobody takes it for a real one.
    expect(noLink.message).toMatch(/\nPass \{ match: "part of the link or its text" \} or \{ host: "your-app\.example" \} to pick one\.$/);
    expect(email.getLink({ match: 'privacy' })).toBe('https://app.example/privacy');
    // When what was passed fits no link, the message says so, rather than ask for it again.
    const byMatch = await caught(() => email.getLink({ match: /reset/ }));
    expect(byMatch.message).toContain('No link matching /reset/ found in the email "Hello"');
    expect(byMatch.message).toMatch(/\nNo link fits the \{ match \} you passed: compare it with the links above\.$/);
    const byHost = await caught(() => email.getLink({ host: 'other.example' }));
    expect(byHost.message).toMatch(
      /\nNo link fits the \{ host \} you passed: compare it with the links above, or pass \{ match: "part of the link or its text" \} to pick one\.$/,
    );
    const byBoth = await caught(() => email.getLink({ match: 'reset', host: 'app.example' }));
    expect(byBoth.message).toMatch(/\nNo link fits the \{ match \} and \{ host \} you passed: compare them with the links above\.$/);
  });

  test('getCode with options says no code fits what was passed, and suggests only what was not', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Sign in', text: 'Your code is 48.' });
    const email = await inbox.waitForEmail();
    const end = async (options: object): Promise<string> => (await caught(() => email.getCode(options))).message.split('". ').at(-1)!;
    expect(await end({})).toBe(
      'If the code has letters, pass { alphanumeric: true }; for a code of another length pass { length: 6 }; for an unusual format pass { pattern: /Code: (\\w+)/ }.',
    );
    expect(await end({ length: 6 })).toBe(
      'No code fits what was passed (exactly 6 characters). If the code has letters, pass { alphanumeric: true }; for an unusual format pass { pattern: /Code: (\\w+)/ }.',
    );
    expect(await end({ alphanumeric: true, length: { min: 5 } })).toBe(
      'No code fits what was passed (5 to 12 characters, letters allowed). For an unusual format pass { pattern: /Code: (\\w+)/ }.',
    );
    expect(await end({ alphanumeric: true })).toBe(
      'No code fits what was passed (letters allowed). For a code of another length pass { length: 6 }; for an unusual format pass { pattern: /Code: (\\w+)/ }.',
    );
    expect(await end({ pattern: /PIN: (\d+)/ })).toBe('No code fits the pattern /PIN: (\\d+)/ you passed: check that it matches the code as it is written in the message.');
    expect(email.getCode({ length: 2 })).toBe('48');
  });

  test('an email with more than 500 links: the first 500 are read, and the messages say so', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const text = Array.from({ length: 501 }, (_, i) => `https://s.example/${i + 1}`).join('\n');
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Catalog', text });
    const email = await inbox.waitForEmail();
    expect(email.truncated).toBe(false);
    expect(email.links).toHaveLength(500);
    expect(email.links.at(-1)).toBe('https://s.example/500');
    expect(email.linkDetails).toHaveLength(500);
    const noLink = await caught(() => email.getLink());
    expect(noLink.message).toContain('It has 500 links or more (this package reads the first 500):\n  - https://s.example/1\n');
    expect(email.linkMissReason()).toBe(
      'no verification or sign-in link in it: it has 500 or more other links (the first 500 were read); pass { match } or { host } to pick one',
    );
    expect(email.getLink({ match: 's.example/500' })).toBe('https://s.example/500');
    expect(email.findLink({ match: 's.example/501' })).toBeNull();
  });
});

test.describe('expectNoEmail', () => {
  test('an email that arrived after the watched time does not count', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    await inbox.getEmails();
    // Received (by QuickInbox's clock) well after the 800 ms this call watches.
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'later on', receivedAt: mock.nowSeconds() + 30 });
    await inbox.expectNoEmail({ timeout: 800 });
  });

  test('passes when nothing arrives in the time given', async ({ client }) => {
    const inbox = await client().createInbox();
    const started = Date.now();
    await inbox.expectNoEmail({ timeout: 700 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(650);
  });

  test('fails with UNEXPECTED_EMAIL when an email arrives', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    mock.deliverLater(200, 'acme7x', { to: localPart(inbox.address), subject: 'Welcome (again)', from: 'hi@app.example' });
    const error = await caught(inbox.expectNoEmail({ timeout: 3000 }));
    expect(error.code).toBe('UNEXPECTED_EMAIL');
    expect(error.message).toContain('"Welcome (again)" from hi@app.example');
  });

  test('emails an earlier wait returned, and emails the filters leave out, do not count', async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const local = localPart(inbox.address);
    mock.deliver('acme7x', { to: local, subject: 'Your code', text: 'code 424242' });
    expect(await inbox.waitForCode()).toBe('424242');
    mock.deliver('acme7x', { to: local, subject: 'Reset your password' });
    await inbox.expectNoEmail({ subject: 'code', timeout: 600 });
    expect((await caught(inbox.expectNoEmail({ timeout: 600 }))).code).toBe('UNEXPECTED_EMAIL');
  });

  test('needs a time to watch', async ({ client }) => {
    const inbox = await client().createInbox();
    expect((await caught(inbox.expectNoEmail({ timeout: 0 }))).code).toBe('INVALID_ARGUMENT');
  });
});

test.describe('custom domains', () => {
  test('mail to <namespace>.<tag>@your-domain reaches the inbox; other addresses on the domain do not', async ({ client, mock }) => {
    mock.namespaces = [{ id: 2, prefix: 'mine', domain: 'mail.acme.example', status: 'active' }];
    const qi = client({ namespace: 'mine' });
    const inbox = await qi.createInbox({ label: 'Sign up' });
    expect(inbox.address).toMatch(/^mine\.sign-up-[a-z]{8}@mail\.acme\.example$/);
    mock.receiveLater(300, inbox.address, { subject: 'Your code', text: 'Your code is 551122' });
    expect(await inbox.waitForCode()).toBe('551122');
    // The domain's own mailbox is not a namespace: the API can't list it.
    expect(mock.receive('hello@mail.acme.example', { subject: 'flat' })).toBeUndefined();
    expect((await caught(qi.inbox('hello@mail.acme.example'))).code).toBe('INVALID_ARGUMENT');
    const bare = await qi.inbox('mine@mail.acme.example');
    mock.receiveLater(200, 'mine@mail.acme.example', { subject: 'to the bare prefix' });
    expect((await bare.waitForEmail()).subject).toBe('to the bare prefix');
  });

  test('on a custom domain, where QuickInbox keeps the whole From header, from is the address alone', async ({ client, mock }) => {
    mock.namespaces = [{ id: 2, prefix: 'mine', domain: 'mail.acme.example', status: 'active' }];
    const inbox = await client({ namespace: 'mine' }).createInbox();
    const header = '"Acme, Inc." <no-reply@acme.example>';
    mock.receive(inbox.address, { from: header, subject: 'Your code', text: 'Your code is 551122', headers: [{ key: 'From', value: header }] });
    const missed = await caught(inbox.waitForEmail({ from: /^billing@/, timeout: 700 }));
    expect(missed.code).toBe('TIMEOUT');
    expect(missed.message).toContain('"Your code" from no-reply@acme.example: sender doesn\'t match /^billing@/');
    expect((missed.details?.arrived as { from: string }[])[0]?.from).toBe('no-reply@acme.example');
    const email = await inbox.waitForEmail({ from: /^no-reply@acme\.example$/ });
    expect(email.from).toBe('no-reply@acme.example');
    expect(email.header('from')).toBe(header);
  });

  test('mail to the same name @quickinbox.net is not taken for a custom-domain inbox, and the timeout points at it', async ({ client, mock }) => {
    mock.namespaces = [{ id: 2, prefix: 'mine', domain: 'mail.acme.example', status: 'active' }];
    const qi = client({ namespace: 'mine' });
    const inbox = await qi.createInbox({ label: 'Sign up' });
    const local = localPart(inbox.address);
    // QuickInbox files quickinbox.net mail by the namespace's name alone, and keeps only the part before the @.
    const stored = mock.receive(`${local}@quickinbox.net`, { subject: 'Wrong domain', text: 'Your code is 112233' });
    expect(stored?.to).toBe(local);
    const error = await caught(inbox.waitForEmail({ timeout: 800 }));
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toContain(`In that time an email went to ${local}@quickinbox.net in the same namespace. Is the app sending there instead?`);
    expect((await qi.getEmail(stored!.id)).to).toBe(`${local}@quickinbox.net`);
  });

  test('a quickinbox.net inbox in a namespace with a domain of its own points at mail to the same name on that domain', async ({ client, mock }) => {
    mock.namespaces = [{ id: 2, prefix: 'mine', domain: 'mail.acme.example', status: 'active' }];
    const qi = client({ namespace: 'mine' });
    const inbox = await qi.inbox('mine.qa@quickinbox.net');
    mock.receive('mine.qa@mail.acme.example', { subject: 'Other domain', text: 'Your code is 112234' });
    const error = await caught(inbox.waitForEmail({ timeout: 800 }));
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toContain('In that time an email went to mine.qa@mail.acme.example in the same namespace. Is the app sending there instead?');
    expect(error.details?.nearMisses).toEqual(['mine.qa@mail.acme.example']);
  });

  test("inbox() watches <namespace>.<tag>@quickinbox.net in a namespace with a domain of its own, and that address only", async ({ client, mock }) => {
    // In a namespace on quickinbox.net, the message names that domain alone.
    expect((await caught(client().inbox('other.qa@quickinbox.net'))).message).toBe(
      '"other.qa@quickinbox.net" is not an address in the namespace "acme7x": its addresses look like acme7x.anything@quickinbox.net. ' +
        'To read another namespace, pass { namespace } to the client.',
    );
    mock.namespaces = [{ id: 2, prefix: 'mine', domain: 'mail.acme.example', status: 'active' }];
    const qi = client({ namespace: 'mine' });
    // With QuickInbox's own `to` filter, and without it (the package then picks the address out).
    for (const supportsTo of [false, true]) {
      mock.supportsToFilter = supportsTo;
      const inbox = await qi.inbox('Mine.QA@QuickInbox.net');
      expect(inbox.address).toBe('mine.qa@quickinbox.net');
      mock.receive('mine.qa@mail.acme.example', { subject: 'On the namespace domain' });
      const stored = mock.receive('mine.qa@quickinbox.net', { subject: 'On quickinbox.net', text: 'Your code is 667788' });
      expect(stored?.to).toBe('mine.qa');
      const email = await inbox.waitForEmail({ timeout: 2000 });
      expect(email.subject).toBe('On quickinbox.net');
      expect(email.to).toBe('mine.qa@quickinbox.net');
      const listed = mock.requests.filter((r) => r.path === '/api/business/mail').at(-1);
      expect(listed?.query.to).toBe('mine.qa');
    }
    mock.supportsToFilter = false;
    expect((await caught(qi.inbox('other.qa@quickinbox.net'))).message).toBe(
      '"other.qa@quickinbox.net" is not an address in the namespace "mine": its addresses look like mine.anything@mail.acme.example ' +
        'or mine.anything@quickinbox.net. To read another namespace, pass { namespace } to the client.',
    );
    // The bare namespace name is an address on the namespace's own domain only.
    expect((await caught(qi.inbox('mine@quickinbox.net'))).code).toBe('INVALID_ARGUMENT');
  });

  test('sendEmail from a custom-domain namespace uses <namespace>.sender@ the domain', async ({ client, mock }) => {
    mock.namespaces = [{ id: 2, prefix: 'mine', domain: 'mail.acme.example', status: 'active' }];
    mock.plan = 'paid';
    const qi = client({ namespace: 'mine' });
    const inbox = await qi.createInbox();
    const sent = await qi.sendEmail({ to: inbox.address, subject: 'Code', text: 'Your code is 300400' });
    expect(sent.from).toBe('mine.sender@mail.acme.example');
    expect(await inbox.waitForCode()).toBe('300400');
    const badSender = await caught(qi.sendEmail({ from: 'acme-app@mail.acme.example', to: inbox.address, subject: 'x', text: 'y' }));
    expect(badSender.code).toBe('NOT_FOUND');
    expect(badSender.message).toContain('"acme-app" isn\'t a namespace on this account for mail.acme.example');
  });
});

test.describe('options that are null or of the wrong kind', () => {
  test('null options are the same as none', async ({ client, mock }) => {
    const qi = client();
    const inbox = await qi.createInbox(null as never);
    const to = localPart(inbox.address);
    mock.deliver('acme7x', { to, subject: 'Your code', text: 'Your code is 482913. Confirm: https://app.example/verify?t=1' });
    const email = await inbox.waitForEmail(null as never);
    expect(email.findCode(null as never)).toBe('482913');
    expect(email.getCode(null as never)).toBe('482913');
    expect(email.findLink(null as never)).toBe('https://app.example/verify?t=1');
    expect(email.getLink(null as never)).toBe('https://app.example/verify?t=1');
    mock.deliver('acme7x', { to, subject: 'Your new code', text: 'Your code is 551230' });
    expect(await inbox.waitForCode(null as never)).toBe('551230');
    mock.deliver('acme7x', { to, subject: 'Confirm', text: 'Confirm: https://app.example/verify?t=2' });
    expect(await inbox.waitForLink(null as never)).toBe('https://app.example/verify?t=2');
    expect(await inbox.getEmails(null as never)).toHaveLength(3);
    expect(await inbox.deleteEmails(null as never)).toBe(3);
    // A null or blank sender is the same as none: the namespace's own sender address.
    expect((await qi.sendEmail({ from: null, to: inbox.address, subject: 'Sent', text: 'Hello' })).from).toBe('acme7x.sender@quickinbox.net');
    expect((await qi.sendEmail({ from: '  ', to: inbox.address, subject: 'Sent again', text: 'Hello' })).from).toBe('acme7x.sender@quickinbox.net');
    const sent = mock.requests.filter((r) => r.method === 'POST' && r.path === '/api/business/mail/send');
    expect(sent).toHaveLength(2);
  });

  /** An AbortSignal that isn't this realm's own, such as one from a vm context or a test runner's sandbox. */
  class OtherSignal extends EventTarget {
    aborted = false;
    reason: unknown = undefined;
    throwIfAborted(): void {
      if (this.aborted) throw this.reason;
    }
    abort(): void {
      this.aborted = true;
      this.reason = new Error('stop');
      this.dispatchEvent(new Event('abort'));
    }
  }

  test("a signal that isn't this realm's own AbortSignal still works, and still stops a wait", async ({ client, mock }) => {
    const inbox = await client().createInbox();
    const other = new OtherSignal();
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Hi', text: 'Hello' });
    expect((await inbox.waitForEmail({ signal: other as never })).subject).toBe('Hi');
    expect(await inbox.getEmails({ signal: other as never })).toHaveLength(1);
    setTimeout(() => other.abort(), 300);
    const error = await caught(inbox.waitForEmail({ signal: other as never }));
    expect(error.code).toBe('ABORTED');
  });

  test("inside a test, whose end has a signal of its own, a wrong signal still fails with INVALID_ARGUMENT, and another realm's works", async ({ mock }) => {
    const testEnded = new AbortController();
    const runtime: Runtime = { step: (_title, body) => body(), remainingMs: () => undefined, signal: testEnded.signal };
    const qi = new QuickInbox({ apiKey: TEST_KEY, baseUrl: mock.url, namespace: 'acme7x', pollInterval: 200, timeout: 5000 }, { runtime });
    const inbox = await qi.createInbox();
    const before = mock.requests.length;
    const wrong = await caught(inbox.waitForEmail({ signal: {} as never }));
    expect(wrong.code).toBe('INVALID_ARGUMENT');
    expect(wrong.message).toMatch(/^"signal" must be an AbortSignal/);
    expect(mock.requests.length).toBe(before);
    const other = new OtherSignal();
    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Hi', text: 'Hello' });
    expect((await inbox.waitForEmail({ signal: other as never })).subject).toBe('Hi');
    setTimeout(() => other.abort(), 300);
    expect((await caught(inbox.waitForEmail({ signal: other as never }))).code).toBe('ABORTED');
  });

  test('options of the wrong kind fail with INVALID_ARGUMENT, before any request', async ({ client, mock }) => {
    const qi = client();
    const inbox = await qi.createInbox();
    const before = mock.requests.length;
    const refused = async (call: Promise<unknown> | (() => unknown), text: string | RegExp): Promise<void> => {
      const error = await caught(call);
      expect(error.code).toBe('INVALID_ARGUMENT');
      if (typeof text === 'string') expect(error.message).toBe(text);
      else expect(error.message).toMatch(text);
    };
    await refused(inbox.waitForEmail('Welcome' as never), 'waitForEmail() takes its options as an object, such as { timeout: 30_000 }, got a string.');
    await refused(inbox.waitForCode(6 as never), 'waitForCode() takes its options as an object, such as { timeout: 30_000 }, got number 6.');
    await refused(inbox.waitForLink([] as never), /^waitForLink\(\) takes its options as an object, .*got an array\.$/);
    await refused(inbox.expectNoEmail(true as never), 'expectNoEmail() takes its options as an object, such as { timeout: 5000 }, got boolean true.');
    await refused(
      inbox.getEmails(new Date() as never),
      'getEmails() takes its options as an object, such as { since: Date.now() - 60_000 }, got a Date. To give a time, pass it as { since: date }.',
    );
    // Only where the options can hold a time does the message offer { since }.
    await refused(inbox.waitForCode(new Date() as never), 'waitForCode() takes its options as an object, such as { timeout: 30_000 }, got a Date.');
    await refused(qi.getEmail(new Date() as never), 'An email id must be a non-empty string such as email.id, got a Date.');
    await refused(inbox.waitForEmail({ includeSeen: 'false' as never }), '"includeSeen" must be true or false, got "false".');
    await refused(inbox.waitForCode({ includeSeen: 1 as never }), '"includeSeen" must be true or false, got number 1.');
    await refused(inbox.waitForEmail({ timeout: [] as never }), '"timeout" must be a number of milliseconds (0 or more), got an array.');
    await refused(inbox.expectNoEmail({ timeout: {} as never }), '"timeout" must be a number of milliseconds (0 or more), got an object.');
    await refused(inbox.deleteEmails(60_000 as never), /^deleteEmails\(\) takes its options as an object/);
    await refused(inbox.waitForCode({ length: 0 }), /^"length" must be a whole number/);
    await refused(inbox.waitForCode({ length: { min: 9 } }), /without "max" a code has at most 8/);
    await refused(inbox.waitForCode({ pattern: '\\d{6}' as never }), /^"pattern" must be a regular expression/);
    await refused(inbox.waitForLink({ host: 42 as never }), /^"host" must be a host name/);
    await refused(inbox.waitForLink({ match: {} as never }), /^"match" must be a string or a regular expression/);
    await refused(inbox.getEmails({ signal: 'stop' as never }), /^"signal" must be an AbortSignal/);
    await refused(inbox.waitForEmail({ signal: {} as never, timeout: 1000 }), /^"signal" must be an AbortSignal/);
    await refused(qi.createInbox('signup' as never), "createInbox() takes its options as an object, such as { label: 'signup' }, got a string.");
    await refused(qi.sendEmail({ to: inbox.address, subject: 'Hi', text: 42 as never }), 'sendEmail() takes "text" as a string, got number 42.');
    await refused(qi.getTotpCode('JBSWY3DPEHPK3PXP', 5 as never), 'getTotpCode() takes its options as an object, such as { minSecondsLeft: 5 }, got number 5.');
    expect(mock.requests.length).toBe(before);

    mock.deliver('acme7x', { to: localPart(inbox.address), subject: 'Your code', text: 'Your code is 482913' });
    const email = await inbox.waitForEmail();
    await refused(() => email.getCode('6' as never), 'getCode() takes its options as an object, such as { length: 6 }, got a string.');
    await refused(() => email.findLink(5 as never), "findLink() takes its options as an object, such as { host: 'app.example' }, got number 5.");
    await refused(() => email.getLink({ host: '' }), /^"host" must be a host name/);
    const header = (kind: string) => `header() takes the header's name as a string, such as 'Reply-To', got ${kind}.`;
    await refused(() => email.header(undefined as never), header('undefined'));
    await refused(() => email.header(null as never), header('null'));
    await refused(() => email.header(5 as never), header('number 5'));
    await refused(() => email.header({} as never), header('an object'));
    expect(email.header('')).toBeUndefined();
    // What a wait says about an email it skipped: null options are the same as none here too.
    expect(email.codeMissReason(null as never)).toBe(email.codeMissReason());
    expect(email.linkMissReason(null as never)).toBe(email.linkMissReason());
  });
});

