import { QuickInbox } from '../../src/client.js';
import type { Runtime } from '../../src/context.js';
import type { QuickInboxError } from '../../src/errors.js';
import { LISTED_MESSAGES } from '../../src/sms.js';
import { TEST_KEY, totp, type LoggedRequest, type MockQuickInbox } from '../support/mock-server.js';
import { atMsIntoServerSecond, caught, expect, narrowClock, test } from '../support/setup.js';

/** A client as the fixtures make it, in a test whose time left is whatever `left()` says. */
function withTestTime(mock: MockQuickInbox, left: () => number, testTimeoutMs?: number): QuickInbox {
  const runtime: Runtime = { step: (_title, body) => body(), remainingMs: left, timeLimit: () => ({ kind: 'test', ms: testTimeoutMs }) };
  return new QuickInbox({ apiKey: TEST_KEY, baseUrl: mock.url, namespace: 'acme7x', pollInterval: 200, timeout: 5000 }, { runtime });
}

test.describe('text messages', () => {
  test('uses the oldest active number, and skips the messages already on it', async ({ client, mock }) => {
    mock.addNumber('+15550000001', 'released');
    const first = mock.addNumber('+15550000002');
    mock.addNumber('+15550000003');
    // The API lists numbers newest first; the default is still the oldest active one.
    mock.sendSms(first.id, '+15559990000', 'Old code 111111');
    const phone = await client().sms.getPhone();
    expect(phone.number).toBe('+15550000002');
    mock.sendSms(first.id, 'AcmeBank', 'Your Acme code is 902114. Do not share it.', 500);
    expect(await phone.waitForCode()).toBe('902114');
    expect((await phone.getMessages()).map((m) => m.body)).toEqual(['Your Acme code is 902114. Do not share it.']);
    const all = await phone.getMessages({ since: Date.now() - 60_000 });
    expect(all.map((m) => m.body)).toEqual(['Old code 111111', 'Your Acme code is 902114. Do not share it.']);
  });

  test('a text QuickInbox stamps surely after the phone was made, while its first listing runs, is not taken for one already there', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000021');
    const qi = client();
    // QuickInbox's clock is known closely, and the phone is made late in a second.
    await narrowClock(() => qi.sms.listNumbers());
    await atMsIntoServerSecond(mock, 600);
    // A text from that same second may be one from before the phone was made: it counts as already there.
    mock.sendSms(number.id, 'App', 'Your code is 111111');
    let listings = 0;
    mock.onRequest = (request) => {
      mock.latencyMs = 0;
      if (request.path !== `/api/business/sms/numbers/${number.id}/messages` || listings++ > 0) return;
      // The phone's first listing is slow, and a text comes while it runs, in the next second.
      mock.latencyMs = 700;
      mock.sendSms(number.id, 'App', 'Your code is 482913', 500);
    };
    const phone = await qi.sms.getPhone();
    expect(listings).toBe(1);
    expect(await phone.waitForCode({ timeout: 3000 })).toBe('482913');
    expect((await phone.getMessages()).map((m) => m.body)).toEqual(['Your code is 482913']);
  });

  test("without QuickInbox's clock (its answers carry no Date header), a text from the second the phone was made counts as already there", async ({ client, mock }) => {
    mock.sendDate = false;
    const number = mock.addNumber('+15550000024');
    const qi = client();
    await atMsIntoServerSecond(mock, 100);
    mock.sendSms(number.id, 'App', 'Your code is 111111');
    const phone = await qi.sms.getPhone();
    mock.sendSms(number.id, 'App', 'Your code is 482913', 300);
    expect(await phone.waitForCode({ timeout: 3000 })).toBe('482913');
  });

  test('listNumbers gives every number, oldest first', async ({ client, mock }) => {
    mock.addNumber('+15550000011', 'released');
    mock.addNumber('+15550000012');
    const numbers = await client().sms.listNumbers();
    expect(numbers.map((n) => [n.number, n.status])).toEqual([
      ['+15550000011', 'released'],
      ['+15550000012', 'active'],
    ]);
    expect(numbers[0]?.createdAt).toBeInstanceOf(Date);
  });

  test('picks a number by its digits or id, by the phoneNumber option or QUICKINBOX_PHONE_NUMBER, and explains a missing one', async ({ client, mock }) => {
    const a = mock.addNumber('+15550000003');
    const b = mock.addNumber('+15550000004');
    const qi = client();
    expect((await qi.sms.getPhone('+1 (555) 000-0003')).id).toBe(a.id);
    expect((await qi.sms.getPhone(b.id)).number).toBe('+15550000004');
    expect((await client({ phoneNumber: '+15550000004' }).sms.getPhone()).id).toBe(b.id);
    // The id, as listNumbers() gives it: a number, or the same as a string.
    const [listedA] = await qi.sms.listNumbers();
    expect((await client({ phoneNumber: listedA!.id }).sms.getPhone()).number).toBe('+15550000003');
    expect((await client({ phoneNumber: String(b.id) }).sms.getPhone()).number).toBe('+15550000004');
    const missingId = await caught(client({ phoneNumber: 9999 }).sms.getPhone());
    expect(missingId.message).toContain('The phone number or id "9999" (from the phoneNumber option) is not on this QuickInbox account.');
    process.env.QUICKINBOX_PHONE_NUMBER = String(b.id);
    expect((await client().sms.getPhone()).number).toBe('+15550000004');
    const error = await caught(qi.sms.getPhone('+19998887777'));
    expect(error.code).toBe('NO_PHONE_NUMBER');
    expect(error.message).toContain('The phone number or id "+19998887777" is not on this QuickInbox account.');
    expect(error.message).toContain('+15550000003 (active)');
    expect(error.message).not.toContain('Check ');
    // A number that wasn't passed to getPhone(), as the phone fixture takes it: the error names its setting.
    process.env.QUICKINBOX_PHONE_NUMBER = '4242';
    const fromEnv = await caught(client().sms.getPhone());
    expect(fromEnv.code).toBe('NO_PHONE_NUMBER');
    expect(fromEnv.message).toContain('The phone number or id "4242" (from QUICKINBOX_PHONE_NUMBER) is not on this QuickInbox account.');
    expect(fromEnv.message).toContain('Check QUICKINBOX_PHONE_NUMBER, or unset it to use your oldest active number.');
    const fromOption = await caught(client({ phoneNumber: '+19998887777' }).sms.getPhone());
    expect(fromOption.message).toContain('The phone number or id "+19998887777" (from the phoneNumber option) is not on this QuickInbox account.');
    expect(fromOption.message).toContain('Check the phoneNumber option, or leave it out to use your oldest active number.');
    // What is passed to getPhone() wins over both, and its error names neither.
    const passed = await caught(client({ phoneNumber: '+15550000004' }).sms.getPhone('+19998887777'));
    expect(passed.message).toContain('The phone number or id "+19998887777" is not on this QuickInbox account.');
    expect(passed.message).not.toContain('(from ');
  });

  test('a number listed twice (an old released row and the active one) is picked by its active row', async ({ client, mock }) => {
    const old = mock.addNumber('+15550000001', 'released');
    const active = mock.addNumber('+15550000001', 'active');
    const phone = await client().sms.getPhone('+1 555 000 0001');
    expect(phone.id).toBe(active.id);
    expect((await client({ phoneNumber: '+15550000001' }).sms.getPhone()).id).toBe(active.id);
    // The old id, from before the number was released and claimed again, is still that number.
    expect((await client().sms.getPhone(old.id)).id).toBe(active.id);
    process.env.QUICKINBOX_PHONE_NUMBER = String(old.id);
    expect((await client().sms.getPhone()).id).toBe(active.id);
  });

  test('an id of a released number that nobody claimed again says it is released, with the id and where it came from', async ({ client, mock }) => {
    mock.addNumber('+15550000017');
    const old = mock.addNumber('+15550000018', 'released');
    process.env.QUICKINBOX_PHONE_NUMBER = String(old.id);
    const error = await caught(client().sms.getPhone());
    expect(error.code).toBe('NO_PHONE_NUMBER');
    expect(error.message).toContain(
      `The phone number +15550000018 (id ${old.id}, from QUICKINBOX_PHONE_NUMBER) is released, so it can't receive text messages. ` +
        'Check QUICKINBOX_PHONE_NUMBER, or unset it to use your oldest active number.',
    );
    const byNumber = await caught(client().sms.getPhone('+1 555 000 0018'));
    expect(byNumber.message).toContain("The phone number +15550000018 is released, so it can't receive text messages. See ");
  });

  test('an SMS since you give leaves out a message from the second before it, which the query still asks for: an older code is not returned for a resend', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000002');
    const phone = await client().sms.getPhone();
    // QuickInbox's clock is known closely, and `since` is well into a second: the query asks from
    // the second before it, and the old code came in that second.
    await narrowClock(() => phone.getMessages());
    await atMsIntoServerSecond(mock, 400);
    const since = Date.now();
    const second = Math.floor(since / 1000) - 1;
    mock.sendSms(number.id, 'Acme', 'Your code is 111111', 0, second);
    mock.sendSms(number.id, 'Acme', 'Your code is 222222', 300);
    expect(await phone.waitForCode({ since })).toBe('222222');
    expect((await phone.getMessages({ since })).map((m) => m.body)).toEqual(['Your code is 222222']);
    expect(mock.requests.filter((r) => r.path.endsWith('/messages')).at(-1)?.query.since).toBe(String(second));
  });

  test('a text timeout gives the date of a text from another day, and no start time for a since at or before 1970', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000020');
    const phone = await client().sms.getPhone();
    const now = new Date();
    const noonDaysAgo = (days: number): number => Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - days, 12);
    // Noon (UTC) three days ago, far from a change of date.
    const old = noonDaysAgo(3) / 1000;
    mock.sendSms(number.id, 'Friend', 'No code here', 0, old);
    const day = new Date(old * 1000).toISOString().slice(0, 10);
    const fromStart = await caught(phone.waitForCode({ since: 0, timeout: 600 }));
    expect(fromStart.code).toBe('TIMEOUT');
    expect(fromStart.message).toContain('1 message arrived on this number, but none fit:');
    expect(fromStart.message).toMatch(new RegExp(`\\n  - ${day} (12:00:00|11:59:59) UTC from Friend: "No code here": no one-time code found in it`));
    expect(fromStart.message).not.toContain('since');
    // A since on another day is dated, so the text reads as after it.
    const earlier = await caught(phone.waitForSms({ since: noonDaysAgo(4), body: 'nope', timeout: 600 }));
    const sinceDay = new Date(noonDaysAgo(4)).toISOString().slice(0, 10);
    expect(earlier.message).toMatch(new RegExp(`\\n1 message arrived since ${sinceDay} (11:59:5\\d|12:00:0\\d) UTC, but none fit:\\n  - ${day} (12:00:00|11:59:59) UTC from Friend`));
    // A time of today's has no date.
    mock.sendSms(number.id, 'Friend', 'Still no code');
    const today = await caught(phone.waitForSms({ body: 'nope', timeout: 600 }));
    expect(today.message).toMatch(/arrived since \d\d:\d\d:\d\d UTC, when this phone was set up for the test, but none fit:\n  - \d\d:\d\d:\d\d UTC from Friend: "Still no code"/);
  });

  test("a released number can't be picked", async ({ client, mock }) => {
    mock.addNumber('+15550000005', 'released');
    const error = await caught(client().sms.getPhone('+15550000005'));
    expect(error.code).toBe('NO_PHONE_NUMBER');
    expect(error.message).toContain('is released');
  });

  test('no phone number: a clear message about plans', async ({ client }) => {
    const error = await caught(client().sms.getPhone());
    expect(error.code).toBe('NO_PHONE_NUMBER');
    expect(error.message).toContain('https://quickinbox.net/business-sms');
  });

  test('a namespace key gets a hint about team-wide keys', async ({ client, mock }) => {
    mock.namespaceKey = true;
    const error = await caught(client().sms.getPhone());
    expect(error.code).toBe('FORBIDDEN');
    expect(error.message).toContain('team-wide API key made in a team you own');
  });

  test('waitForSms with filters, waitForLink, and includeSeen', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000006');
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'AcmeBank', 'Your code is 123456');
    mock.sendSms(number.id, 'ShopCo', 'Confirm your number: https://shop.example/verify?c=abc123', 300);
    expect(await phone.waitForLink()).toBe('https://shop.example/verify?c=abc123');
    const bank = await phone.waitForSms({ from: 'acmebank' });
    expect(bank.body).toBe('Your code is 123456');
    expect(bank.code).toBe('123456');
    expect(bank.to).toBe('+15550000006');
    expect(Math.abs(bank.receivedAt.getTime() - Date.now())).toBeLessThan(10_000);
    const shop = await phone.waitForSms({ from: 'ShopCo', includeSeen: true });
    expect(shop.body).toContain('shop.example');
    // sms.link is findLink() with no options, as for an email.
    expect(shop.link).toBe('https://shop.example/verify?c=abc123');
    expect(bank.link).toBeNull();
    // Without options, a message's only link that isn't a footer or social link is given; of two such links, neither.
    mock.sendSms(number.id, 'ShopCo', 'Your order shipped: https://shop.example/o/12 Questions? https://shop.example/help');
    expect((await phone.waitForSms({ body: 'order shipped' })).link).toBe('https://shop.example/o/12');
    mock.sendSms(number.id, 'ShopCo', 'Track https://shop.example/o/12 or https://carrier.example/t/9');
    expect((await phone.waitForSms({ body: 'Track' })).link).toBeNull();
    // A right-to-left text puts a direction mark after the link: it is not part of it.
    mock.sendSms(number.id, 'ShopCo', 'لتأكيد رقمك افتح https://shop.example/verify?c=rtl42\u200f. شكرا');
    expect(await phone.waitForLink()).toBe('https://shop.example/verify?c=rtl42');
  });

  test('two SMS waits at the same time never return the same message', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000007');
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'App', 'Code 111111');
    mock.sendSms(number.id, 'App', 'Code 222222', 600);
    const codes = await Promise.all([phone.waitForCode(), phone.waitForCode()]);
    expect(codes.sort()).toEqual(['111111', '222222']);
  });

  test('an SMS timeout explains what arrived', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000008');
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'Friend', 'Hello there, no code here');
    const error = await caught(phone.waitForCode({ timeout: 2500 }));
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toContain('No text message with a one-time code arrived at +15550000008');
    expect(error.message).toContain('"Hello there, no code here": no one-time code found in it');
    expect(error.message).not.toContain('texts over its limits');
    expect(error.details?.numberId).toBe(number.id);
  });

  test('an SMS timeout lists the newest texts that arrived, and the ones already there, and says how many more there were', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000013');
    // Already on the number in the second the phone is set up: in the wait's window, but skipped.
    for (let i = 0; i < 5; i++) mock.sendSms(number.id, 'Friend', `Before ${i}`);
    const phone = await client().sms.getPhone();
    for (let i = 0; i < 14; i++) mock.sendSms(number.id, 'Friend', `After ${i}`);
    const error = await caught(phone.waitForCode({ timeout: 800 }));
    expect(error.code).toBe('TIMEOUT');
    const lines = error.message.split('\n');
    // The newest ones, oldest of them first, and then how many older ones were left out.
    const listed = (word: string) => lines.flatMap((line) => line.match(new RegExp(`"(${word} \\d+)"`))?.[1] ?? []);
    expect(listed('After')).toEqual(Array.from({ length: 10 }, (_, i) => `After ${i + 4}`));
    expect(listed('Before')).toEqual(['Before 2', 'Before 3', 'Before 4']);
    expect(lines[lines.findIndex((line) => line.includes('"After 13"')) + 1]).toBe('  (and 4 older ones)');
    expect(lines[lines.findIndex((line) => line.includes('"Before 4"')) + 1]).toBe('  (and 2 older ones)');
    expect(error.details?.received).toHaveLength(14);
  });

  test('an SMS timeout with nothing at all points at the sender limits, with no numbers', async ({ client, mock }) => {
    mock.addNumber('+15550000010');
    const phone = await client().sms.getPhone();
    const error = await caught(phone.waitForSms({ timeout: 800 }));
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toContain("texts over its limits are not kept, so they won't arrive later");
    expect(error.message).toContain('trust a new sender on the SMS page');
    expect(error.message).toContain('ask support@quickinbox.net if you need more texts an hour from one sender');
    expect(error.message).toContain("Or the account's texts for the month may be used up");
    const tips = error.message.split('\n').filter((line) => /texts over its limits|texts for the month/.test(line));
    expect(tips).toHaveLength(2);
    for (const line of tips) expect(line).not.toMatch(/\d/);
  });

  test("an SMS timeout after the first code was returned still points at the sender limits and the month's texts", async ({ client, mock }) => {
    const number = mock.addNumber('+15550000012');
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'Acme', 'Your code is 482913');
    expect(await phone.waitForCode()).toBe('482913');
    // The resend was not kept.
    const error = await caught(phone.waitForCode({ timeout: 800 }));
    expect(error.message).toContain('"Your code is 482913": an earlier wait already returned it');
    expect(error.message).toContain("texts over its limits are not kept, so they won't arrive later");
    expect(error.message).toContain("Or the account's texts for the month may be used up");
  });

  test('a number with as many messages as QuickInbox lists says older ones may not show, with no number', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000011');
    const phone = await client().sms.getPhone();
    for (let i = 0; i < LISTED_MESSAGES; i++) mock.sendSms(number.id, 'Friend', 'Hello there, no code here');
    const error = await caught(phone.waitForCode({ timeout: 800 }));
    expect(error.code).toBe('TIMEOUT');
    const note = error.message.split('\n').filter((line) => line.includes('lists only the newest messages'));
    expect(note).toEqual(['QuickInbox lists only the newest messages of a number, so an older one may not show here.']);
  });

  test('null options are the same as none, and options of the wrong kind fail with INVALID_ARGUMENT', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000011');
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'App', 'Your code is 482913. Open https://app.example/m/1');
    const sms = await phone.waitForSms(null as never);
    expect(sms.findCode(null as never)).toBe('482913');
    expect(sms.getCode(null as never)).toBe('482913');
    expect(sms.findLink(null as never)).toBe('https://app.example/m/1');
    expect(sms.getLink(null as never)).toBe('https://app.example/m/1');
    expect(await phone.getMessages(null as never)).toHaveLength(1);
    const before = mock.requests.length;
    const refused = async (call: Promise<unknown> | (() => unknown), text: string | RegExp): Promise<void> => {
      const error = await caught(call);
      expect(error.code).toBe('INVALID_ARGUMENT');
      if (typeof text === 'string') expect(error.message).toBe(text);
      else expect(error.message).toMatch(text);
    };
    await refused(phone.waitForSms('App' as never), 'waitForSms() takes its options as an object, such as { timeout: 30_000 }, got a string.');
    await refused(phone.waitForCode({ alphanumeric: 1 as never }), '"alphanumeric" must be true or false, got number 1.');
    await refused(phone.waitForCode({ length: { max: 2 } }), /without "min" a code has at least 4/);
    await refused(phone.waitForLink({ host: '' }), /^"host" must be a host name/);
    await refused(phone.waitForLink(7 as never), /^waitForLink\(\) takes its options as an object/);
    await refused(phone.getMessages(5 as never), /^getMessages\(\) takes its options as an object/);
    await refused(phone.getMessages({ signal: 5 as never }), /^"signal" must be an AbortSignal/);
    await refused(phone.deleteMessage(sms.id, 'now' as never), 'deleteMessage() takes its options as an object, such as { signal }, got a string.');
    await refused(() => sms.findCode(6 as never), 'findCode() takes its options as an object, such as { length: 6 }, got number 6.');
    await refused(() => sms.getLink('x' as never), "getLink() takes its options as an object, such as { host: 'app.example' }, got a string.");
    await refused(phone.waitForSms({ includeSeen: 'yes' as never }), '"includeSeen" must be true or false, got "yes".');
    await refused(phone.waitForLink({ includeSeen: 0 as never }), '"includeSeen" must be true or false, got number 0.');
    await refused(phone.getMessages(new Date() as never), 'getMessages() takes its options as an object, such as { since: Date.now() - 60_000 }, got a Date. To give a time, pass it as { since: date }.');
    await refused(phone.deleteMessage(new Date() as never), 'A text message id is a number such as sms.id, got a Date.');
    expect(mock.requests.length).toBe(before);
    // What a wait says about a message it skipped: null options are the same as none here too.
    expect(sms.codeMissReason(null as never)).toBe(sms.codeMissReason());
    expect(sms.linkMissReason(null as never)).toBe(sms.linkMissReason());
    expect(await phone.deleteMessage(sms.id, null as never)).toBe(true);
  });

  test('a text wait that found no link says how to pick one, and when no link is on the { host } passed', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000015');
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'App', 'News: https://news.example/today and https://shop.example/sale');
    const plain = await caught(phone.waitForLink({ timeout: 700 }));
    // The first line, which a report shows, says what was not found: a text with links did come.
    expect(plain.message.split('\n')[0]).toMatch(/^No text message with a verification or sign-in link arrived at \+15550000015 within /);
    expect(plain.message).toContain('…": no verification or sign-in link in it: it has 2 other links; pass { match } or { host } to pick one');
    const host = await caught(phone.waitForLink({ host: 'app.example', timeout: 700, includeSeen: true }));
    expect(host.message.split('\n')[0]).toMatch(/^No text message with a matching link arrived at \+15550000015 within /);
    expect(host.message).toContain(': no matching link in it: it has no link on app.example (2 others)');
    const match = await caught(phone.waitForLink({ match: /reset/, timeout: 700, includeSeen: true }));
    expect(match.message.split('\n')[0]).toMatch(/^No text message with a matching link arrived at \+15550000015 within /);
    expect(match.message).toContain(': no matching link in it: it has 2 other links');
    expect(match.message).not.toContain('pass { match }');
    // Only a footer link on the host: { host } alone never picks it, and the wait says so.
    mock.sendSms(number.id, 'App', 'Terms: https://app.acme.example/terms/accept?id=9');
    const footer = await caught(phone.waitForLink({ host: 'app.acme.example', timeout: 700, includeSeen: true }));
    expect(footer.message).toContain(
      ': no matching link in it: its link on app.acme.example looks like a footer link (unsubscribe, help, terms and such), ' +
        'which { host } alone never picks: pass { match } to pick one',
    );
    expect(await phone.waitForLink({ host: 'app.acme.example', match: 'terms', timeout: 700, includeSeen: true })).toBe('https://app.acme.example/terms/accept?id=9');
  });

  test('a link written without http(s):// next to an http(s) link: { match } and { host } pick it, and the errors say so', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000019');
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'Acme', 'Acme: verify your number at bit.ly/3xYz9Q (help: https://acme.example/help)');
    const sms = await phone.waitForSms();
    // It isn't among the links: in a text that has an http(s) link, only { match } or { host } takes it.
    expect(sms.links).toEqual(['https://acme.example/help']);
    expect(sms.findLink()).toBeNull();
    expect(sms.findLink({ host: 'bit.ly' })).toBe('https://bit.ly/3xYz9Q');
    expect(sms.findLink({ match: '3xYz9Q' })).toBe('https://bit.ly/3xYz9Q');
    expect(sms.getLink({ match: /bit\.ly\// })).toBe('https://bit.ly/3xYz9Q');
    expect(await phone.waitForLink({ host: 'bit.ly', timeout: 700, includeSeen: true })).toBe('https://bit.ly/3xYz9Q');
    // An http(s) link that fits comes first.
    expect(sms.findLink({ match: 'acme' })).toBe('https://acme.example/help');
    const note = 'also has a link written without http(s):// (bit.ly/3xYz9Q), which counts only for { match } or { host } in a message with http(s) links';
    expect((await caught(() => sms.getLink())).message).toBe(
      'No link found in the text message from Acme: "Acme: verify your number at bit.ly/3xYz9Q (help: https://acme.example/help)". ' +
        `Its links: https://acme.example/help. It ${note}. Pass { match } or { host } to pick one.`,
    );
    expect((await caught(() => sms.getLink({ match: 'reset' }))).message).toContain(`It ${note}. None of them fits the { match } you passed.`);
    expect(sms.linkMissReason()).toBe(`no verification or sign-in link in it: it has 1 other link; pass { match } or { host } to pick one; it ${note}`);
    expect(sms.linkMissReason({ host: 'app.example' })).toBe(`no matching link in it: it has no link on app.example (1 other); it ${note}`);
    const waited = await caught(phone.waitForLink({ timeout: 700, includeSeen: true }));
    expect(waited.code).toBe('TIMEOUT');
    expect(waited.message).toContain(`; pass { match } or { host } to pick one; it ${note}`);

    // Never a piece of an http(s) link, and nothing said when there is no other link.
    mock.sendSms(number.id, 'Acme', 'Sale: https://acme.app/m/Zx81kq and https://www.acme.app/deals/x, more at https://shop.example/p/1');
    const plain = await phone.waitForSms();
    expect(plain.findLink({ host: 'acme.app', match: 'nothing' })).toBeNull();
    expect(plain.findLink({ match: 'www.acme.app/deals' })).toBe('https://www.acme.app/deals/x');
    expect((await caught(() => plain.getLink())).message).not.toContain('written without http');
    expect(plain.linkMissReason()).not.toContain('written without http');
    // Nor one inside an http(s) link, as a redirect's query may carry one.
    mock.sendSms(number.id, 'Acme', 'Confirm: https://acme.example/r?next=acme.app/m/Zx81kq');
    const carried = await phone.waitForSms();
    expect(carried.links).toEqual(['https://acme.example/r?next=acme.app/m/Zx81kq']);
    expect(carried.findLink({ host: 'acme.app' })).toBeNull();
    // Two of them, and more than five.
    mock.sendSms(number.id, 'Acme', 'Open dub.sh/x7Kp2Q or bit.ly/3xYz9Q (help: https://acme.example/help)');
    const two = await phone.waitForSms();
    expect(two.findLink({ match: 'sh/' })).toBe('https://dub.sh/x7Kp2Q');
    expect(two.linkMissReason({ match: 'nothing' })).toBe(
      'no matching link in it: it has 1 other link; it also has links written without http(s):// (dub.sh/x7Kp2Q, bit.ly/3xYz9Q), ' +
        'which count only for { match } or { host } in a message with http(s) links',
    );
    mock.sendSms(number.id, 'Acme', 'a.io/1x b.io/2x c.io/3x d.io/4x e.io/5x f.io/6x https://acme.example/help');
    expect((await phone.waitForSms()).linkMissReason()).toContain('(a.io/1x, b.io/2x, c.io/3x, d.io/4x, e.io/5x, ...)');
  });

  test('a text getCode with options says no code fits what was passed', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000016');
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'App', 'Your code is 48.');
    const sms = await phone.waitForSms();
    expect((await caught(() => sms.getCode())).message).toBe(
      'No one-time code found in the text message from App: "Your code is 48.". If the code has letters, pass { alphanumeric: true }; ' +
        'for a code of another length pass { length: 6 }; for an unusual format pass { pattern: /code (\\w+)/ }.',
    );
    expect((await caught(() => sms.getCode({ length: 6 }))).message).toBe(
      'No one-time code found in the text message from App: "Your code is 48.". No code fits what was passed (exactly 6 characters). ' +
        'If the code has letters, pass { alphanumeric: true }; for an unusual format pass { pattern: /code (\\w+)/ }.',
    );
  });

  test("a text code wait's miss line keeps its tip for { alphanumeric: false }, the default, and not for a special request", async ({ client, mock }) => {
    const number = mock.addNumber('+15550000019');
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'App', 'Your code is AB12CD');
    const tip = 'no one-time code found in it (for codes with letters pass { alphanumeric: true }, for another length { length }, or give a { pattern })';
    for (const options of [{}, { alphanumeric: false }]) {
      const error = await caught(phone.waitForCode({ ...options, timeout: 700 }));
      expect(error.message).toContain(`"Your code is AB12CD": ${tip}`);
    }
    for (const options of [{ length: 8 }, { alphanumeric: true, length: 8 }]) {
      const error = await caught(phone.waitForCode({ ...options, timeout: 700 }));
      expect(error.message).toContain('"Your code is AB12CD": no one-time code of the kind asked for in it');
      expect(error.message).not.toContain('for codes with letters pass');
    }
  });

  test("getLink says when what was passed fits none of the message's links, and otherwise how to pick one", async ({ client, mock }) => {
    const number = mock.addNumber('+15550000013');
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'App', 'News: https://news.example/today and https://shop.example/sale');
    const sms = await phone.waitForSms();
    const from = 'No matching link found in the text message from App: "News: https://news.example/today and https://shop.example/sale". ';
    const links = 'Its links: https://news.example/today, https://shop.example/sale. ';
    expect((await caught(() => sms.getLink())).message).toBe(
      'No link found in the text message from App: "News: https://news.example/today and https://shop.example/sale". ' + links + 'Pass { match } or { host } to pick one.',
    );
    expect((await caught(() => sms.getLink({ match: /reset/ }))).message).toBe(from + links + 'None of them fits the { match } you passed.');
    expect((await caught(() => sms.getLink({ host: 'other.example' }))).message).toBe(from + links + 'None of them fits the { host } you passed.');
    expect((await caught(() => sms.getLink({ match: 'sale', host: 'news.example' }))).message).toBe(from + links + 'None of them fits the { match } and { host } you passed.');
    expect(sms.getLink({ host: 'shop.example' })).toBe('https://shop.example/sale');
    mock.sendSms(number.id, 'App', `Links: ${Array.from({ length: 7 }, (_, i) => `https://s.example/${i + 1}`).join(' ')}`);
    const many = await phone.waitForSms();
    expect((await caught(() => many.getLink())).message).toContain(
      'Its links: https://s.example/1, https://s.example/2, https://s.example/3, https://s.example/4, https://s.example/5, .... Pass { match } or { host } to pick one.',
    );
    // Links on the host, all of them footer links: { host } alone picks none, and says why.
    mock.sendSms(number.id, 'App', 'Terms: https://app.acme.example/terms/accept?id=9');
    const terms = await phone.waitForSms();
    const footer = 'looks like a footer link (unsubscribe, help, terms and such), which { host } alone never picks: pass { match } to pick one';
    expect((await caught(() => terms.getLink({ host: 'app.acme.example' }))).message).toBe(
      'No matching link found in the text message from App: "Terms: https://app.acme.example/terms/accept?id=9". ' +
        `Its links: https://app.acme.example/terms/accept?id=9. Its link on app.acme.example ${footer}.`,
    );
    expect(terms.linkMissReason({ host: 'app.acme.example' })).toBe(`no matching link in it: its link on app.acme.example ${footer}`);
    expect(terms.findLink({ host: 'app.acme.example' })).toBeNull();
    expect(terms.getLink({ host: 'app.acme.example', match: 'terms' })).toBe('https://app.acme.example/terms/accept?id=9');
    mock.sendSms(number.id, 'App', 'Help: https://app.acme.example/help and https://app.acme.example/terms');
    const two = await phone.waitForSms();
    expect(two.linkMissReason({ host: 'app.acme.example' })).toBe(
      'no matching link in it: its 2 links on app.acme.example look like footer links (unsubscribe, help, terms and such), which { host } alone never picks: pass { match } to pick one',
    );
  });

  test('getPhone takes a number or an id, refuses anything else before asking QuickInbox, and null or a blank one is the same as none', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000012');
    const qi = client();
    const [info] = await qi.sms.listNumbers();
    const before = mock.requests.length;
    const refused = async (value: unknown, kind: string, hint = ''): Promise<void> => {
      const error = await caught(qi.sms.getPhone(value as never));
      expect(error.code).toBe('INVALID_ARGUMENT');
      expect(error.message).toBe(`getPhone() takes a phone number such as "+15551234567" or its id, got ${kind}.${hint}`);
    };
    await refused(info, 'an object', " Pass info.number or info.id, not the number's info itself.");
    await refused({}, 'an object');
    await refused([number.id], 'an array');
    await refused(-1, 'number -1');
    await refused(1.5, 'number 1.5');
    await refused(Number.NaN, 'number NaN');
    await refused(true, 'boolean true');
    expect(mock.requests.length).toBe(before);
    expect((await qi.sms.getPhone(null)).number).toBe('+15550000012');
    expect((await qi.sms.getPhone('  ')).number).toBe('+15550000012');
    expect((await qi.sms.getPhone(number.id)).number).toBe('+15550000012');
    expect((await qi.sms.getPhone(info!.number)).id).toBe(number.id);
  });

  test('deleteMessage deletes, says false when it was already gone, and refuses a bad id', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000009');
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'App', 'Code 333444');
    const sms = await phone.waitForSms();
    expect(await phone.deleteMessage(sms.id)).toBe(true);
    expect(await phone.deleteMessage(sms.id)).toBe(false);
    expect((await caught(phone.deleteMessage('abc'))).code).toBe('INVALID_ARGUMENT');
    expect((await caught(phone.deleteMessage(sms as never))).message).toContain('Pass sms.id, not the message itself.');
    // A message that arrives after a delete gets a new id, so it is never taken for the deleted one.
    mock.sendSms(number.id, 'App', 'Code 555666', 200);
    expect(await phone.waitForCode()).toBe('555666');
    mock.numbers = [];
    const gone = await caught(phone.deleteMessage(sms.id));
    expect(gone.code).toBe('NOT_FOUND');
    expect(gone.message).toContain('Number not found on this account.');
  });

  test("SMS waits use QuickInbox's clock when QuickInbox is behind", async ({ client, mock }) => {
    mock.clockOffsetMs = -10 * 60_000;
    const number = mock.addNumber('+15550000010');
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'App', 'Code 777888', 300);
    const sms = await phone.waitForSms();
    expect(sms.body).toBe('Code 777888');
    expect(Math.abs(sms.receivedAt.getTime() - Date.now())).toBeLessThan(5_000);
  });

  test('an SMS since you give is on your clock, even when QuickInbox is behind', async ({ client, mock }) => {
    mock.clockOffsetMs = -10 * 60_000;
    const number = mock.addNumber('+15550000013');
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'App', 'Two minutes ago: your code is 121212', 0, mock.nowSeconds() - 120);
    mock.sendSms(number.id, 'App', 'Just now: your code is 343434', 300);
    expect(await phone.waitForCode({ since: Date.now() - 60_000 })).toBe('343434');
    expect(await phone.waitForCode({ since: Date.now() - 180_000 })).toBe('121212');
  });
});

test.describe("text message waits near the test's own timeout", () => {
  test('a wait with almost none of the test left fails at once, blaming the time, not QuickInbox', async ({ mock }) => {
    mock.addNumber('+15550000031');
    let left = 60_000;
    const phone = await withTestTime(mock, () => left).sms.getPhone();
    left = 250;
    const started = performance.now();
    const error = await caught(phone.waitForSms());
    expect(performance.now() - started).toBeLessThan(100);
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toBe(
      'Could not wait for the text message on +15550000031: the test itself had only 250 ms left, too little to check at all. ' +
        'Give the test more time with test.setTimeout(120_000) or test.slow().',
    );
    expect(error.details).toEqual({ number: '+15550000031', timeoutMs: 50, requestedTimeoutMs: 5000, cappedByTestTimeout: true });
    left = 400;
    const short = await caught(phone.waitForCode());
    expect(short.message).not.toContain('too little to check at all');
    // When the test's own timeout is known, the tip asks for more than it.
    left = 60_000;
    const known = await withTestTime(mock, () => left, 90_000).sms.getPhone();
    left = 250;
    expect((await caught(known.waitForSms())).message).toContain(
      "Give the test more time with test.setTimeout(180_000) or test.slow() (the test's timeout is 90 s now).",
    );
  });

  test("when the test's own timeout cut a text wait, no tip says to wait longer with { timeout }", async ({ mock }) => {
    const number = mock.addNumber('+15550000014');
    const phone = await withTestTime(mock, () => 1500).sms.getPhone();
    const error = await caught(phone.waitForSms());
    expect(error.code).toBe('TIMEOUT');
    expect(error.details?.cappedByTestTimeout).toBe(true);
    expect(error.message).not.toContain('{ timeout: 120_000 }');
    expect(error.message).toContain('Give the test more time with test.setTimeout(120_000) or test.slow().');
    const known = await withTestTime(mock, () => 1500, 120_000).sms.getPhone();
    expect((await caught(known.waitForSms())).message).toContain(
      "Give the test more time with test.setTimeout(240_000) or test.slow() (the test's timeout is 2 min now).",
    );
    for (let i = 0; i < 40; i++) mock.planned.push({ status: 200, path: `/api/business/sms/numbers/${number.id}/messages`, delayMs: 3000, body: { messages: [] } });
    const none = await caught(phone.waitForSms());
    expect(none.message).toContain('so it is not known whether');
    expect(none.message).toContain('  - Try again shortly.');
    expect(none.message).not.toContain('{ timeout: 120_000 }');
  });

  test('the tip to wait longer for a text names a longer timeout than the wait had', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000042');
    const phone = await client().sms.getPhone();
    // Three minutes go by during the first check, so this machine needn't wait them out.
    const realNow = performance.now.bind(performance);
    let jumped = 0;
    performance.now = () => realNow() + jumped;
    mock.onRequest = (request: LoggedRequest) => {
      if (request.path === `/api/business/sms/numbers/${number.id}/messages`) jumped = 180_000;
    };
    try {
      const error = await caught(phone.waitForSms({ timeout: 180_000 }));
      expect(error.code).toBe('TIMEOUT');
      expect(error.message).toContain('  - Text messages can take a minute: wait longer with { timeout: 360_000 }.');
      expect(error.message).not.toContain('120_000');
    } finally {
      performance.now = realNow;
      mock.onRequest = undefined;
    }
  });

  test("a text wait's times in its details are whole milliseconds", async ({ mock }) => {
    mock.addNumber('+15550000032');
    let left = 60_000;
    const phone = await withTestTime(mock, () => left).sms.getPhone();
    left = 1100.37;
    const error = (await caught(phone.waitForSms({ timeout: 10_000 }))) as QuickInboxError;
    expect(error.code).toBe('TIMEOUT');
    const details = error.details as { timeoutMs: number; slowestAnswerMs?: number };
    expect(details.timeoutMs).toBe(900);
    expect(details.slowestAnswerMs).toBeGreaterThan(0);
    expect(Number.isInteger(details.slowestAnswerMs)).toBe(true);
  });

  test('never lists a text as arriving before the time it says the phone was set up', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000033');
    // A moment after a second begins, a text of that second can read as the second before.
    await new Promise((resolve) => setTimeout(resolve, (1100 - (Date.now() % 1000)) % 1000));
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'AcmeApp', 'Welcome to Acme');
    const error = await caught(phone.waitForSms({ body: 'nope', timeout: 300 }));
    const since = /arrived since (\d\d:\d\d:\d\d) UTC, when this phone was set up for the test, but none fit/.exec(error.message)?.[1];
    const arrived = /\n {2}- (\d\d:\d\d:\d\d) UTC from AcmeApp/.exec(error.message)?.[1];
    expect(since, error.message).toBeDefined();
    expect(arrived, error.message).toBeDefined();
    expect(arrived! >= since!, error.message).toBe(true);
  });
});

test.describe("text messages across steps of this machine's clock", () => {
  const realNow = Date.now;
  /** From now on, this machine's clock is `stepMs` off the real time; QuickInbox's is not. */
  const stepClock = (mock: { clockOffsetMs: number }, stepMs: number): void => {
    Date.now = () => realNow.call(Date) + stepMs;
    mock.clockOffsetMs = -stepMs;
  };
  test.afterEach(() => {
    Date.now = realNow;
  });

  test('a step back during a wait with since does not drop the text', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000021');
    const phone = await client().sms.getPhone();
    const since = Date.now();
    const step = setTimeout(() => stepClock(mock, -60_000), 300);
    try {
      mock.sendSms(number.id, 'AcmeApp', 'Your code is 482913', 1000);
      expect(await phone.waitForCode({ since, timeout: 5000 })).toBe('482913');
    } finally {
      clearTimeout(step);
    }
  });

  test("since: a text's receivedAt still works after the clock stepped", async ({ client, mock }) => {
    const number = mock.addNumber('+15550000022');
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'AcmeApp', 'Your code is 111111');
    const first = await phone.waitForSms();
    await new Promise((resolve) => setTimeout(resolve, 1100));
    stepClock(mock, -60_000);
    mock.sendSms(number.id, 'AcmeApp', 'Your code is 222222', 1000);
    expect(await phone.waitForCode({ since: first.receivedAt, timeout: 5000 })).toBe('222222');
  });

  test('a step forward before getMessages with since, with no QuickInbox answer since, still finds the text', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000024');
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'AcmeApp', 'Just now');
    stepClock(mock, 60_000);
    expect((await phone.getMessages({ since: Date.now() - 30_000 })).map((m) => m.body)).toEqual(['Just now']);
  });

  test('a text wait with no check finished names a longer timeout than it had', async ({ client, mock }) => {
    mock.addNumber('+15550000043');
    const phone = await client().sms.getPhone();
    // A step makes the wait read QuickInbox's clock again first; the time runs out while it does.
    stepClock(mock, 60_000);
    const realNow = performance.now.bind(performance);
    let jumped = 0;
    performance.now = () => realNow() + jumped;
    mock.onRequest = (request: LoggedRequest) => {
      if (request.path === '/api/business/namespaces') jumped = 200_000;
    };
    try {
      const error = await caught(phone.waitForSms({ since: Date.now(), timeout: 70_000 }));
      expect(error.code).toBe('TIMEOUT');
      expect(error.message).toContain('No check of +15550000043 finished within');
      expect(error.message).toContain('  - Wait longer with { timeout: 140_000 }, and try again shortly.');
    } finally {
      performance.now = realNow;
      mock.onRequest = undefined;
    }
  });

  test('a step forward before a wait with since, with no QuickInbox answer since, does not put since in the future', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000023');
    const phone = await client().sms.getPhone();
    stepClock(mock, 60_000);
    const since = Date.now();
    mock.sendSms(number.id, 'AcmeApp', 'Your code is 482913', 800);
    expect(await phone.waitForCode({ since, timeout: 5000 })).toBe('482913');
  });

  test("a since taken before this machine's clock stepped back counts from the call's start, so later texts still count", async ({ client, mock }) => {
    const number = mock.addNumber('+15550000025');
    const phone = await client().sms.getPhone();
    const since = Date.now();
    stepClock(mock, -60_000);
    mock.sendSms(number.id, 'AcmeApp', 'Your code is 482913', 1000);
    expect(await phone.waitForCode({ since, timeout: 5000 })).toBe('482913');
  });

  test("a wait whose reading of QuickInbox's clock fails reads it again at its next check, and finds the text", async ({ client, mock }) => {
    const number = mock.addNumber('+15550000026');
    const phone = await client().sms.getPhone();
    stepClock(mock, 60_000);
    const since = Date.now();
    for (let i = 0; i < 3; i++) mock.planned.push({ status: 0, drop: true, path: '/api/business/namespaces' });
    mock.sendSms(number.id, 'AcmeApp', 'Your code is 482913', 2500);
    expect(await phone.waitForCode({ since, timeout: 9000 })).toBe('482913');
    expect(mock.planned).toHaveLength(0);
  });

  test("a wait with since sees a text that came right after since, also when reading QuickInbox's clock again was slow", async ({ client, mock }) => {
    const number = mock.addNumber('+15550000029');
    let slow = false;
    const slowed = (async (input: string | URL | Request, init?: RequestInit) => {
      if (slow && String(input).includes('/api/business/namespaces')) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 4000);
          init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal?.reason); }, { once: true });
        });
      }
      return fetch(input, init);
    }) as typeof fetch;
    const phone = await client({ fetch: slowed }).sms.getPhone();
    stepClock(mock, 60_000);
    slow = true;
    // Early in a QuickInbox second: the text comes in that same second, half a second after since.
    await new Promise((resolve) => setTimeout(resolve, (1100 - (mock.now() % 1000)) % 1000));
    const since = Date.now();
    mock.sendSms(number.id, 'AcmeApp', 'Your code is 482913', 500);
    expect(await phone.waitForCode({ since, timeout: 9000 })).toBe('482913');
  });

  test("when QuickInbox's clock can't be read again after a step, getMessages with since fails instead of leaving texts out", async ({ client, mock }) => {
    const number = mock.addNumber('+15550000027');
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'AcmeApp', 'Just now');
    stepClock(mock, 60_000);
    for (let i = 0; i < 3; i++) mock.planned.push({ status: 0, drop: true, path: '/api/business/namespaces' });
    expect((await caught(phone.getMessages({ since: Date.now() - 30_000 }))).code).toBe('NETWORK_ERROR');
    expect((await phone.getMessages({ since: Date.now() - 30_000 })).map((m) => m.body)).toEqual(['Just now']);
  });

  test('a text wait with a since before 1970, even one too early for a Date, reads from the start and ends with TIMEOUT', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000020');
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'Friend', 'No code here');
    for (const since of [-Number.MAX_VALUE, Number.MIN_SAFE_INTEGER, new Date(-8.64e15), -5]) {
      const error = await caught(phone.waitForCode({ since, timeout: 600 }));
      expect(error.code).toBe('TIMEOUT');
      expect(error.message).toContain('"No code here": no one-time code found in it');
      expect(error.details?.since).toBe('1970-01-01T00:00:00.000Z');
    }
    expect((await phone.getMessages({ since: -Number.MAX_VALUE })).map((sms) => sms.body)).toEqual(['No code here']);
  });

  test('a since later than the call\'s start counts as its start', async ({ client, mock }) => {
    const number = mock.addNumber('+15550000028');
    const phone = await client().sms.getPhone();
    mock.sendSms(number.id, 'AcmeApp', 'Your code is 482913', 400);
    expect(await phone.waitForCode({ since: Date.now() + 3_600_000, timeout: 4000 })).toBe('482913');
  });
});

test.describe('authenticator codes', () => {
  test('authenticator codes from a secret and from a saved authenticator', async ({ client, mock }) => {
    const qi = client();
    const secret = 'JBSWY3DPEHPK3PXP';
    const fromSecret = await qi.getTotpCode(secret);
    // Always the code of the current period (valid now): the API is never asked to skip ahead.
    expect(mock.requests.at(-1)?.body).toEqual({ secret, minSecondsUntilExpire: 0 });
    expect(fromSecret.code).toBe(totp(secret, mock.now()));
    expect(fromSecret.expiresAt.getTime() - Date.now()).toBeGreaterThanOrEqual(4_000);
    expect((await qi.getTotpCode({ secret: `  ${secret} ` })).code).toBe(totp(secret, mock.now()));

    mock.authenticators.set(7, secret);
    for (const source of [{ id: 7 }, { id: '7' }]) {
      const before = mock.now();
      const { code } = await qi.getTotpCode(source, { minSecondsLeft: 0 });
      expect([totp(secret, before), totp(secret, mock.now())]).toContain(code);
    }
    expect(mock.requests.at(-1)?.path).toBe('/api/business/authenticators/7/otp');

    expect((await caught(qi.getTotpCode(secret, { minSecondsLeft: 30 }))).message).toBe(
      '"minSecondsLeft" must be a whole number from 0 to 29: a secret gives 30-second codes.',
    );
    expect((await caught(qi.getTotpCode({ id: 7 }, { minSecondsLeft: 300 }))).message).toBe(
      '"minSecondsLeft" must be a whole number from 0 to 299, and less than the period of the authenticator\'s codes.',
    );
    expect((await caught(qi.getTotpCode(''))).code).toBe('INVALID_ARGUMENT');
    expect((await caught(qi.getTotpCode({} as never))).code).toBe('INVALID_ARGUMENT');
    expect((await caught(qi.getTotpCode({ id: 'abc' }))).code).toBe('INVALID_ARGUMENT');
    expect((await caught(qi.getTotpCode({ id: 99 }))).code).toBe('NOT_FOUND');
  });

  test('an authenticator code with too little time left waits for the next code', async ({ client, mock }) => {
    const qi = client();
    const secret = 'JBSWY3DPEHPK3PXP';
    // The server's current period ends in 2 seconds.
    mock.clockOffsetMs = (Math.floor(Date.now() / 30_000) + 2) * 30_000 - 2_000 - Date.now();
    const started = Date.now();
    const result = await qi.getTotpCode(secret); // at least 5 seconds left by default
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(1_000);
    expect(waited).toBeLessThan(6_000);
    expect(result.code).toBe(totp(secret, mock.now()));
    expect(result.expiresAt.getTime() - Date.now()).toBeGreaterThan(24_000);
    // minSecondsLeft 0 takes the current code at once.
    mock.clockOffsetMs = (Math.floor(Date.now() / 30_000) + 2) * 30_000 - 2_000 - Date.now();
    const quick = Date.now();
    await qi.getTotpCode(secret, { minSecondsLeft: 0 });
    expect(Date.now() - quick).toBeLessThan(1_000);
  });

  test("a saved authenticator's own period decides how much minSecondsLeft can be: more than 29 with a long one, and a clear error with a short one", async ({ client, mock }) => {
    const qi = client();
    const secret = 'JBSWY3DPEHPK3PXP';
    mock.authenticators.set(8, secret);
    mock.authenticatorPeriods.set(8, 60);
    // 60-second codes, the current one with 50 s left: 40 s is there at once.
    mock.clockOffsetMs = (Math.floor(Date.now() / 60_000) + 2) * 60_000 - 50_000 - Date.now();
    const long = await qi.getTotpCode({ id: 8 }, { minSecondsLeft: 40 });
    expect(long.code).toBe(totp(secret, mock.now(), 60));
    expect(long.expiresAt.getTime() - Date.now()).toBeGreaterThan(40_000);
    // 10-second codes never have 15 s left: after the next one came, that is said, instead of
    // handing out a code with less time than asked. The current one ends in half a second.
    mock.authenticators.set(9, secret);
    mock.authenticatorPeriods.set(9, 10);
    mock.clockOffsetMs = (Math.floor(Date.now() / 10_000) + 2) * 10_000 - 500 - Date.now();
    const started = Date.now();
    const short = await caught(qi.getTotpCode({ id: 9 }, { minSecondsLeft: 15 }));
    expect(Date.now() - started).toBeLessThan(3000);
    expect(short.code).toBe('INVALID_ARGUMENT');
    expect(short.message).toMatch(
      /^Each code of this authenticator lasts 10 s or less, so none has the 15 s asked for with minSecondsLeft \(the new one has about (9(\.\d)?|10) s left\)\. Pass a minSecondsLeft below 10\.$/,
    );
    expect(short.details).toMatchObject({ minSecondsLeft: 15, periodMs: 10_000 });
    // Below the period, the next code is waited for and given, as for 30-second ones.
    mock.clockOffsetMs = (Math.floor(Date.now() / 10_000) + 2) * 10_000 - 500 - Date.now();
    const fits = await qi.getTotpCode({ id: 9 }, { minSecondsLeft: 8 });
    expect(fits.expiresAt.getTime() - Date.now()).toBeGreaterThan(8_000);
  });

  /** A client whose test has `leftMs` left before its own timeout. */
  const inTest = (mock: { url: string }, leftMs: number, testTimeoutMs?: number): QuickInbox => {
    const end = Date.now() + leftMs;
    const runtime: Runtime = { step: (_title, body) => body(), remainingMs: () => end - Date.now(), timeLimit: () => ({ kind: 'test', ms: testTimeoutMs }) };
    return new QuickInbox({ apiKey: TEST_KEY, baseUrl: mock.url, namespace: 'acme7x', pollInterval: 200, timeout: 5000 }, { runtime });
  };
  /** Sets QuickInbox's clock so that its current 30-second period ends `leftMs` from now. */
  const periodEndsIn = (mock: { clockOffsetMs: number }, leftMs: number): void => {
    mock.clockOffsetMs = (Math.floor(Date.now() / 30_000) + 2) * 30_000 - leftMs - Date.now();
  };
  const otpCalls = (mock: { requests: { path: string }[] }): number => mock.requests.filter((r) => r.path === '/api/business/authenticators/otp').length;

  test("inside a test, an authenticator code whose next one would come too close to the test's own timeout fails at once", async ({ mock }) => {
    const secret = 'JBSWY3DPEHPK3PXP';
    // The server's current code changes in 2 s, and the test has 3 s left.
    periodEndsIn(mock, 2_000);
    const started = Date.now();
    const error = await caught(inTest(mock, 3000).getTotpCode(secret));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toMatch(/^The authenticator code has only about [12](\.\d)? s left, less than the 5 s asked for with minSecondsLeft, /);
    expect(error.message).toMatch(/, and waiting for the next one \(up to \d(\.\d)? s\) would end too close to the test's own timeout to fetch it: the test has only [23](\.\d)? s left, and calls made in a test end about 1\.5 s before its timeout\. /);
    expect(error.message).toContain('test.setTimeout(120_000) or test.slow(), or pass a smaller { minSecondsLeft }');
    expect(error.details).toMatchObject({ minSecondsLeft: 5 });
    // When the test's own timeout is known, the tip asks for more than it.
    periodEndsIn(mock, 2_000);
    expect((await caught(inTest(mock, 3000, 70_000).getTotpCode(secret))).message).toContain(
      "Give the test more time with test.setTimeout(140_000) or test.slow() (the test's timeout is 70 s now), or pass a smaller { minSecondsLeft }.",
    );
    const details = error.details as { codeLeftMs: number; nextCodeInMs: number; testTimeLeftMs: number };
    // The wait it would need is never shorter than the time the code has left.
    expect(details.nextCodeInMs).toBeGreaterThanOrEqual(details.codeLeftMs);
    expect(details.nextCodeInMs).toBeLessThan(5_000);
    for (const value of Object.values(details)) expect(Number.isInteger(value)).toBe(true);
    // With time enough in the test, the same call waits for the next code.
    periodEndsIn(mock, 1_500);
    const next = await inTest(mock, 20_000).getTotpCode(secret);
    expect(next.code).toBe(totp(secret, mock.now()));
    expect(next.expiresAt.getTime() - Date.now()).toBeGreaterThan(24_000);
  });

  test('the pause for the next authenticator code lasts until that code has surely come', async ({ client, mock }) => {
    const secret = 'JBSWY3DPEHPK3PXP';
    // QuickInbox's clock is 50 ms into a second: its Date header (in whole seconds) says up to a
    // second less, so the middle of what this machine knows of that clock is about 0.45 s ahead.
    periodEndsIn(mock, 2_950);
    const result = await client().getTotpCode(secret);
    expect(result.code).toBe(totp(secret, mock.now()));
    expect(result.expiresAt.getTime() - Date.now()).toBeGreaterThan(24_000);
    // One fetch before the pause and one after it: the pause did not end before the code changed.
    expect(otpCalls(mock)).toBe(2);
  });

  test("a later pause for the authenticator code, after QuickInbox's clock moved back, still gets the code in time", async ({ mock }) => {
    const secret = 'JBSWY3DPEHPK3PXP';
    // The code changes in 2.5 s, and the test has 6 s left: just room for the pause and a fetch.
    periodEndsIn(mock, 2_500);
    const qi = inTest(mock, 6_000);
    const call = qi.getTotpCode(secret);
    // During the pause, QuickInbox's clock goes back 1.5 s: the first pause ends before the change,
    // and the second has only 1.4 s of the test's time left (calls end 1.5 s before its timeout).
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    mock.clockOffsetMs -= 1_500;
    const result = await call;
    expect(result.code).toBe(totp(secret, mock.now()));
    expect(result.expiresAt.getTime() - Date.now()).toBeGreaterThan(20_000);
    expect(otpCalls(mock)).toBe(3);
  });

  test("inside a test, an authenticator code that lasts past the test's own timeout is returned as it is", async ({ mock }) => {
    const secret = 'JBSWY3DPEHPK3PXP';
    // The code changes in 4 s, less than the 5 s asked for, but the test has only 2.5 s left.
    periodEndsIn(mock, 4_000);
    const started = Date.now();
    const result = await inTest(mock, 2_500).getTotpCode(secret);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.code).toBe(totp(secret, mock.now()));
    expect(result.expiresAt.getTime() - Date.now()).toBeLessThan(5_000);
    expect(otpCalls(mock)).toBe(1);
  });

  test('a namespace key gets a hint about team-wide keys for authenticator codes', async ({ client, mock }) => {
    mock.namespaceKey = true;
    const error = await caught(client().getTotpCode('JBSWY3DPEHPK3PXP'));
    expect(error.code).toBe('FORBIDDEN');
    expect(error.message).toContain('Authenticator codes need a team-wide API key');
  });
});
