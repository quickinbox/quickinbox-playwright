# @quickinbox/playwright

**Test signup, login and password-reset emails in Playwright.** Every test gets its own real inbox. Wait for the email, then type the one-time code or open the verification link.

[![npm](https://img.shields.io/npm/v/@quickinbox/playwright)](https://www.npmjs.com/package/@quickinbox/playwright)
[![CI](https://github.com/quickinbox/quickinbox-playwright/actions/workflows/ci.yml/badge.svg)](https://github.com/quickinbox/quickinbox-playwright/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

```ts
import { test, expect } from '@quickinbox/playwright';

test('sign up with the emailed code', async ({ page, inbox }) => {
  await page.goto('https://your-app.example/signup');
  await page.getByLabel('Email').fill(inbox.address); // a new, real address for this test
  await page.getByRole('button', { name: 'Sign up' }).click();

  const code = await inbox.waitForCode(); // waits for the email, then finds the code in it
  await page.getByLabel('Verification code').fill(code);
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page.getByText('Welcome')).toBeVisible();
});
```

- **A real inbox for every test.** Addresses never clash, so tests run in parallel and in any order.
- **Waits for you.** No `sleep()`. A wait that gets nothing ends with a clear message that lists what did arrive, before Playwright's own timeout.
- **Finds the code or the link by itself.** It skips dates, prices, phone numbers, zip codes and unsubscribe links, and it reads codes in about 30 languages, from English, Spanish and German to Arabic, Hindi, Chinese and Japanese.
- **The email itself** when you need it: subject, sender, text, HTML, headers.
- **SMS codes and 2FA (TOTP) codes** from the same package.
- **Works with any email provider** your app uses: SES, SendGrid, Postmark, Mailgun, Resend, SMTP.
- **Works on the free QuickInbox plan.** TypeScript types included, no runtime dependencies.

## Quick start (under 5 minutes)

**1. Install** (in a project that already uses Playwright; if yours doesn't, run `npm init playwright@latest` first)

```sh
npm install --save-dev @quickinbox/playwright
```

**2. Get a free API key.** [Create a free QuickInbox account](https://quickinbox.net/business-signup?utm_source=github&utm_medium=plugin) (one minute, no credit card). In the Workspace, open **API Keys** and click **Create API key**. Keep **Namespace access** on **Any namespace**: such a key, made in your own account, can do everything this package does. (A namespace, such as `acme7x`, is the first part of your test addresses, as in `acme7x.smoke-test@quickinbox.net`. Your account got one when you signed up.) A key limited to some namespaces can read their email, but can't send email, read SMS or make 2FA codes. In a team someone else owns, SMS works only with the owner's key, and deleting email only with a key of the namespace's creator or of a team Owner or Admin.

**3. Put the key in an environment variable.** Never commit it.

```sh
export QUICKINBOX_API_KEY=qk_live_...        # macOS and Linux
$env:QUICKINBOX_API_KEY = "qk_live_..."       # Windows PowerShell
```

**4. Import `test` from `@quickinbox/playwright`** instead of `@playwright/test`, use the `inbox` fixture as above, and run your tests as usual:

```sh
npx playwright test
```

The package's `test` is Playwright's `test` with three more fixtures (`inbox`, `quickinbox` and `phone`), so everything else in your tests stays the same.

Your project already has its own `test` with fixtures? Combine the two with Playwright's `mergeTests`:

```ts
// fixtures.ts
import { mergeTests } from '@playwright/test';
import { test as quickinboxTest } from '@quickinbox/playwright';
import { test as appTest } from './app-fixtures';

export const test = mergeTests(quickinboxTest, appTest);
export { expect } from '@quickinbox/playwright';
```

## A full example: sign up, get the email, enter the code

This repository has a small demo app with a signup form that emails a 6-digit code and a confirmation link: [`examples/signup-demo`](examples/signup-demo). Its tests, [`tests/signup.spec.ts`](examples/signup-demo/tests/signup.spec.ts):

```ts
import { test, expect } from '@quickinbox/playwright';

test('sign up with the code from the email', async ({ page, inbox }) => {
  // inbox.address is a new, real address for this test only.
  await page.goto('/');
  await page.getByLabel('Email').fill(inbox.address);
  await page.getByLabel('Password').fill('correct-horse-battery');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();

  // Waits for the email, then finds the one-time code in it.
  const code = await inbox.waitForCode();

  await page.getByLabel('Verification code').fill(code);
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome to Acme' })).toBeVisible();
});

test('confirm the email with the link, and check the email itself', async ({ page, inbox }) => {
  await page.goto('/');
  await page.getByLabel('Email').fill(inbox.address);
  await page.getByLabel('Password').fill('correct-horse-battery');
  await page.getByRole('button', { name: 'Create account' }).click();

  const email = await inbox.waitForEmail({ subject: 'Confirm your Acme account' });
  expect(email.text).toContain('expires in 10 minutes');
  expect(email.html).toContain('Confirm my email');

  // The confirmation link, not the "Unsubscribe" one.
  await page.goto(email.getLink());
  await expect(page.getByRole('heading', { name: 'Email confirmed' })).toBeVisible();
});
```

Run it yourself. Building the package needs Node.js 22 (22.18 or later), 24 (24.11 or later), or 26 and newer:

```sh
git clone https://github.com/quickinbox/quickinbox-playwright.git
cd quickinbox-playwright
npm install
npx playwright install chromium
export QUICKINBOX_API_KEY=qk_live_...
npm run demo
```

The demo app sends its emails through the QuickInbox Send API, so it needs nothing but your key: a key for the whole team, because a key limited to some namespaces can't send email. It sends from your first active namespace on quickinbox.net, and the Send API refuses a namespace whose name looks official, with words like "security", "login" or "billing": if yours has such a name, set `QUICKINBOX_NAMESPACE` to another of your namespaces, one with a plain name, such as `QUICKINBOX_NAMESPACE=acme7x npm run demo` (on the Free plan, one with no domain of its own, as the demo sends to its addresses). Your own app sends its emails through its usual provider; the tests read them the same way.

## Recipes

### Wait for a particular email

Every filter you set must match. A string matches when the field contains it (any case); a regular expression is tested as it is. `from` is the sender's address alone, without a display name.

```ts
const email = await inbox.waitForEmail({
  subject: 'Reset your password',
  from: 'no-reply@your-app.example',
  body: /reset/i,
  timeout: 30_000, // default 60 seconds, and never past the test's own timeout
});
```

`waitForCode()` and `waitForLink()` take the same filters.

### Two emails in one test

Each wait gives the next email that an earlier wait on the same inbox has not given yet, oldest first.

```ts
await inbox.waitForEmail({ subject: 'Welcome' });
const code = await inbox.waitForCode({ subject: 'Your code' });
```

Testing "resend the code"? Wait for the first code before you press Resend: the next wait then gives the new email. A `since` can't tell two emails apart that arrived within about 2 seconds of each other, because QuickInbox stamps emails in whole seconds. A `since` you make (`Date.now()`) is read on this machine's clock as it is when the call starts, so take it right before the action; an email's `receivedAt`, passed as it is, stays exact even if this machine's clock changes in between.

### Codes

```ts
await inbox.waitForCode();                              // 4 to 8 digits, or capital letters and digits after words like "verification code:"
await inbox.waitForCode({ length: 6 });                 // exactly 6 characters
await inbox.waitForCode({ alphanumeric: true });        // codes with letters, like "K7QX9P", "k7qx9p" or "KQXMPT" (4 to 12 characters)
await inbox.waitForCode({ pattern: /PIN: (?<code>\d+)/ }); // your own format
```

Codes written as `123 456` or `123-456` come back as `123456`; a code with letters keeps its dashes (`AB12-CD34`) and is read whole, up to 8 groups, without a label such as `OTP-` in front or a word such as `-valid` after it, and `length` doesn't count its dashes. The code is looked for in the subject, the text and the HTML. Your own `pattern` is tried on the text as it is, then on a plain copy, where full-width characters such as `：` become `:` and the digits of every script (such as `٤٨٢`) become `0` to `9`.

### Links

```ts
await inbox.waitForLink();                              // the verification, sign-in, reset or invite link
await inbox.waitForLink({ host: 'your-app.example' });  // a link on this host (subdomains too; a port such as 'localhost:3000' works)
await inbox.waitForLink({ match: /\/reset-password\// }); // the first link whose address or text matches
```

With `host` alone, the link on that host that most looks like a verification link wins, else the first one there that isn't a footer link (unsubscribe, help, terms and such): the host's own name doesn't count, so `{ host: 'support.your-app.example' }` finds the links there. To take a footer link, pick it with `match`.

If your email provider tracks clicks, every link in the email points at the provider's tracking address instead of your app, so neither `host` nor a `match` on the address can find it. Pick the link by its text instead, for example `{ match: 'Verify' }`.

### The email itself

```ts
const email = await inbox.waitForEmail();
email.subject;           // 'Confirm your account'
email.from;              // 'hello@your-app.example': the address alone, without a display name
email.to;                // inbox.address
email.text;              // the text part (or the HTML as text, when there is no text part)
email.html;              // the HTML part
email.headers;           // [{ key: 'message-id', value: '<...>' }, ...]
email.header('Reply-To'); // one header's value; any letter case works
email.receivedAt;        // a Date
email.links;             // every link (up to 500), in order
email.code;              // the one-time code, or null
email.link;              // the verification link, or null
email.getCode();         // like email.code, but throws a clear error when there is none
email.getLink({ host: 'your-app.example' });
email.truncated;         // true when the email was cut (see below)
```

Of a very long email, QuickInbox keeps the start of the text and of the HTML, and of very many headers only the first (a very long header value is cut too). A code or link after the cut is missing: `email.truncated` is then `true` (until the API says so itself, it is a careful guess), and the errors of `getCode()`, `getLink()` and the waits mention the cut, and why the email looks cut. In an email that looks cut, the link is never guessed, because the one left could be a logo: `email.link`, `waitForLink()` and `{ host }` give only a link that looks like a verification or sign-in link, and `{ match }` picks any other. The guess has known limits: it can miss a cut just before a very long tag (such as a big inline image), at any length when the HTML has no `<html>` or `<body>`; and it calls an email cut whose HTML has no `</body>` or `</html>` and leaves a `<div>` or `<table>` open, is a page of some length, or ends a little under the size QuickInbox keeps: pick its link with `{ match }`. Header names are lower case for mail to quickinbox.net addresses, so look a header up with `email.header(name)`, which ignores case.

### More than one inbox in a test

```ts
test('invite a teammate', async ({ page, inbox, quickinbox }) => {
  const teammate = await quickinbox.createInbox({ label: 'teammate' });
  // ...sign up with inbox.address, then invite teammate.address...
  const invite = await teammate.waitForLink({ subject: 'invited you' });
  await page.goto(invite);
});
```

### Check that no email was sent

```ts
await inbox.expectNoEmail({ subject: 'Welcome', timeout: 10_000 });
```

It watches the inbox for that long (default 5 seconds), and fails with `UNEXPECTED_EMAIL` if a matching email arrives that no earlier wait returned. Without filters, any new email counts. The watch must end about 1.5 seconds before the test's own timeout: if that leaves less time than you asked for, it fails with `TIMEOUT` instead of passing after a shorter check. When the namespace received more email in the time checked than one check reads, it fails with `TOO_MANY_EMAILS` instead of passing: pass a later `since`.

### SMS codes

```ts
test('log in with the SMS code', async ({ page, phone }) => {
  await page.getByLabel('Phone number').fill(phone.number); // like +15551234567
  await page.getByRole('button', { name: 'Send code' }).click();

  const code = await phone.waitForCode();
  await page.getByLabel('Code').fill(code);
});
```

SMS testing needs a QuickInbox phone number: every paid plan includes one ([plans](https://quickinbox.net/business-pricing?utm_source=github&utm_medium=plugin)), which you claim once on the [SMS page](https://quickinbox.net/business-sms) of the Workspace. Each wait skips the messages that were on the number before the test started. `phone.waitForLink()` takes the same options as an inbox's. Links written without http(s)://, such as `bit.ly/3xYz9Q`, count in a text that has no http(s) link; in one that has, only `{ match }` or `{ host }` picks them.

To protect every account from floods, QuickInbox keeps only so many texts an hour from one sender, and only so many from senders new to the account; texts over those limits are not kept, so they never arrive. If a big SMS run hits this, trust your app's sender on the SMS page of the Workspace, and ask support@quickinbox.net if you need more texts an hour from one sender. Texts past the month's SMS allowance (your plan's texts and your SMS packages) are not kept either: see what is left on the SMS page, and add an SMS package or upgrade the plan, or email support@quickinbox.net for more.

A number is shared by every test that uses it, so SMS tests must never run at the same time, in any worker, project or CI job: two tests would read each other's codes. Give them a project of their own with one worker, and keep them out of the other projects:

```ts
// playwright.config.ts
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] }, testIgnore: /\.sms\.spec\.ts$/ },
    { name: 'sms', use: { ...devices['Desktop Chrome'] }, testMatch: /\.sms\.spec\.ts$/, workers: 1 },
  ],
});
```

Project `workers` needs Playwright 1.52 or newer. With an older Playwright, run the SMS tests on their own: `npx playwright test --project=sms --workers=1`. In CI, don't run two jobs with SMS tests at the same time.

With more than one number, choose one, by its digits or by its id from `quickinbox.sms.listNumbers()`, with `QUICKINBOX_PHONE_NUMBER`, the `phoneNumber` option, or `quickinbox.sms.getPhone('+15551234567')`. Without a choice, the `phone` fixture uses your oldest active number.

### Two-factor sign-in (TOTP)

Give the secret your app shows when 2FA is turned on, and get the code an authenticator app would show now:

```ts
const { code } = await quickinbox.getTotpCode('JBSWY3DPEHPK3PXP');
await page.getByLabel('Authentication code').fill(code);
```

The code is valid now and has at least 5 seconds left (`{ minSecondsLeft }` changes that); if the current one is about to change, it waits for the next (about `minSecondsLeft` seconds at most). `minSecondsLeft` must be less than the codes' period: 0 to 29 for a secret's 30-second codes, and for `{ id }` below the saved authenticator's period (up to 299); when that period is too short for it, `getTotpCode()` fails with `INVALID_ARGUMENT` and says so. Inside a test, a code that lasts past the test's own timeout is returned as it is; when the next one would come less than about 2.5 seconds before the test's own timeout (calls made in a test end about 1.5 s before it), it fails with `TIMEOUT` at once, and says so. Like the other waits, it stops when the test ends. This needs an API key for the whole team, not one limited to some namespaces.

The secret is sent to the QuickInbox API, which makes the code and doesn't save the secret: use the secrets of test accounts. A secret gives the usual 6-digit, 30-second codes (SHA1), the settings most apps use. For an app with other settings (8 digits, another period, SHA256 or SHA512), save its authenticator in QuickInbox once, with those settings or with its `otpauth://` link (`POST /api/business/authenticators` in the [API docs](https://quickinbox.net/business-api-docs)), and pass its id. QuickInbox keeps a saved secret encrypted, and from then on only the id is sent:

```ts
const { code } = await quickinbox.getTotpCode({ id: 42 });
```

### The same address on every run

```ts
const inbox = await quickinbox.createInbox({ tag: 'smoke-test' }); // acme7x.smoke-test@quickinbox.net
```

Each wait only looks at email received after the inbox was made, so old email at that address is ignored (pass `since` to change that). Every test, worker, project and CI job that uses the tag shares the address, so only one of them may use it at a time. Retries and the next run use it too: an email that an earlier attempt's app sent late can reach the next attempt's wait. For tests with retries, use a `label` instead (a new address every time), or wait for something only this attempt's email has, such as `{ body: userName }`.

### Your own domain

Add your domain to a namespace in the Workspace, then make addresses in that namespace with `QUICKINBOX_NAMESPACE` (or the `namespace` option). They look like `acme7x.sign-up-kqzmwpta@mail.your-company.example`: the namespace, a dot, then the rest. Mail to the same names on quickinbox.net (`acme7x.anything@quickinbox.net`) reaches that namespace as well, and `quickinbox.inbox('acme7x.qa@quickinbox.net')` watches such an address; an inbox made on your domain doesn't take that mail. On the Free plan, `sendEmail()` can't send to the addresses of such a namespace, on either domain.

### Without the fixtures

`@quickinbox/playwright/client` has the same client without Playwright, for global setup files, scripts, Jest, Vitest and other runners:

```ts
import { QuickInbox } from '@quickinbox/playwright/client';

const quickinbox = new QuickInbox(); // reads QUICKINBOX_API_KEY
const inbox = await quickinbox.createInbox({ label: 'nightly check' });
// ...make your app send an email to inbox.address...
const link = await inbox.waitForLink();
```

Outside Playwright the package can't see the test's timeout, and Jest and Vitest stop a test after 5 seconds by default. Give the test more time, and give the waits a `timeout` shorter than the test's. To stop a wait when its test ends, pass a `signal` that is aborted then:

```ts
const quickinbox = new QuickInbox({ timeout: 25_000 }); // each wait: at most 25 seconds

let testEnded: AbortController;
beforeEach(() => { testEnded = new AbortController(); });
afterEach(() => testEnded.abort());

test('sends the reset email', async () => {
  const inbox = await quickinbox.createInbox({ label: 'password reset' });
  // ...make your app send an email to inbox.address...
  const link = await inbox.waitForLink({ signal: testEnded.signal });
}, 30_000);
```

In Vitest 3.2 and later, the test's own `signal` (`test('...', async ({ signal }) => { ... })`) stops a wait when the test times out or the run is cancelled, but not when the test fails or passes: for that, use the controller above.

`findCode()`, `findLink()` and `extractLinks()` work on any text or HTML you already have, as one string or as `{ subject, html, text }`. They read the first 1,000,000 characters of HTML, the first 200,000 characters of text and of the words in the HTML, and up to 500 links, so a huge email can't slow a test run:

```ts
import { extractLinks, findCode, findLink } from '@quickinbox/playwright/client';

findCode('Your code is 482 913. It expires at 10:45.'); // '482913'
findCode({ subject: 'Welcome', html: '<p>Your code: <b>771 204</b></p>' }); // '771204'
findLink('<a href="https://app.example/verify?t=9f2">Confirm</a> <a href="https://app.example/unsub">Unsubscribe</a>'); // 'https://app.example/verify?t=9f2'
extractLinks('Track it at https://shop.example/t/42'); // [{ url: 'https://shop.example/t/42', text: '' }]
```

### Clean up

```ts
await inbox.deleteEmails();                                  // the email this inbox received
await inbox.deleteEmails({ since: Date.now() - 3_600_000 }); // and older email at its address, from the last hour
```

The free plan keeps 500 emails for the whole account and removes the oldest when new ones arrive, so cleaning up is optional. Deleting needs a key made by the namespace's creator or by a team Owner or Admin.

## Configuration

| Environment variable | |
| --- | --- |
| `QUICKINBOX_API_KEY` | Your API key. Required. |
| `QUICKINBOX_NAMESPACE` | Which namespace to make addresses in, when your account has several. Default: your first active namespace on quickinbox.net, else your first active one. |
| `QUICKINBOX_PHONE_NUMBER` | Which phone number the `phone` fixture uses, when you have several. Default: your oldest active number. |
| `QUICKINBOX_BASE_URL` | The API address. Default `https://quickinbox.net`. |

Each of them is also an option (`apiKey`, `namespace`, `phoneNumber`, `baseUrl`) that you can set in `playwright.config.ts`, with a few more:

```ts
import { defineConfig } from '@playwright/test';
import type { QuickInboxTestOptions } from '@quickinbox/playwright';

export default defineConfig<QuickInboxTestOptions>({
  timeout: 120_000, // each test's timeout: a wait never runs past it
  use: {
    quickinboxOptions: {
      timeout: 90_000,      // how long a wait may take (default 60 000 ms)
      pollInterval: 1_000,  // first pause between two checks (default 1 000 ms)
      namespace: 'acme7x',  // instead of QUICKINBOX_NAMESPACE
    },
  },
});
```

A wait never runs past the test's own timeout (Playwright's default is 30 seconds): it ends about 1.5 seconds before it, with a message that says so. When the test has only a few seconds left, the wait gets what there is, up to a moment before the timeout. To wait longer, raise the test's timeout too. A wait in a fixture with a `timeout` of its own, or in a hook that Playwright gives a time of its own (`beforeAll` and `afterAll`, and from Playwright 1.43 `afterEach` with the teardown after the test), runs on that time instead: its message names the fixture or hook, and what gives it more. A client you make yourself with `new QuickInbox()` can't see the test's timeout, so give its waits a shorter `timeout`.

The other options are `requestTimeout` (one API request, default 30 000 ms) and `fetch`. In a test file, `test.use({ quickinboxOptions: { ... } })` replaces the whole object from the config. To change one setting and keep the others:

```ts
test.use({
  quickinboxOptions: async ({ quickinboxOptions }, use) => use({ ...quickinboxOptions, timeout: 120_000 }),
});
```

In CI, store the key as a secret; for GitHub Actions:

```yaml
- run: npx playwright test
  env:
    QUICKINBOX_API_KEY: ${{ secrets.QUICKINBOX_API_KEY }}
```

## When something goes wrong

Every error is a `QuickInboxError` with a `code` and a message that says what to do (an error that your own `filter` throws is passed on as it is). When a test fails, the `inbox` fixture attaches `quickinbox-inbox.json` to the Playwright report: every email that reached the test's inbox, with its code, its first 20 links and the first 2,000 characters of its text (`linkCount` and `textLength` say how many there are when there are more), so you can see what your app really sent.

| `code` | When |
| --- | --- |
| `TIMEOUT` | No matching email or SMS in time. The message lists what did arrive and why it didn't fit, also when an email came without a code or link that fits. When no check could get the list of emails in time (QuickInbox too slow, or a connection that hangs), it says so instead; when the time ran out while the emails in the list were being read, it lists them and marks the ones not read yet. An email that QuickInbox can't serve for a moment is marked "could not be read", and keeps the newer ones waiting for one check at most (so that waits still give emails in the order they came). When every check failed, the wait ends at its timeout with the last check's error instead: `NETWORK_ERROR`, `SERVER_ERROR` or `RATE_LIMITED`. Any other call made inside a test (`createInbox()`, `sendEmail()`, `getEmail()`...) also ends with `TIMEOUT` when it can't finish before the test's own timeout, and its message says so (and, when it spent the time waiting out one of QuickInbox's rate limits, which one and what to do). |
| `UNEXPECTED_EMAIL` | `expectNoEmail()` saw an email arrive. |
| `CODE_NOT_FOUND`, `LINK_NOT_FOUND` | `getCode()` or `getLink()` on an email or SMS found no code or link that fits. The message shows what it saw. (The waits keep waiting instead, and end with `TIMEOUT`.) |
| `MISSING_API_KEY`, `INVALID_API_KEY` | No key, or a wrong or revoked one (or a page that isn't from QuickInbox: see below the table). A key with characters a key can't have (a space or a line break inside it) is refused before any request is made. |
| `FORBIDDEN` | The key can't do this, or the plan doesn't allow it. For example: a key limited to some namespaces asking for SMS, SMS with a key that the team's owner didn't make, or deleting email with a key whose maker neither created the namespace nor is a team Owner or Admin. (Or a page that isn't from QuickInbox: see below the table.) |
| `NO_NAMESPACE`, `NO_PHONE_NUMBER` | No namespace or phone number this package can use: none is active, or the one you named (option or environment variable) isn't on the key's account or is turned off. The message says which option or environment variable it came from. A paid plan's number works once it is claimed on the SMS page. |
| `RATE_LIMITED` | Too many requests for too long, or a monthly allowance (like the free plan's 100 sends) is used up. QuickInbox limits the requests of each API key and of each internet address, how fast an account sends email, and how much a new account may send in an hour: the message says which limit it was and what to do. When QuickInbox asks to wait a moment, the client waits and tries again by itself first, as long as the wait fits in the call's time (about a minute outside a wait, and never past the test's own timeout). Need more? Email support@quickinbox.net. |
| `NETWORK_ERROR` | QuickInbox couldn't be reached, its answer was lost on the way, or the base URL answered with a redirect. Reads and deletes are retried by themselves first, except after a redirect or a proxy that wants a login. A send is never retried, so it can't go out twice: when its answer was lost, `error.details.mayHaveGoneThrough` is `true`, and the email may already have been sent (look in the Mail Viewer before sending it again). A send cut off by the test's own timeout ends with `TIMEOUT` and the same detail. When this machine's clock moved (a time sync, or a machine that slept) and QuickInbox can't be reached to read its clock again, `createInbox()` and `inbox()`, and `getEmails()`, `deleteEmails()` or `getMessages()` with a `since`, end with `NETWORK_ERROR` (when something in between answers with a page of its own: `SERVER_ERROR` for a 2xx or 5xx page, or the code of its status for a 4xx one, such as `FORBIDDEN` for a proxy's 403, with `details.notJson`, as below the table) instead of working from the old clock, which could hide emails and texts still to come; a wait, and `expectNoEmail()`, tries again at its next check. |
| `SERVER_ERROR` | QuickInbox had a problem (HTTP 5xx), or answered with something the call can't use. Reads and deletes are retried by themselves first. A send answered by something that isn't QuickInbox (a 2xx or 5xx page, or an empty answer) has `error.details.mayHaveGoneThrough` too: that answer can't tell whether the email went out. |
| `TOO_MANY_EMAILS` | The namespace received more emails since the start of the time asked for than the package reads in one go (5,000, or fewer when the emails are long), counting every address in it, not only the matching ones: pass a later `since`, clean the namespace up, or give these tests a namespace of their own. It also comes, with `details.deletedMeanwhile`, when emails were deleted so fast while the package read the list that it could not read it whole: try again then. |
| `ABORTED` | A wait or request was cancelled through its `signal`. A send cancelled while it was on its way has `error.details.mayHaveGoneThrough`: it may have reached QuickInbox already. |
| `INVALID_ARGUMENT` | An argument or option is not valid, such as options that aren't an object, a `length` that isn't a whole number, a helper given something other than text, or an `Email`, `Inbox` or `Phone` made with `new` (the package makes these: get them from its methods). The message says what was expected. |
| `NOT_FOUND`, `BAD_REQUEST`, `CONFLICT`, `GONE` | As the names say. |

An answer that isn't JSON, is empty, or is JSON without what QuickInbox sends (the `error` text of its errors, or what the call asked for) came from something other than the QuickInbox API: a proxy's block page, an error page of Cloudflare's (the network in front of quickinbox.net), or a website at the base URL. Its message says so, and `error.details.notJson` is `true`. One that came through Cloudflare has its Ray ID in `error.details.rayId` (send it to support@quickinbox.net if this keeps happening), and `error.details.challenged` is `true` when Cloudflare stopped the request with a check meant for web browsers. With a base URL that isn't on quickinbox.net, the message asks whether the base URL is right instead, as Cloudflare is in front of many other sites too. A 4xx one keeps the code of its status (`INVALID_API_KEY` for 401, `FORBIDDEN` for 403, `NOT_FOUND` for 404, and so on), so check `details.notJson` before you change the key.

```ts
import { isQuickInboxError } from '@quickinbox/playwright';

if (isQuickInboxError(error, 'TIMEOUT')) console.log(error.message);
```

You can also look at every email your tests received in the Mail Viewer of the [QuickInbox Workspace](https://quickinbox.net/business-workspace).

## How it works

`inbox.address` looks like `acme7x.sign-up-with-the-emailed-kqzmwpta@quickinbox.net`: your namespace, words from the test title, and a random part. QuickInbox receives email for every address in your namespace without any setup, so your app can send to it from anywhere. The waits ask the QuickInbox API for new email at that address: about once a second at first, then every 3 seconds, until the email arrives or the time is up.

API requests are limited per key and per IP address, over a sliding minute, and so is how fast an account sends email; in its first week, a new account may also send only so much in an hour. The client reads the request limit from each answer and slows its checks down before it is reached, so many parallel tests share a key without trouble. When many CI jobs run at the same time, give each its own key. Need more? Email support@quickinbox.net.

QuickInbox also guards every account against floods of email: it limits how much mail one sender may deliver in an hour and in a month, and how much may come from senders that are new to the account. Mail over a limit is held back: the sending server is asked to try again later, so the email arrives late. If a big test run hits this, trust your app's sender on the **Namespaces** page of the Workspace (that lifts its monthly limit), and ask support@quickinbox.net if you need more mail an hour.

The free plan receives 5,000 emails a month and sends 100 (only to the quickinbox.net addresses of your namespaces that have no domain of their own). Past the month's allowance, QuickInbox refuses new mail until the allowance renews (the sending server is asked to try again later, as above): see what is left on the **Usage** page of the Workspace, and upgrade the plan or email support@quickinbox.net for more. See [all plans](https://quickinbox.net/business-pricing?utm_source=github&utm_medium=plugin) and the [API documentation](https://quickinbox.net/business-api-docs).

## Requirements

Node.js 20 or newer, and `@playwright/test` 1.40 or newer for the fixtures (the `/client` entry point needs no Playwright). With a prerelease of `@playwright/test` (an `-alpha` or `-beta` version), npm refuses the install, because a prerelease is outside every version range: install with `npm install --save-dev @quickinbox/playwright --legacy-peer-deps` then. Building this repository from source needs Node.js 22 (22.18 or later), 24 (24.11 or later), or 26 and newer.

## Running this repository's tests

```sh
npm test                 # unit tests, against a stand-in for the API (no key needed)
npm run build && npm run test:package   # packs the package and checks it the way npm users install it
QUICKINBOX_API_KEY=qk_live_... npm run test:integration   # live tests against the real API
```

The live tests need a key for the whole team, made by the team's owner or an Admin, or by the person who created the namespace (the tests delete their email). They also need an active namespace with no domain of its own and a plain name: on the Free plan the Send API sends only to such namespaces, and it refuses namespaces whose name looks official, with words like "security", "login" or "billing". Each live run sends 2 emails, and `npm run demo` 2 more, out of the free plan's 100 a month.

## Support

Questions, ideas or problems: **support@quickinbox.net**.

## License

[MIT](LICENSE) © QuickInbox
