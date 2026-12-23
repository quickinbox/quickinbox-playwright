// Real tests against the live QuickInbox API. They run only with QUICKINBOX_API_KEY set.
//
// What the key and the account need:
//   - a key for the whole team (not one limited to some namespaces: that kind can't send email
//     or read authenticator codes), made by the team's owner or an admin, or by the person who
//     made the namespace (deleting email needs one of them);
//   - an active namespace on quickinbox.net, with a plain name: the Send API refuses
//     namespaces whose name looks official (with words like "security", "login" or "billing").
//
// They work on the Free plan: the emails are sent with the Send API to your own namespace.
// Each run sends 2 emails (the Free plan sends 100 a month).
import { expect, test } from '../../src/index.js';
import { QuickInbox } from '../../src/client.js';
import { QuickInboxError, isQuickInboxError } from '../../src/errors.js';
import { totp } from '../support/mock-server.js';

test.skip(!process.env.QUICKINBOX_API_KEY, 'Set QUICKINBOX_API_KEY to run the live tests.');

// One clear message when the key can't run these tests, instead of a 403 in the middle of one.
test.beforeAll(async () => {
  const quickinbox = new QuickInbox();
  const namespace = await quickinbox.getNamespace();
  try {
    await quickinbox.getTotpCode('JBSWY3DPEHPK3PXP', { minSecondsLeft: 0 });
  } catch (error) {
    if (isQuickInboxError(error, 'FORBIDDEN')) {
      throw new Error(
        `The live tests need an API key for the whole team; this one is limited to some namespaces (it uses "${namespace.prefix}"). Make a team key in the Workspace: API Keys, Create API key, with Namespace access on "Any namespace".`,
      );
    }
    throw error;
  }
});

const unique = (): string => Math.random().toString(36).slice(2, 10);

async function caught(promise: Promise<unknown>): Promise<QuickInboxError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof QuickInboxError) return error;
    throw error;
  }
  throw new Error('Expected a QuickInboxError.');
}

test('a new inbox gets the email, with its code, link, text and HTML', async ({ quickinbox, inbox }) => {
  expect(inbox.address).toMatch(/^[a-z0-9-]+\.a-new-inbox-gets-the-[a-z]{8}@quickinbox\.net$/);
  const token = unique() + unique();
  const sentAt = Date.now();
  await quickinbox.sendEmail({
    to: inbox.address,
    subject: 'Confirm your Acme account',
    text: `Hi,\n\nYour verification code is 482913. It expires in 10 minutes.\n\nConfirm: https://acme.example/confirm?token=${token}\n\nAcme Inc., 1200 Example Street, Springfield, IL 62701`,
    html: `<p>Hi,</p><p>Your verification code is <b>482913</b>. It expires in 10 minutes.</p><p><a href="https://acme.example/confirm?token=${token}&amp;src=email">Confirm my email</a></p><p><a href="https://acme.example/unsubscribe">Unsubscribe</a></p>`,
  });

  const email = await inbox.waitForEmail({ subject: 'Confirm your Acme' });
  test.info().annotations.push({ type: 'delivery', description: `${((Date.now() - sentAt) / 1000).toFixed(1)} s from send to read` });
  expect(email.to).toBe(inbox.address);
  expect(email.from).toContain('@quickinbox.net');
  expect(email.subject).toBe('Confirm your Acme account');
  expect(email.getCode()).toBe('482913');
  expect(email.getLink()).toBe(`https://acme.example/confirm?token=${token}&src=email`);
  expect(email.links).toContain('https://acme.example/unsubscribe');
  expect(email.text).toContain('482913');
  expect(email.html).toContain('<b>482913</b>');
  expect(email.htmlText).toContain('Your verification code is 482913');
  expect(email.headers.length).toBeGreaterThan(0);
  expect(email.header('Subject')).toBe('Confirm your Acme account');
  expect(email.receivedAt.getTime()).toBeGreaterThan(sentAt - 120_000);
  expect(email.truncated).toBe(false);

  // The same inbox by its address, as another process would read it. Such an inbox looks only
  // at email from when it was made, so ask for the email from when it arrived.
  const again = await (await quickinbox.inbox(inbox.address)).getEmails({ since: email.receivedAt });
  expect(again.map((e) => e.id)).toContain(email.id);
  expect((await quickinbox.getEmail(email.id)).subject).toBe(email.subject);

  expect(await inbox.deleteEmails()).toBe(1);
  expect(await inbox.getEmails()).toHaveLength(0);
});

test('two inboxes never see each other’s email', async ({ quickinbox }) => {
  const [a, b] = await Promise.all([quickinbox.createInbox({ label: 'inbox a' }), quickinbox.createInbox({ label: 'inbox b' })]);
  await quickinbox.sendEmail({ to: a.address, subject: 'For A', text: 'Your code is 111111.' });
  expect(await a.waitForCode()).toBe('111111');
  // The email is in the same namespace, but not at b's address.
  await b.expectNoEmail({ timeout: 3_000 });
  expect((await a.getEmails()).map((e) => e.subject)).toEqual(['For A']);
  expect(await b.getEmails()).toEqual([]);
  await a.deleteEmails();
});

test('a wait that gets nothing ends with a clear message', async ({ inbox }) => {
  const error = await caught(inbox.waitForEmail({ subject: 'Never sent', timeout: 4_000 }));
  expect(error.code).toBe('TIMEOUT');
  expect(error.message).toContain(inbox.address);
  expect(error.message).toContain('Never sent');
});

test('authenticator codes match the secret', async ({ quickinbox }) => {
  const secret = 'JBSWY3DPEHPK3PXP';
  const { code, expiresAt } = await quickinbox.getTotpCode(secret);
  expect(code).toMatch(/^\d{6}$/);
  expect(expiresAt.getTime() - Date.now()).toBeGreaterThan(3_000);
  expect(expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(31_000);
  // RFC 6238 worked out here: the code of the 30-second period that ends at expiresAt.
  // Rounding to a period boundary absorbs a difference of up to 15 s between the clocks.
  const period = Math.round(expiresAt.getTime() / 30_000) - 1;
  expect(code).toBe(totp(secret, period * 30_000));
});

test('without a phone number, SMS says what to do', async ({ quickinbox }) => {
  let numbers;
  try {
    numbers = await quickinbox.sms.listNumbers();
  } catch (error) {
    test.skip(isQuickInboxError(error, 'FORBIDDEN'), "This key can't reach SMS (a key made in another team's account).");
    throw error;
  }
  test.skip(numbers.some((n) => n.status === 'active'), 'This account has a phone number.');
  const error = await caught(quickinbox.sms.getPhone());
  expect(error.code).toBe('NO_PHONE_NUMBER');
  expect(error.message).toContain('https://quickinbox.net/business-sms');
});

test('a wrong key fails at once with a clear message', async () => {
  const qi = new QuickInbox({ apiKey: 'qk_live_' + '0'.repeat(64) });
  const error = await caught(qi.createInbox());
  expect(error.code).toBe('INVALID_API_KEY');
  expect(error.status).toBe(401);
  expect(error.message).not.toContain('0'.repeat(64));
});
