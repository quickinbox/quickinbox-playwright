import { expect, test } from '@playwright/test';
import { Email, STORED_PART_LIMIT } from '../../src/email.js';
import { isQuickInboxError, type QuickInboxError } from '../../src/errors.js';
import { extractLinks, findCode, findLink, htmlToText, pickLink, type CodeSource } from '../../src/extract.js';

const OTP_HTML = `<!DOCTYPE html>
<html><head><title>Your code</title><style>.code{font-size:32px} td{color:#123456}</style></head>
<body>
  <!-- preheader --><div style="display:none">Use it within 10 minutes.</div>
  <table role="presentation" width="100%"><tr><td>
    <h1>Confirm your email</h1>
    <p>Hi there,</p>
    <p>Enter this verification code to finish signing up:</p>
    <table><tr><td class="code"><strong>482910</strong></td></tr></table>
    <p>The code expires in 10 minutes. If you didn't ask for it, ignore this email.</p>
  </td></tr></table>
  <p style="color:#999">© 2026 Acme Rockets, Inc. · 500 Market Street, San Francisco, CA 94107</p>
  <p><a href="https://acme.example/unsubscribe?u=1">Unsubscribe</a> · <a href="https://acme.example/privacy">Privacy</a></p>
</body></html>`;

/** What an email gives the code finder: its HTML as text, and its subject. */
function emailSources(html: string, subject: string): CodeSource[] {
  return [
    { text: htmlToText(html), kind: 'body' },
    { text: subject, kind: 'subject' },
  ];
}

/** The texts for which findCode does not return `expected`, so a failure lists them all. */
function misses(texts: readonly string[], expected: string | null, options = {}): string[] {
  return texts.filter((text) => findCode(text, options) !== expected);
}

/** A SendGrid-style click-tracking address: every link of the email goes through one like it. */
function sendgrid(id: string): string {
  return `https://u1234567.ct.sendgrid.net/ls/click?upn=u001.${id}Zm9vYmFyYmF6cXV4eHl6MTIzNDU2Nzg5MGFiY2RlZg-3D-3D`;
}

test.describe('findCode', () => {
  test('finds a code after "verification code"', () => {
    expect(findCode('Your verification code is 482910. It expires in 10 minutes.')).toBe('482910');
  });

  test('finds the code in a real-looking HTML email and skips the year, address and zip', () => {
    expect(findCode(htmlToText(OTP_HTML))).toBe('482910');
  });

  test('finds a code on its own line with no words around it', () => {
    expect(findCode('Welcome to Acme!\n\n 731905 \n\nSee you soon.')).toBe('731905');
  });

  test('finds a code that is only in the subject', () => {
    expect(findCode([{ text: 'Click the button below to continue.', kind: 'body' }, { text: '615284 is your Acme login code', kind: 'subject' }])).toBe('615284');
  });

  test('of two codes named the same way, the one in the subject wins', () => {
    // Without that, the first part read would win the tie: here the body.
    expect(findCode([{ text: 'Code: 482910', kind: 'body' }, { text: 'Code: 551230', kind: 'subject' }])).toBe('551230');
    expect(findCode({ subject: 'Code: 551230', text: 'Code: 482910' })).toBe('551230');
  });

  test('of two codes named the same way, the one seen twice wins', () => {
    // Without that, the first one read would win the tie.
    expect(findCode([{ text: 'Code: 482910', kind: 'body' }, { text: 'Code: 551230', kind: 'body' }, { text: 'Code: 551230', kind: 'body' }])).toBe('551230');
  });

  test('joins grouped digits', () => {
    expect(findCode('Your one-time password: 123 456')).toBe('123456');
    expect(findCode('Security code 482-913, valid for 5 minutes')).toBe('482913');
  });

  test('joins one digit per box', () => {
    const html = '<p>Your code</p><table><tr><td>4</td><td>8</td><td>2</td><td>9</td><td>1</td><td>0</td></tr></table>';
    expect(findCode(htmlToText(html))).toBe('482910');
  });

  test('reads inline tags without adding spaces', () => {
    expect(htmlToText('<p>Code: <span>48</span><span>29</span><b>10</b></p>')).toBe('Code: 482910');
  });

  test('finds a 4-digit code next to a sign-in word', () => {
    expect(findCode('Use 4821 to sign in to Acme.')).toBe('4821');
  });

  test('does not call an order number, a price, a date or a phone number a code', () => {
    const text =
      'Thanks for your order 55102938! Total: $1,299.00. It ships on 12/24/2026 at 10:30. ' +
      'Questions? Call +1 (307) 555-0182 or visit https://shop.example/orders/55102938.';
    expect(findCode(text)).toBeNull();
  });

  test('does not call a year or a zip code a code', () => {
    expect(findCode('© 2026 Acme. 1600 Pennsylvania Avenue, Washington, DC 20500')).toBeNull();
  });

  test('prefers the code over an account number', () => {
    expect(findCode('Account number: 99812734\nYour login code: 3071')).toBe('3071');
  });

  test('does not take "zip code" or "promo code" for a one-time code', () => {
    expect(findCode('Enter your zip code 94107 to see local offers.')).toBeNull();
  });

  test('finds codes with letters right after a code word', () => {
    expect(findCode('Your verification code: K7QX9P')).toBe('K7QX9P');
    expect(findCode('Enter AB12-CD34 to continue', { alphanumeric: true })).toBe('AB12-CD34');
  });

  test('does not take words with digits for a code without a code word', () => {
    expect(findCode('Meet the new X5 model and the H2O bottle.')).toBeNull();
  });

  test('understands other languages and digit scripts', () => {
    expect(findCode('Tu código de verificación es 739201.')).toBe('739201');
    expect(findCode('您的验证码是：582039，5分钟内有效。')).toBe('582039');
    expect(findCode('رمز التحقق الخاص بك هو ٤٨٢٩١٠')).toBe('482910');
    expect(findCode('आपका ओटीपी 551230 है।')).toBe('551230');
    expect(findCode('Ihr Bestätigungscode lautet 908172.')).toBe('908172');
  });

  test('length picks a code of that size', () => {
    expect(findCode('Reference 123456. Your PIN: 8841', { length: 4 })).toBe('8841');
    expect(findCode('Your code is 12345678', { length: { min: 8, max: 8 } })).toBe('12345678');
    // Two codes: which one comes back depends on the length asked for.
    expect(findCode('Your code is 482910. Your PIN: 8841')).toBe('482910');
    expect(findCode('Your code is 482910. Your PIN: 8841', { length: 4 })).toBe('8841');
    expect(findCode('Your code is 482910. Your PIN: 8841', { length: 6 })).toBe('482910');
    // Dashes don't count: "ABCD-1234" is 8 characters long.
    expect(findCode('Your code: ABCD-1234', { alphanumeric: true, length: 8 })).toBe('ABCD-1234');
    expect(findCode('Your code: ABCD-1234', { alphanumeric: true, length: 9 })).toBeNull();
  });

  test('a code with letters longer than 12 characters is found when that length is asked for', () => {
    expect(findCode('Your verification code: AB12CD34EF56G', { alphanumeric: true, length: 13 })).toBe('AB12CD34EF56G');
    expect(findCode('Your code: ABCD1234EFGH5678', { alphanumeric: true, length: 16 })).toBe('ABCD1234EFGH5678');
    expect(findCode('Your code: ABCD1234EFGH5678', { alphanumeric: true, length: { min: 4, max: 16 } })).toBe('ABCD1234EFGH5678');
    expect(findCode('Your verification code: K7QX9PK7QX9PK', { length: 13 })).toBe('K7QX9PK7QX9PK');
    expect(findCode(`Your code: ${'K7QX9P'.repeat(10)}AB12`, { alphanumeric: true, length: 64 })).toBe(`${'K7QX9P'.repeat(10)}AB12`);
    // Without a longer length, such a run is no code: most likely a token or an id.
    expect(findCode('Your code: K7QX9PK7QX9PK', { alphanumeric: true })).toBeNull();
    // The advice for a length with only "min" works.
    let advice = '';
    try {
      findCode('Your code: K7QX9PK7QX9PK', { alphanumeric: true, length: { min: 13 } });
    } catch (error) {
      advice = (error as Error).message;
    }
    expect(advice).toContain('Give "max" too, such as { min: 13, max: 13 } for codes of exactly 13.');
    expect(findCode('Your code: K7QX9PK7QX9PK', { alphanumeric: true, length: { min: 13, max: 13 } })).toBe('K7QX9PK7QX9PK');
  });

  test('pattern returns the named group, the first group or the match', () => {
    expect(findCode('Token: abc-XYZ-42', { pattern: /Token: (?<code>[\w-]+)/ })).toBe('abc-XYZ-42');
    expect(findCode('Token: abc-XYZ-42', { pattern: /Token: ([\w-]+)/g })).toBe('abc-XYZ-42');
    expect(findCode('PIN=7788', { pattern: /\d{4}/ })).toBe('7788');
    expect(findCode('nothing', { pattern: /\d{4}/ })).toBeNull();
  });

  test('returns null for an email with only a link', () => {
    expect(findCode('Click https://acme.example/verify?token=123456789 to confirm your account.')).toBeNull();
  });

  test('ignores numbers inside links and email addresses', () => {
    expect(findCode('Write to user123456@example.com or open https://x.example/a/482910')).toBeNull();
  });
});

test.describe('findCode: codes that look like other numbers', () => {
  // extraction-1
  test('finds a 4-digit code that looks like a year when a code word names it', () => {
    expect(findCode('Your Uber code: 2024')).toBe('2024');
    expect(findCode('2024 is your verification code')).toBe('2024');
    expect(findCode('2024 is your verification code', { length: 4 })).toBe('2024');
    expect(findCode('Use 2024 to sign in to Acme.')).toBe('2024');
    expect(findCode('Use 2024 to sign in to Acme.', { length: 4 })).toBe('2024');
    expect(findCode('Your login code: 1999')).toBe('1999');
    expect(findCode('Your login code: 1999', { length: 4 })).toBe('1999');
    for (const code of ['1999', '2048', '1987', '2099', '1900']) expect(findCode(`Your Uber code: ${code}`)).toBe(code);
  });

  test('finds every 4-digit code from 1000 to 9999 in a sentence', () => {
    const missed: number[] = [];
    for (let code = 1000; code <= 9999; code++) {
      if (findCode(`Your Acme code is ${code}. It expires in 10 minutes.`) !== String(code)) missed.push(code);
    }
    expect(missed).toEqual([]);
  });

  test('still skips years that no code word names', () => {
    expect(findCode('© 2024 Acme Rockets, Inc.')).toBeNull();
    expect(findCode('Since 1999, Acme has built rockets. Sign in to see what is new.')).toBeNull();
    expect(findCode('Copyright 2026 Acme. All rights reserved. Log in to your account.')).toBeNull();
    expect(findCode('Kodak 2024 und Skoda 1999')).toBeNull();
  });

  // extraction-8
  test('five-digit codes in capital letters are not taken for zip codes', () => {
    expect(findCode('YOUR OTP IS 48291. DO NOT SHARE IT WITH ANYONE.')).toBe('48291');
    expect(findCode('YOUR CODE IS 48291')).toBe('48291');
    expect(findCode('YOUR CODE IS 48291', { length: 5 })).toBe('48291');
    expect(findCode('DEAR CUSTOMER, OTP IS 48291 FOR LOGIN')).toBe('48291');
    // "ID" and "OK" are real state codes; right after a code word they are not one.
    expect(findCode('YOUR CODE ID 48291')).toBe('48291');
    expect(findCode('YOUR CODE IS 482910')).toBe('482910');
    expect(findCode('Your code is 48291')).toBe('48291');
    expect(findCode('Telegram code: 48291')).toBe('48291');
    expect(findCode('TELEGRAM CODE 48291')).toBe('48291');
  });

  test('real zip codes are still not codes', () => {
    expect(findCode('Acme Rockets, 500 Main St, Boise, ID 83702. Sign in to manage your account.')).toBeNull();
    expect(findCode('Sent from Austin, TX 78701')).toBeNull();
    expect(findCode('New sign-in from Mountain View, California 94043, USA. Was this you?')).toBeNull();
    expect(findCode('New sign-in to your account from Berlin 10117, Germany.')).toBeNull();
  });

  // extraction-9
  test('amounts of money are not codes', () => {
    const receipts = [
      'Your payment of INR 2500 is confirmed.',
      'Платёж на сумму 15000 ₽ подтверждён.',
      'Your order of 3 items totaling 4500 JPY is confirmed.',
      'Thanks! Your security deposit of 1500 has been received.',
      'Your appointment at 1430 is confirmed.',
      'Your payment of Rs 2500 is confirmed.',
      'Your payment of CHF 2500 is confirmed.',
      'Your payment of 1299 € is confirmed.',
    ];
    expect(misses(receipts, null)).toEqual([]);
    expect(findCode([{ text: 'Your payment of INR 2500 is confirmed.', kind: 'body' }, { text: 'Payment confirmed', kind: 'subject' }])).toBeNull();
  });

  test('a code next to an amount is still found', () => {
    expect(findCode('Votre code : 482910. Montant : 1299 € confirmé.')).toBe('482910');
    expect(findCode('Your OTP for Rs. 500 txn at Flipkart is 482910')).toBe('482910');
    expect(findCode('Your gift card code: 4821 9012 3456 7890')).toBeNull();
  });

  // extraction-10
  test('customer, account and amount values on their own line are not codes', () => {
    const login = '<h2>Your login details</h2><p>Username: sam</p><p>Customer number:</p><p>\n  48291034\n</p>';
    const welcome = '<h2>Welcome! Your account is activated.</h2><table><tr><td>Account</td></tr><tr><td>\n 10042\n</td></tr></table>';
    const receipt = '<h1>Payment confirmed</h1><table><tr><td>Amount</td><td>\n 2500\n</td></tr></table>';
    expect(findCode(emailSources(login, 'Welcome'))).toBeNull();
    expect(findCode(emailSources(welcome, 'Welcome'))).toBeNull();
    expect(findCode(emailSources(receipt, 'Receipt'))).toBeNull();
    // The same layouts written on one line.
    const oneLine = (html: string) => html.replace(/\n\s*/g, '');
    expect(findCode(emailSources(oneLine(login), 'Welcome'))).toBeNull();
    expect(findCode(emailSources(oneLine(welcome), 'Welcome'))).toBeNull();
    expect(findCode(emailSources(oneLine(receipt), 'Receipt'))).toBeNull();
  });

  test('a code on its own line under its label is still a code', () => {
    expect(findCode(emailSources('<p>Your verification code:</p><p>\n  482910\n</p>', 'Your code'))).toBe('482910');
    expect(findCode('Welcome to Acme!\n\nCustomer number: 48291034\n\nYour login code:\n\n3071')).toBe('3071');
  });

  // extraction-11
  test('promo codes are not one-time codes', () => {
    const offers = [
      'Welcome to Acme! Use code SAVE20 for 20% off your first order.',
      'Thanks for signing up. Use code FIRST15 at checkout.',
      'Welcome! Your offer code: JOIN10',
      'Use code 4821 at checkout for free shipping.',
      'Welcome! Enter promo code SAVE20 at checkout.',
      'Use promo code SAVE20 for 20% off.',
      'Here is 10% off: code WELCOME',
    ];
    expect(misses(offers, null)).toEqual([]);
    expect(findCode(emailSources('<p>Welcome to Acme!</p><p>Use code <b>SAVE20</b> for 20% off your first order.</p>', 'Welcome to Acme'))).toBeNull();
    // A sign-in code with letters still counts.
    expect(findCode('Use code Q2X-7RT to sign in')).toBe('Q2X-7RT');
    expect(findCode('Your booking is confirmed. Confirmation code: HX7Q2K')).toBe('HX7Q2K');
  });

  // extraction-12
  test('{ alphanumeric: true } does not take any word that has digits', () => {
    const welcome = [
      'Welcome to Acme! Get our app for iOS17 and Android.',
      'Hi sam1990, thanks for joining Acme.',
      'Welcome! Watch our 4K60 intro video.',
      'Our iOS app needs iOS16 or later.',
      'Your order of 2 x USB-C cables (model A2B3) has shipped.',
    ];
    expect(misses(welcome, null, { alphanumeric: true })).toEqual([]);
    expect(findCode([{ text: 'Our iOS app needs iOS16 or later.', kind: 'body' }, { text: 'Welcome to Acme', kind: 'subject' }], { alphanumeric: true })).toBeNull();
    expect(findCode('Your verification code is K7QX9P. Sent from server eu-west-1 at 10:30 by Mailer2.', { alphanumeric: true })).toBe('K7QX9P');
  });

  test("with { alphanumeric: true }, the word before a coupon's \"Use code X\" is not the code: that code word names the coupon", () => {
    const offers = [
      'Welcome to ACME. Use code SAVE20 at checkout.',
      'Thanks for signing up at ACME. Use code WELCOME10 for 10% off your first order.',
      'Update to iOS17. Use code SAVE20 for 20% off.',
      'Welcome to Acme! Use code SAVE20 for 20% off your first order.',
      'Thanks for signing up. Use code FIRST15 at checkout.',
      'Here is 10% off: code WELCOME',
    ];
    expect(misses(offers, null, { alphanumeric: true })).toEqual([]);
    // A code word after a code still names it when no other code follows the word.
    expect(findCode('Hi! K7QX9P. That is your code.', { alphanumeric: true })).toBe('K7QX9P');
    expect(findCode('K7QX9P is your code', { alphanumeric: true })).toBe('K7QX9P');
    expect(findCode('Welcome to ACME. Use code K7QX9P to sign in.', { alphanumeric: true })).toBe('K7QX9P');
    expect(findCode('Order 55102938. Use code 482913 to sign in.')).toBe('482913');
    expect(findCode('482913. Use this code to sign in.')).toBe('482913');
  });

  test('by default a code has 4 to 8 characters, or 4 to 12 with { alphanumeric: true }, as the length option says', () => {
    expect(findCode('Your verification code: K7QX9PAB')).toBe('K7QX9PAB');
    expect(findCode('Your verification code: K7QX9PAB3')).toBeNull();
    expect(findCode('Your verification code: K7QX9PAB3', { alphanumeric: true })).toBe('K7QX9PAB3');
    expect(findCode('Your verification code: K7QX9PAB3C2D', { alphanumeric: true })).toBe('K7QX9PAB3C2D');
    expect(findCode('Your verification code: K7QX9PAB3C2D4', { alphanumeric: true })).toBeNull();
    expect(findCode('Your verification code: K7QX9PAB3C2D4', { length: { max: 13 } })).toBe('K7QX9PAB3C2D4');
  });

  test('an explicit length does not turn any number into a code', () => {
    expect(findCode('Thanks for joining. We have 1500 stores.', { length: 4 })).toBeNull();
    expect(findCode('Thanks for joining. We have 1500 stores.')).toBeNull();
    expect(findCode('Welcome! Sign up today and get 1500 points.')).toBeNull();
  });
});

test.describe('findCode: wordings it reads', () => {
  // extraction-6 and first-time-user-1
  test('reads past short numbers between the code word and the code', () => {
    const emails = [
      'Your one-time code (valid for 10 minutes) is 482910',
      'Hi Sam, your login code (expires in 15 min) is 482910.',
      'Your verification code for step 2 is 482910',
      'Your Acme code, valid for 5 min: 482910',
      'OTP for login to your account ending 4321 is 482910. Valid for 3 mins.',
      'OTP for online purchase of Rs. 500.00 at AMAZON thru State Bank Debit Card ending 1234 is 482910.',
      'Your code for the 2 accounts linked to this email is 482910',
      'Your Acme verification code is valid for 15 minutes: 482910',
      'Your Acme verification code (valid 10 min): 482910',
      'Acme: your code for the next 5 minutes is 482910',
      'Your Acme code expires in 10 minutes: 482910',
      'Acme security code (expires in 15 min) - 482910',
    ];
    expect(misses(emails, '482910')).toEqual([]);
    const more = [
      'Your code, valid for 10 minutes, is 739201',
      'Your code, valid for ten minutes, is 739201',
      'Your one-time code for Acme (expires in 10 min): 739201',
      'Your 2FA code (valid 5 minutes): 739201',
      'Hi Bob,\nyour code expires in 15 minutes: 739201',
      'Use the code below within 24 hours: 739201',
      'Your login code for 2 devices is 739201',
    ];
    expect(misses(more, '739201')).toEqual([]);
    expect(findCode('Your code, valid for 10 minutes, is 739201', { length: 6 })).toBe('739201');
  });

  // extraction-7
  test('a label word does not hide a code that the sentence names afterwards', () => {
    expect(findCode('Dear Customer, 482910 is your OTP for login. Do not share it.')).toBe('482910');
    expect(findCode('Dear Customer, 4821 is your OTP for login.')).toBe('4821');
    expect(findCode('Dear Member, 482910 is your one-time password.')).toBe('482910');
    expect(findCode('Votre code est 4821')).toBe('4821');
    expect(findCode('Votre code est 48291')).toBe('48291');
    expect(findCode("Votre code d'accès est 4821.")).toBe('4821');
    expect(findCode('Votre code de vérification est 482910')).toBe('482910');
    expect(findCode('Enter this code to verify your account: 4821')).toBe('4821');
    expect(findCode('Use this code to sign in to your account: 48291')).toBe('48291');
    expect(findCode('<#> 482910 is your ExampleApp verification code. FA+9qCX9VSu')).toBe('482910');
    expect(findCode('<#> Your ExampleApp code is: 482910\nFA+9qCX9VSu')).toBe('482910');
    expect(findCode('482910 is your OTP for login.')).toBe('482910');
    expect(findCode('Your account PIN: 4821')).toBe('4821');
    expect(findCode('Here is the Steam Guard code you need to login to account sam: 4K7P2')).toBe('4K7P2');
  });

  test('a word that says a thing is done does not make a number a code', () => {
    const done = [
      'Your order number 55102938 is confirmed',
      'Welcome! Your account 10042 has been verified.',
      'Your login ID is 48291034. Keep it safe.',
      'Your user ID: 482910',
      'Thanks for signing up! You are member 48291 of our community.',
      'Reservation for 4 guests on table 12 confirmed. Confirmation number 55102938.',
    ];
    expect(misses(done, null)).toEqual([]);
  });

  // extraction-13
  test('understands code words in about 30 languages', () => {
    const phrasings = [
      'ワンタイムパスワード：482910',
      '【Acme】ワンタイムパスワードは482910です。',
      'パスワード: 482910',
      '認証コード：482910',
      '確認コードは 482910 です。',
      '您的激活码是 482910',
      '您的确认码是482910',
      '您的登录码为482910',
      '您的安全码：482910',
      '【Acme】动态密码482910，请勿泄露。',
      '[Acme] 인증번호 [482910]를 입력해주세요.',
      'Ihr Anmeldecode lautet 482910',
      'Ihr Einmalcode: 482910',
      'Ihr Aktivierungscode lautet 482910',
      'Ihr Zugangscode: 482910',
      'Ihr Code lautet 482910',
      'Ihr Anmeldecode lautet:\n482910',
      'Je inlogcode is 482910',
      'Uw beveiligingscode is 482910',
      'Din engångskod är 482910',
      'Din bekreftelseskode er 482910',
      'Vahvistuskoodisi on 482910',
      'Váš ověřovací kód je 482910',
      'Váš kód je 482910',
      'Doğrulama kodunuz: 482910',
      'Mã xác minh của bạn là 482910',
      'Ma xac thuc Acme cua ban la 482910',
      'รหัสยืนยันของคุณคือ 482910',
      'קוד האימות שלך הוא 482910',
      'Ο κωδικός επαλήθευσης είναι 482910',
      'کد تأیید شما: ۴۸۲۹۱۰',
      'আপনার যাচাইকরণ কোড ৪৮২৯১০',
      'รหัส OTP ของคุณคือ ๔๘๒๙๑๐',
    ];
    expect(misses(phrasings, '482910')).toEqual([]);
    expect(findCode('暗証番号：4829')).toBe('4829');
  });

  test('compound words that name another kind of code are not code words', () => {
    const other = ['Ihr Gutscheincode: 482910', 'Je kortingscode is 482910', 'Postcode 94107, barcode 48291034', 'Your promo code: 482910'];
    expect(misses(other, null)).toEqual([]);
  });

  // extraction-14
  test('reads codes split by non-ASCII dashes', () => {
    for (const dash of ['\u2010', '\u2011', '\u2012', '\u2013', '\u2212']) {
      expect(findCode(`Your verification code: 482${dash}910`), `U+${dash.charCodeAt(0).toString(16)}`).toBe('482910');
    }
    expect(findCode(htmlToText('<p>Your verification code: 482&#8209;910</p>'))).toBe('482910');
    expect(findCode(htmlToText('<p>Your verification code: 482&ndash;910</p>'))).toBe('482910');
    expect(findCode(htmlToText('<p>Your verification code: 482&#150;910</p>'))).toBe('482910');
    expect(findCode(htmlToText('<p>Your verification code: 482&minus;910</p>'))).toBe('482910');
  });

  // extraction-32
  test('Turkish capital İ does not shift what the finder reads', () => {
    expect(findCode('SAYIN MÜŞTERİMİZ, İŞLEMİNİZİ TAMAMLAMAK İÇİN GİRİŞ İZNİ VERİLDİ. DOĞRULAMA KODUNUZ: 482910')).toBe('482910');
    expect(findCode('DOĞRULAMA KODUNUZ: 482910')).toBe('482910');
    expect(findCode('SAYIN MÜŞTERİMİZ, GİRİŞ İÇİN DOĞRULAMA KODUNUZ: 4821')).toBe('4821');
    expect(findCode('İİİİİİİİİİİİİİİİİİİİ Doğrulama kodu 4821')).toBe('4821');
    expect(findCode('İİİİİİİİİİİİİİİİİİİİ DOĞRULAMA KODU 4821')).toBe('4821');
  });
});

test.describe('findCode: codes with letters', () => {
  // extraction-2
  test('finds codes of capital letters only with { alphanumeric: true }', () => {
    expect(findCode('Your verification code: KQXMPT', { alphanumeric: true })).toBe('KQXMPT');
    expect(findCode('Steam Guard code: FKGHC', { alphanumeric: true })).toBe('FKGHC');
    expect(findCode('Your device code is WDJB-MJHT', { alphanumeric: true })).toBe('WDJB-MJHT');
    const steam =
      'Dear sam,\n\nHere is the Steam Guard code you need to login to account sam:\n\nFKGHC\n\n' +
      'This email was generated because of a login attempt from a web or mobile device.';
    expect(findCode(steam, { alphanumeric: true })).toBe('FKGHC');
    expect(findCode('Here is the Steam Guard code you need to login to account sam: FKGHC', { alphanumeric: true })).toBe('FKGHC');
    // Without the option, letters alone are not read as a code.
    expect(findCode('Your verification code: KQXMPT')).toBeNull();
  });

  test('finds every random 6-character code with { alphanumeric: true }', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const steamAlphabet = '23456789BCDFGHJKMNPQRTVWXY';
    let seed = 20261222;
    const pick = (letters: string) => {
      seed = (seed * 48271) % 2147483647;
      return letters[seed % letters.length] as string;
    };
    const missed: string[] = [];
    for (let i = 0; i < 3000; i++) {
      const code = Array.from({ length: 6 }, () => pick(alphabet)).join('');
      if (findCode(`Your verification code: ${code}`, { alphanumeric: true }) !== code) missed.push(code);
      const steam = Array.from({ length: 5 }, () => pick(steamAlphabet)).join('');
      if (findCode(`Steam Guard code: ${steam}`, { alphanumeric: true }) !== steam) missed.push(steam);
    }
    // Steam Guard codes can look like file sizes: right after "code:" or on their own line they are codes.
    for (const code of ['359GB', '563KB', '744MB']) {
      if (findCode(`Steam Guard code: ${code}`, { alphanumeric: true }) !== code) missed.push(code);
      if (findCode(`Your Steam Guard code is\n\n${code}\n\nThanks`, { alphanumeric: true }) !== code) missed.push(code);
    }
    expect(missed).toEqual([]);
    expect(findCode('Your code: 482910. The attachment is 25MB.', { alphanumeric: true })).toBe('482910');
  });

  test('capital words are not codes without a code word, or in a text all in capitals', () => {
    expect(findCode('Welcome to ACME Rockets, Sam!', { alphanumeric: true })).toBeNull();
    expect(findCode('YOUR CODE IS READY. PLEASE SIGN IN.', { alphanumeric: true })).toBeNull();
    expect(findCode('Your verification code: NOTE that it expires soon', { alphanumeric: true })).toBeNull();
  });

  // extraction-3
  test('keeps dashed codes with letters whole', () => {
    expect(findCode('Your code: 1234-ABCD', { alphanumeric: true })).toBe('1234-ABCD');
    expect(findCode('Your code: ABCD-1234', { alphanumeric: true })).toBe('ABCD-1234');
    expect(findCode('Your code: ABC-123', { alphanumeric: true })).toBe('ABC-123');
    expect(findCode('Your code: 123-ABC', { alphanumeric: true })).toBe('123-ABC');
    expect(findCode('Your code: ABC-DEF', { alphanumeric: true })).toBe('ABC-DEF');
    expect(findCode('Recovery code: AB12-CD34-EF56', { alphanumeric: true })).toBe('AB12-CD34-EF56');
    expect(findCode('Your code: XK4-912', { alphanumeric: true })).toBe('XK4-912');
    expect(findCode('GitHub device code: 4F2A-9BC1', { alphanumeric: true })).toBe('4F2A-9BC1');
    // Without the option such a code is never cut down to its digits.
    expect(findCode('Your code: 1234-ABCD')).toBeNull();
    expect(findCode('Your code: XK4-912')).toBeNull();
  });

  test('a short prefix or a label before a dash is not part of the code', () => {
    expect(findCode('G-482910 is your Google verification code.')).toBe('482910');
    expect(findCode('FB-48291 is your Facebook confirmation code')).toBe('48291');
    expect(findCode('G-482910 is your Google verification code.', { alphanumeric: true })).toBe('482910');
    expect(findCode('FB-48291 is your Facebook confirmation code', { alphanumeric: true })).toBe('48291');
    expect(findCode('Your OTP-482910 expires soon')).toBe('482910');
  });

  test('a label or a short prefix before a dashed code with letters is not part of it, nor a label after it', () => {
    const letters = { alphanumeric: true };
    expect(findCode('Your verification code is OTP-K7QX9P', letters)).toBe('K7QX9P');
    expect(findCode('Your verification code is OTP-K7QX9P')).toBe('K7QX9P');
    expect(findCode('Your code: PIN-AB12CD', letters)).toBe('AB12CD');
    expect(findCode('Your code: KEY-AB12CD', letters)).toBe('AB12CD');
    expect(findCode('Your sign-in code: SMS-K7QX9P', letters)).toBe('K7QX9P');
    expect(findCode('Your code: FB-K7QX9P', letters)).toBe('K7QX9P');
    expect(findCode('Your code: G-K7QX9P', letters)).toBe('K7QX9P');
    expect(findCode('Your code: OTP-KQXMPT', letters)).toBe('KQXMPT');
    expect(findCode('Your code: K7QX9P-OTP', letters)).toBe('K7QX9P');
    expect(findCode('Your code: CODE-1234-ABCD', letters)).toBe('1234-ABCD');
  });

  test('a word glued to a code in capitals by a dash is not part of it; next to groups in lower case it stays', () => {
    const letters = { alphanumeric: true };
    expect(findCode('Your code: K7QX9P-valid for 10 minutes', letters)).toBe('K7QX9P');
    expect(findCode('Your code: K7QX9P-Valid', letters)).toBe('K7QX9P');
    expect(findCode('Code K7QX9P-expires in 10 minutes', letters)).toBe('K7QX9P');
    expect(findCode('Your code: K7QX-9PZW-valid', letters)).toBe('K7QX-9PZW');
    expect(findCode('Your code: K7QX9P\u2013valid', letters)).toBe('K7QX9P');
    expect(findCode('Your code: Acme-K7QX9P', letters)).toBe('K7QX9P');
    expect(findCode('Your code: Expires-K7QX9P', letters)).toBe('K7QX9P');
    expect(findCode('Your verification code: K7QX9P-valid')).toBe('K7QX9P');
    // In lower case, a word can't be told from a group of the code.
    expect(findCode('Your code: k7qx9p-abcd', letters)).toBe('k7qx9p-abcd');
    expect(findCode('Use code: x7k2-pq9m', letters)).toBe('x7k2-pq9m');
  });

  test('a dashed code with letters is read whole, however many groups it has, and never as a part of it', () => {
    const recovery = 'Your recovery code: 4F2A-9BC1-77DE-0A1B-C3D4';
    expect(findCode(recovery, { alphanumeric: true })).toBeNull();
    expect(findCode(recovery, { alphanumeric: true, length: 20 })).toBe('4F2A-9BC1-77DE-0A1B-C3D4');
    const activation = 'Your activation code: K7QX9-AB3DE-12F45-FG7IJ-67K90';
    expect(findCode(activation, { alphanumeric: true })).toBeNull();
    expect(findCode(activation, { alphanumeric: true, length: 20 })).toBeNull();
    expect(findCode(activation, { alphanumeric: true, length: 25 })).toBe('K7QX9-AB3DE-12F45-FG7IJ-67K90');
    const six = 'Your code: AB12-CD34-EF56-GH78-JK90-LM12';
    expect(findCode(six, { alphanumeric: true })).toBeNull();
    expect(findCode(six, { alphanumeric: true, length: 24 })).toBe('AB12-CD34-EF56-GH78-JK90-LM12');
    // Past 8 groups it is no code at all, whatever length is asked for.
    expect(findCode('Your code: AB12-CD34-EF56-GH78-JK90-LM12-NP34-QR56-ST78', { alphanumeric: true, length: { min: 4, max: 64 } })).toBeNull();
    // Stays fast on long runs of dashed groups.
    const started = performance.now();
    findCode(`Code: ${'AB-'.repeat(60_000)}K7QX9P`, { alphanumeric: true });
    findCode(`Code: ${'ABCDEFGHIJKLMNOP-'.repeat(10_000)}`, { alphanumeric: true, length: 64 });
    expect(performance.now() - started).toBeLessThan(1500);
  });

  test('looking for a code word in a capital word changes nothing for what is found after it', () => {
    // "SECURITY" and "PASSWORD" are code words: checking them must leave no trace on the next scans.
    expect(findCode('Code: KQXMPT\n\nNever share it with anyone. ACME SECURITY', { alphanumeric: true })).toBe('KQXMPT');
    expect(findCode('Your code is 482910')).toBe('482910');
    expect(findCode('Your code: KQXMPT. Do not share this PASSWORD.', { alphanumeric: true })).toBe('KQXMPT');
    expect(findCode('Code: 482910')).toBe('482910');
    expect(findCode('OTP 4821')).toBe('4821');
    expect(findCode({ subject: 'ACCOUNT VERIFICATION', text: 'Steam Guard code: FKGHC' }, { alphanumeric: true })).toBe('FKGHC');
    expect(findCode('Code: 482910')).toBe('482910');
  });

  // extraction-15
  test('a pattern is tried on the text as written, then on the normalized text', () => {
    const sms = '【Acme】验证码：AB12CD，5分钟内有效';
    expect(findCode(sms, { pattern: /验证码：(\w+)/ })).toBe('AB12CD');
    expect(findCode(sms, { pattern: /验证码:(\w+)/ })).toBe('AB12CD');
    expect(findCode('رمز الدخول: ٤٨٢٩١٠', { pattern: /رمز الدخول: ([٠-٩]+)/ })).toBe('٤٨٢٩١٠');
    expect(findCode('رمز الدخول: ٤٨٢٩١٠', { pattern: /رمز الدخول: (\d+)/ })).toBe('482910');
    expect(findCode('ｺｰﾄﾞ:482910', { pattern: /ｺｰﾄﾞ:(\d+)/ })).toBe('482910');
    expect(findCode('Acme™ PIN 48-AB', { pattern: /Acme™ PIN (\S+)/ })).toBe('48-AB');
  });
});

test.describe('links', () => {
  const html = `
    <a href="https://acme.example/?utm=1"><img src="https://acme.example/logo.png" alt="Acme"></a>
    <p>Confirm your address to activate your account:</p>
    <a href="https://email.acme.example/c/eJx1j8EOgyAMQL8F&amp;amp=1&amp;sig=Zm9vYmFyYmF6cXV4" style="background:#0a0">Verify my email</a>
    <p>Or paste this link: https://acme.example/verify?token=abc123def456ghi789.</p>
    <a href="https://twitter.com/acme">Twitter</a>
    <a href="https://acme.example/unsubscribe?id=5">Unsubscribe</a>
    <a href="mailto:help@acme.example">Email us</a>`;

  test('extracts links with their text and decodes entities', () => {
    const links = extractLinks({ html });
    expect(links.map((l) => l.url)).toEqual([
      'https://acme.example/?utm=1',
      'https://email.acme.example/c/eJx1j8EOgyAMQL8F&amp=1&sig=Zm9vYmFyYmF6cXV4',
      'https://twitter.com/acme',
      'https://acme.example/unsubscribe?id=5',
      'https://acme.example/verify?token=abc123def456ghi789',
    ]);
    expect(links[0]?.text).toBe('Acme');
    expect(links[1]?.text).toBe('Verify my email');
  });

  test('picks the verification link, not the logo, social or unsubscribe links', () => {
    expect(findLink({ html })).toBe('https://email.acme.example/c/eJx1j8EOgyAMQL8F&amp=1&sig=Zm9vYmFyYmF6cXV4');
  });

  test('match and host pick a specific link', () => {
    const links = extractLinks({ html });
    expect(findLink(links, { match: 'token=' })).toBe('https://acme.example/verify?token=abc123def456ghi789');
    expect(findLink(links, { match: /unsubscribe/ })).toBe('https://acme.example/unsubscribe?id=5');
    expect(findLink(links, { host: 'twitter.com' })).toBe('https://twitter.com/acme');
    expect(findLink(links, { host: 'nowhere.example' })).toBeNull();
  });

  test('trims punctuation and keeps balanced brackets in text links', () => {
    const links = extractLinks({
      text: 'See (https://acme.example/a_(b)_c) and https://acme.example/reset?t=1, then https://acme.example/x).',
    });
    expect(links.map((l) => l.url)).toEqual([
      'https://acme.example/a_(b)_c',
      'https://acme.example/reset?t=1',
      'https://acme.example/x',
    ]);
  });

  test('a ">" inside a quoted value of a link keeps its address and its text, so { match } on the text finds it', () => {
    const tracked =
      `<a title="Opens > new tab" href="${sendgrid('AbCdEf123')}">Verify my email</a> ` +
      `<a href="${sendgrid('ZzYy99')}"><img src="logo.png" alt="Acme"></a>`;
    expect(extractLinks({ html: tracked })).toEqual([
      { url: sendgrid('AbCdEf123'), text: 'Verify my email' },
      { url: sendgrid('ZzYy99'), text: 'Acme', image: true },
    ]);
    expect(findLink({ html: tracked }, { match: 'Verify my email' })).toBe(sendgrid('AbCdEf123'));
  });

  test('a single link is the answer even without keywords', () => {
    expect(findLink('Go here: https://app.example/m/9f8e7d')).toBe('https://app.example/m/9f8e7d');
    expect(pickLink(extractLinks({ text: 'Go here: https://app.example/m/9f8e7d' }))).toEqual({ url: 'https://app.example/m/9f8e7d', text: '' });
  });

  test('magic sign-in links win over help links', () => {
    const links = extractLinks({
      html: '<a href="https://app.example/help">Help center</a><a href="https://app.example/auth/magic?t=Zx81kq2LmPq9">Sign in to App</a>',
    });
    expect(findLink(links)).toBe('https://app.example/auth/magic?t=Zx81kq2LmPq9');
  });

  test('no links gives null', () => {
    expect(findLink({ html: '<p>No links here</p>', text: 'none' })).toBeNull();
    expect(findLink('<p>Confirm: <a href="https://app.example/verify?t=1">here</a></p>')).toBe('https://app.example/verify?t=1');
  });
});

test.describe('links: picking the right one', () => {
  const logo = `<a href="${sendgrid('AAAA')}"><img src="https://cdn.acme.example/logo.png" alt="Acme"></a>`;

  // extraction-17
  test('with click tracking, the button wins over the logo, "Get started" and "Open in browser"', () => {
    expect(findLink(`${logo}<p>Please confirm your email.</p><a href="${sendgrid('BBBB')}">Click here</a>`)).toBe(sendgrid('BBBB'));
    expect(findLink(`<a href="${sendgrid('AAAA')}">Get started</a><p>Thanks for signing up.</p><a href="${sendgrid('BBBB')}">Confirm email</a>`)).toBe(
      sendgrid('BBBB'),
    );
    const mailgun = (id: string) => `https://email.mg.acme.example/c/eJwNyz${id}EOwiAQAN_C2YgUsUBCYrwYD_Ufq1trlFLLkfj7s3Ni5`;
    expect(findLink(`<a href="${mailgun('AAAA')}">Open in browser</a><p>Thanks for signing up.</p><a href="${mailgun('BBBB')}">Confirm</a>`)).toBe(
      mailgun('BBBB'),
    );
  });

  test('password, approval and invitation buttons win behind a click tracker', () => {
    const buttons = [
      'Reset password',
      'Set new password',
      'Change password',
      'Create new password',
      'Choose a new password',
      'Update password',
      'Yes, it was me',
      'Authorize device',
      'View invitation',
    ];
    const wrong = buttons.filter((button) => findLink(`${logo}<p>Hi Sam,</p><a href="${sendgrid('BBBB')}">${button}</a>`) !== sendgrid('BBBB'));
    expect(wrong).toEqual([]);
  });

  test('password buttons win without click tracking too', () => {
    for (const button of ['Set new password', 'Change password']) {
      const email = `<a href="https://acme.example/">Acme</a><p>Reset your password.</p><a href="https://acme.example/u/7f3a9c">${button}</a><a href="https://acme.example/privacy">Privacy</a>`;
      expect(findLink(email), button).toBe('https://acme.example/u/7f3a9c');
      expect(findLink(`<p>Reset your password.</p><a href="https://acme.example/u/7f3a9c">${button}</a>`), button).toBe('https://acme.example/u/7f3a9c');
    }
  });

  test('marks a link that shows only an image, and a text link to the same address replaces it', () => {
    expect(extractLinks({ html: `${logo}<a href="${sendgrid('BBBB')}">Click here</a>` })).toEqual([
      { url: sendgrid('AAAA'), text: 'Acme', image: true },
      { url: sendgrid('BBBB'), text: 'Click here' },
    ]);
    const same = '<a href="https://acme.example/v/9f8e"><img src="https://acme.example/logo.png" alt="Acme"></a><a href="https://acme.example/v/9f8e">Verify my email</a>';
    expect(extractLinks({ html: same })).toEqual([{ url: 'https://acme.example/v/9f8e', text: 'Verify my email' }]);
  });

  // extraction-18
  test('Mailchimp opt-in and tracked links are judged by their text', () => {
    const optIn = 'https://acme.us21.list-manage.com/subscribe/confirm?u=1a2b3c4d5e6f7a8b9c0d1e2f3&id=4f5e6d7c8b&e=0a1b2c3d4e';
    const tracked = 'https://acme.us21.list-manage.com/track/click?u=1a2b3c4d5e6f7a8b9c0d1e2f3&id=bb22&e=0a1b2c3d4e';
    const unsubscribe = 'https://acme.us21.list-manage.com/unsubscribe?u=1a2b3c4d5e6f7a8b9c0d1e2f3&id=4f5e6d7c8b';
    const attr = (url: string) => url.replace(/&/g, '&amp;');
    expect(findLink(`<p>Please confirm your subscription.</p><a href="${attr(optIn)}">Yes, subscribe me to this list.</a>`)).toBe(optIn);
    expect(findLink(`<p>Welcome to Acme!</p><a href="${attr(tracked)}">Verify my email</a><a href="${attr(unsubscribe)}">Unsubscribe</a>`)).toBe(tracked);
    expect(findLink(`<p>Welcome to Acme!</p><a href="${attr(tracked)}">Verify my email</a>`)).toBe(tracked);
    // Mailchimp's own unsubscribe and profile pages are still footer links, even when only their address says so.
    expect(findLink(`<p>Hi Sam,</p><a href="${attr(unsubscribe)}">Click here</a>`)).toBeNull();
    const profile = 'https://acme.us21.list-manage.com/profile?u=1a2b3c4d5e6f7a8b9c0d1e2f3&id=4f5e6d7c8b&e=0a1b2c3d4e';
    expect(findLink(`<p>Hi Sam,</p><a href="${attr(profile)}">Click here</a>`)).toBeNull();
  });

  // extraction-19
  test('"Confirm your subscription" is the button, not a footer link', () => {
    const tracker = 'https://click.convertkit-mail2.com/v8u2q9x0/x8kq2/aHR0cHM6Ly9hY21lLmV4YW1wbGUvY29uZmlybQ==';
    const button = `<a href="${tracker}">Confirm your subscription</a>`;
    expect(findLink(`<a href="https://acme.example/"><img src="https://acme.example/logo.png" alt="Acme"></a><p>Thanks for signing up!</p>${button}`)).toBe(tracker);
    expect(findLink(`<p>Thanks for signing up!</p>${button}`)).toBe(tracker);
    // A lone footer link is still not "the" link.
    expect(findLink('<p>Thanks!</p><a href="https://acme.example/account/emails">Manage your subscription</a>')).toBeNull();
  });

  test('a lone social link is not "the" link, by its text or by its address', () => {
    expect(findLink('<p>Thanks for joining!</p><a href="https://acme.example/follow">Instagram</a>')).toBeNull();
    expect(findLink('<p>Thanks for joining!</p><a href="https://www.linkedin.com/company/acme">Follow us</a>')).toBeNull();
  });

  test('a lone link to a picture file is not "the" link', () => {
    expect(findLink('<p>Our new look:</p><a href="https://cdn.acme.example/spring-banner.jpg">See the banner</a>')).toBeNull();
  });

  test('a link that shows only a picture counts less than a link with words', () => {
    const logo = '<a href="https://acme.example/home"><img src="https://acme.example/logo.png" alt="Acme"></a>';
    expect(findLink(`${logo}<p>Welcome aboard.</p><a href="https://app.acme.example/dashboard">Your dashboard</a>`)).toBe('https://app.acme.example/dashboard');
  });

  test('"Get started" wins over a plain link', () => {
    expect(findLink('<a href="https://acme.example/">Acme</a><p>Welcome!</p><a href="https://app.acme.example/welcome">Get started</a>')).toBe(
      'https://app.acme.example/welcome',
    );
  });

  test('an address that says what it is wins over a plain link, whatever its text', () => {
    expect(findLink('<a href="https://acme.example/">Acme</a><p>Please confirm your email.</p><a href="https://acme.example/confirm/9f8e7d">this link</a>')).toBe(
      'https://acme.example/confirm/9f8e7d',
    );
  });

  test('a link with a long token of its own wins over a plain link; the tokens of a click tracker count for nothing', () => {
    const own = 'https://app.acme.example/w?key=Zx81kq2LmPq9AbCdEf';
    expect(findLink(`<a href="https://acme.example/">Acme</a><p>Hi Sam,</p><a href="${own}">Your workspace</a>`)).toBe(own);
    // Every link through one tracker has a long token: that token says nothing about the link.
    const tracked = (token: string) => `https://click.acme-mail.example/ls/click?upn=${token}`;
    const email = `<a href="${tracked('Kq8Zr3Yp1WbN5OtPa7Xc')}">Acme</a><a href="${tracked('Lm2Nq9Rt4Vw6Yz8Ab1Cd')}">Our blog</a><a href="${own}">Your workspace</a>`;
    expect(findLink(email)).toBe(own);
  });

  // extraction-20
  test('a quoted value that holds a ">" and then a "<" stays in its tag', () => {
    // As Chromium reads it.
    expect(htmlToText('<p title="a>b<c">Your code is 482913</p>')).toBe('Your code is 482913');
  });

  test('a comment in a template hides no end of it, and opens no template', () => {
    // As Chromium reads them.
    expect(htmlToText('<template>a<!-- </template> -->b</template><p>Your code is 482913</p>')).toBe('Your code is 482913');
    expect(htmlToText('<template><!-- <template> --><template>a</template>b</template><p>Your code is 482913</p>')).toBe('Your code is 482913');
  });

  test('a link that holds only a tag whose name starts with "img" is not an image link', () => {
    expect(extractLinks({ html: '<a href="https://acme.example/verify?t=1"><img-logo></img-logo></a>' })).toEqual([{ url: 'https://acme.example/verify?t=1', text: '' }]);
    expect(extractLinks({ html: '<a href="https://acme.example/verify?t=2"><imgx src="logo.png"></a>' })).toEqual([{ url: 'https://acme.example/verify?t=2', text: '' }]);
  });

  test('skips links inside HTML comments and scripts', () => {
    const commented =
      '<p>Confirm your email:</p><!-- <a href="https://staging.acme.example/verify?token=OLD-STAGING-TOKEN-0000">Verify my email</a> -->' +
      '<a href="https://acme.example/verify?token=REAL-TOKEN-1234">Verify my email</a>';
    expect(findLink(commented)).toBe('https://acme.example/verify?token=REAL-TOKEN-1234');
    expect(extractLinks({ html: commented }).map((l) => l.url)).toEqual(['https://acme.example/verify?token=REAL-TOKEN-1234']);
    const scripted =
      '<head><style>a{}</style><title>x</title></head><body><script>var u="<a href=\\"https://evil.example/verify?token=xxxxxxxxxxxxxxxxxxxx\\">Verify</a>";</script>' +
      '<a href="https://acme.example/verify?token=REAL">Verify</a></body>';
    expect(extractLinks({ html: scripted }).map((l) => l.url)).toEqual(['https://acme.example/verify?token=REAL']);
    // Mail apps run no scripts, so they show what is in <noscript>: it counts.
    const noScript = '<body><noscript><p>Your verification code is 482913.</p><a href="https://acme.example/verify?token=NOJS">Verify my email</a></noscript></body>';
    expect(findLink(noScript)).toBe('https://acme.example/verify?token=NOJS');
    expect(findCode(emailSources(noScript, 'Verify'))).toBe('482913');
    expect(htmlToText(noScript)).toContain('Your verification code is 482913.');
  });

  // extraction-21
  test('a plain-text string with a link in angle brackets is not read as HTML', () => {
    const text = 'Confirm your account: <https://app.example/verify?token=abc123>';
    expect(findLink(text)).toBe('https://app.example/verify?token=abc123');
    expect(findLink({ text })).toBe('https://app.example/verify?token=abc123');
  });

  test('a plain-text string with an address or a code in angle brackets is read as text; one with an HTML tag as HTML', () => {
    const contact = 'Questions? Write to <help@acme.example>. Your sign-in link: https://bit.ly/3xYz9Q';
    expect(findLink(contact)).toBe('https://bit.ly/3xYz9Q');
    expect(extractLinks(contact).map((l) => l.url)).toEqual(['https://bit.ly/3xYz9Q']);
    expect(findCode('Your sign-in code is <K7QX9P>.', { alphanumeric: true })).toBe('K7QX9P');
    expect(findCode('Welcome to Acme!\n\n 731905 \n\nSee you soon.\nAcme <no-reply@acme.example>')).toBe('731905');
    // A real tag still makes it HTML, in any letter case, Outlook's <o:p> included.
    expect(findLink('<P>Confirm: <A HREF="https://app.example/verify?t=9">Verify</A></P>')).toBe('https://app.example/verify?t=9');
    expect(extractLinks('<o:p>Hi</o:p> <a href="https://app.example/verify?t=8">Verify</a>').map((l) => l.text)).toEqual(['Verify']);
    expect(findCode('<div>Your code is <b>482913</b></div>')).toBe('482913');
    expect(findCode('<!-- 111111 -->Your code is 222333')).toBe('222333');
  });

  test('the link helpers take a whole email, subject included, and read only its body', () => {
    const subject = 'Verify at https://wrong.example/verify';
    const text = 'Hi! Verify: https://app.example/verify?t=1';
    expect(findLink({ subject, text, html: null })).toBe('https://app.example/verify?t=1');
    expect(extractLinks({ subject, text, html: null }).map((l) => l.url)).toEqual(['https://app.example/verify?t=1']);
  });

  // extraction-22
  test('a link in text ends at CJK, Arabic and Hindi punctuation and letters', () => {
    const url = 'https://a.example/v/abc123';
    const texts = [
      `请点击链接完成验证：${url}，有效期10分钟`,
      `認証はこちら：${url}。`,
      `ログインURL：${url}（24時間有効）`,
      `رابط التحقق: ${url}، شكرا`,
      `सत्यापन लिंक: ${url}। धन्यवाद`,
      `인증 링크: ${url}입니다`,
    ];
    expect(texts.filter((text) => findLink({ text }) !== url)).toEqual([]);
  });

  test('a link in right-to-left text ends at the invisible marks that set the direction, before or after a full stop', () => {
    const url = 'https://a.example/v/abc123';
    const texts = [
      `رابط التحقق: ${url}\u200f`, // right-to-left mark
      `رابط التحقق: ${url}\u200f.`,
      `رابط التحقق: ${url}.\u200f`,
      `קישור לאימות: ${url}\u200e.`, // left-to-right mark
      `رابط التحقق: ${url}\u061c،`, // Arabic letter mark
      `رابط التحقق: \u2068${url}\u2069 شكرا`, // first-strong isolate
      `لینک تأیید: \u2066${url}.\u2069`, // left-to-right isolate, a full stop inside
      `رابط التحقق: \u202a${url}\u202c`, // left-to-right embedding
      `رابط التحقق: \u202d${url}\u202c.`, // left-to-right override
      `Verify: ${url}\ufeff`,
      `Verify: ${url}\u2063`,
    ];
    expect(texts.filter((text) => findLink({ text }) !== url)).toEqual([]);
    // Links written without https:// too, and in the words of an HTML part.
    expect(findLink({ text: 'رمز الدخول: bit.ly/3xYz9Q\u200f.' })).toBe('https://bit.ly/3xYz9Q');
    expect(extractLinks({ html: `<p>رابط التحقق: ${url}\u200f.</p>` }).map((link) => link.url)).toEqual([url]);
  });

  // extraction-23
  test('keeps "_", "~" and "*" at the end of a link in text', () => {
    expect(findLink({ text: 'Acme: sign in with https://app.example/m/Xy9_Qw3-Lk_' })).toBe('https://app.example/m/Xy9_Qw3-Lk_');
    const devise = 'https://app.example/users/confirmation?confirmation_token=yW9kzqk2Jx7_Ab3TdE_';
    expect(findLink({ text: `Confirm: ${devise}` })).toBe(devise);
    expect(extractLinks({ text: 'See https://app.example/t/abc* and https://app.example/t/abc~' }).map((l) => l.url)).toEqual([
      'https://app.example/t/abc*',
      'https://app.example/t/abc~',
    ]);
    // The anchor and the text part give one address, not a cut copy.
    expect(extractLinks({ html: `<a href="${devise}">Confirm my account</a>`, text: `Confirm: ${devise}` }).map((l) => l.url)).toEqual([devise]);
    // Sentence punctuation after a link still goes.
    expect(findLink({ text: 'Sign in here: https://app.example/m/Xy9_Qw3.' })).toBe('https://app.example/m/Xy9_Qw3');
  });

  // extraction-24
  test('reads Markdown links in text parts', () => {
    const url = 'http://myapp.test/email/verify/1/4f1d2c3b?expires=1766400000&signature=8a7b9c';
    const text = `If you're having trouble, paste this: [${url}](${url})`;
    expect(findLink({ text }, { match: 'signature' })).toBe(url);
    expect(extractLinks({ text })).toEqual([{ url, text: '' }]);
    const laravel =
      `Please click the button below to verify your email address.\n\nVerify Email Address: ${url}\n\n` +
      `If you're having trouble clicking the "Verify Email Address" button, copy and paste the URL below\ninto your web browser: [${url}](${url})`;
    expect(findLink({ text: laravel })).toBe(url);
    expect(extractLinks({ text: laravel }).map((l) => l.url)).toEqual([url]);
    expect(extractLinks({ text: 'Please [verify your email](https://app.example/verify?t=abc) today.' })).toEqual([
      { url: 'https://app.example/verify?t=abc', text: 'verify your email' },
    ]);
  });

  test("with { host }, a picture link whose random token holds a footer word by chance is still given when nothing else is on that host", () => {
    const html =
      '<p>Welcome to Acme!</p><a href="https://cdn.acme.example/i/Qw8Rt2Yp-9HelpZx4Kd7Lm3Nb"><img src="https://cdn.acme.example/logo.png" alt=""></a>' +
      '<a href="https://acme.example/help">Help</a>';
    expect(findLink({ html }, { host: 'cdn.acme.example' })).toBe('https://cdn.acme.example/i/Qw8Rt2Yp-9HelpZx4Kd7Lm3Nb');
    // A real footer link on that host is still never given.
    expect(findLink({ html: '<a href="https://cdn.acme.example/help"><img src="https://cdn.acme.example/h.png" alt=""></a>' }, { host: 'cdn.acme.example' })).toBeNull();
  });

  test("a tracker's random token says nothing about the link, also when it holds a link word by chance", () => {
    const tracked = (token: string): string => `https://u1234567.ct.sendgrid.net/ls/click?upn=u001.${token}`;
    // "…WbN5-OtPa7…" holds "otp": that doesn't make "Continue" a sign-in link.
    const chance = tracked('kq8Zr3Yp1WbN5-OtPa7XcVd2Lm9QeT4');
    const verify = tracked('Hs4Kd8Jf2Lq7Wm3Np6Rt9Vx1Zb5CgY8');
    expect(findLink(`<a href="${chance}">Continue</a><p>Confirm your address:</p><a href="${verify}">Verify my email</a>`)).toBe(verify);
    // "…Rt5HeLp9…" holds "help": that doesn't make the button a footer link.
    const help = tracked('Rt5HeLp9Qw2Zx7Cv4Bn1Mk8Lj3Gf6Ds');
    expect(findLink(`<a href="${help}">Confirm my account</a><a href="${tracked('Pq2Wx7Rt4Yz9Bn3Mk8Lj5Hg6Fd1Sa0Qw')}">Get started</a>`)).toBe(help);
    // What an address says stays: an address written out in it, parameter names and path words.
    const ses = (to: string, token: string): string =>
      `https://abc123.r.us-east-1.awstrack.me/L0/${encodeURIComponent(to)}/1/010001902f6a7b8c-1a2b3c4d-5e6f-000000/${token}=387`;
    const toVerify = ses('https://app.example/verify?t=xYz123AbC456dEf789', 'Hs4Kd8Jf2Lq7Wm3Np6Rt9Vx1Zb5CgY8');
    expect(findLink(`<a href="${ses('https://app.example/blog/news', 'Pq2Wx7Rt4Yz9Bn3Mk8Lj5Hg6Fd1Sa0Qw')}">Read more</a><a href="${toVerify}">Continue</a>`)).toBe(toVerify);
    const withToken = 'https://app.example/b?token=Hs4Kd8Jf2Lq7Wm3Np6Rt9Vx1Zb5CgY8';
    expect(findLink(`<a href="https://app.example/a">Open</a><a href="${withToken}">Open</a>`)).toBe(withToken);
    const step = 'https://app.example/account-verification-step2/Xk4';
    expect(findLink(`<a href="https://app.example/news">Open</a><a href="${step}">Open</a>`)).toBe(step);
    const camel = 'https://app.example/Identity/Account/ResetPasswordConfirmation';
    expect(findLink(`<a href="https://app.example/Identity/Account/Manage">Open</a><a href="${camel}">Open</a>`)).toBe(camel);
  });

  // extraction-25
  test('an address shortened with "…" or "..." for display is not a link', () => {
    const tracker = sendgrid('AAAA');
    const ellipsis = `<a href="${tracker}">Verify email</a><p>Or paste this link: <a href="${tracker}">https://app.example/verify?token=8f2c9a1e…</a></p>`;
    expect(findLink(ellipsis, { host: 'app.example' })).toBeNull();
    expect(extractLinks({ html: ellipsis }).map((l) => l.url)).toEqual([tracker]);
    expect(findLink(ellipsis)).toBe(tracker);
    const dots = `<a href="${tracker}">Verify email</a><p>Or paste: <a href="${tracker}">https://app.example/verify?token=8f2c9a1e...</a></p>`;
    expect(findLink(dots, { host: 'app.example' })).toBeNull();
    expect(extractLinks({ text: 'Open https://app.example/verify?token=8f2c9a1e… to verify' })).toEqual([]);
  });

  // extraction-26
  test('host may have a port or a scheme', () => {
    const local = '<a href="http://localhost:3000/verify?token=abc">Verify</a>';
    for (const host of ['localhost:3000', 'http://localhost:3000', 'localhost', 'http://localhost:3000/verify', 'LOCALHOST:3000']) {
      expect(findLink(local, { host }), host).toBe('http://localhost:3000/verify?token=abc');
    }
    expect(findLink(local, { host: 'localhost:4000' })).toBeNull();
    const app = '<a href="https://app.example/verify?t=1">Verify</a>';
    expect(findLink(app, { host: 'https://app.example' })).toBe('https://app.example/verify?t=1');
    expect(findLink(app, { host: 'app.example:443' })).toBe('https://app.example/verify?t=1');
    // Whole host names only: "pp.example" is not "app.example".
    expect(findLink(app, { host: 'pp.example' })).toBeNull();
  });

  // extraction-27
  test('with host, a footer link is not returned as a fallback', () => {
    const firebase =
      '<a href="https://acme-app.firebaseapp.com/__/auth/action?mode=verifyEmail&amp;oobCode=AbC123xyz&amp;apiKey=k">Verify email</a>' +
      '<a href="https://mail.acme.example/unsubscribe?u=42">Unsubscribe</a><a href="https://mail.acme.example/privacy">Privacy</a>';
    expect(findLink(firebase, { host: 'mail.acme.example' })).toBeNull();
    expect(findLink(firebase)).toBe('https://acme-app.firebaseapp.com/__/auth/action?mode=verifyEmail&oobCode=AbC123xyz&apiKey=k');
    expect(findLink(firebase, { host: 'mail.acme.example', match: 'unsubscribe' })).toBe('https://mail.acme.example/unsubscribe?u=42');
  });

  test('with { host }, the name of that host makes none of its links a footer or social link', () => {
    const ticket = 'Acme support: your ticket 4821 has a reply. Read it at https://support.acme.example/t/4821';
    expect(findLink({ text: ticket }, { host: 'support.acme.example' })).toBe('https://support.acme.example/t/4821');
    expect(findLink({ text: 'Reset it: https://help.acme.example/reset?t=Zx81kq2LmPq9AbCdEf' }, { host: 'help.acme.example' })).toBe(
      'https://help.acme.example/reset?t=Zx81kq2LmPq9AbCdEf',
    );
    const invite =
      '<a href="https://github.com/acme/rockets/invitations">Accept invitation</a><a href="https://github.com/acme">View acme</a>';
    expect(findLink(invite, { host: 'github.com' })).toBe('https://github.com/acme/rockets/invitations');
    // github.com's own name makes none of its links a social link: the one whose text says "Open"
    // wins over the plain one before it. Without { host }, both are social links, so neither is "the" link.
    const pull = '<a href="https://github.com/acme">acme</a><a href="https://github.com/acme/app/pull/12">Open the pull request</a>';
    expect(findLink(pull, { host: 'github.com' })).toBe('https://github.com/acme/app/pull/12');
    expect(findLink(pull)).toBeNull();
    // A subdomain in front of the host named still says what a link is: help.acme.example is a help page.
    const two = '<a href="https://help.acme.example/article/9">Read more</a><a href="https://app.acme.example/welcome">Open the app</a>';
    expect(findLink(two, { host: 'acme.example' })).toBe('https://app.acme.example/welcome');
    // A footer word in the path still makes a footer link, which { host } alone never picks.
    expect(findLink('<a href="https://app.acme.example/terms/accept?id=9">Terms</a>', { host: 'app.acme.example' })).toBeNull();
    // The link that says what it is wins over the home page, though "support" is a footer word.
    const reply = '<a href="https://support.acme.example/">Acme</a><a href="https://support.acme.example/t/4821">Continue to your ticket</a>';
    expect(findLink(reply, { host: 'support.acme.example' })).toBe('https://support.acme.example/t/4821');
    // A link that shows only a picture is still picked when it is the only one on that host.
    const button = '<a href="https://support.acme.example/t/4821"><img src="https://cdn.acme.example/open.png" alt=""></a>';
    expect(findLink(button, { host: 'support.acme.example' })).toBe('https://support.acme.example/t/4821');
  });

  test("when { host } alone picks none of the links on that host, the errors say they look like footer links", () => {
    const html = '<a href="https://app.acme.example/terms/accept?id=9">Terms</a><a href="https://news.example/today">News</a>';
    const email = new Email({ id: 'e2', to: 'acme7x.t', subject: 'Terms', text: '', html: `<p>Hi</p>${html}` }, { namespace: 'acme7x' });
    let message = '';
    try {
      email.getLink({ host: 'app.acme.example' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(
      /\nIts link on app\.acme\.example looks like a footer link \(unsubscribe, help, terms and such\), which \{ host \} alone never picks: pass \{ match: "part of the link or its text" \} to pick one\.$/,
    );
    expect(email.linkMissReason({ host: 'app.acme.example' })).toBe(
      'no matching link in it: its link on app.acme.example looks like a footer link (unsubscribe, help, terms and such), which { host } alone never picks: pass { match } to pick one',
    );
    // With two such links, and with no link on the host, the message says so.
    const both = new Email(
      { id: 'e3', to: 'acme7x.t', subject: 'Terms', text: '', html: `<p>Hi</p>${html}<a href="https://app.acme.example/privacy">Privacy</a>` },
      { namespace: 'acme7x' },
    );
    expect(both.linkMissReason({ host: 'app.acme.example' })).toContain('its 2 links on app.acme.example look like footer links');
    expect(email.linkMissReason({ host: 'other.example' })).toBe('no matching link in it: it has no link on other.example (2 others)');
    expect(email.getLink({ host: 'app.acme.example', match: 'terms' })).toBe('https://app.acme.example/terms/accept?id=9');
  });

  // extraction-28
  test('finds links written without http(s):// in text messages', () => {
    expect(findLink({ text: 'Acme: tap to sign in acme.app/m/Zx81kq' })).toBe('https://acme.app/m/Zx81kq');
    expect(findLink({ text: 'Your Acme login link: www.acme.app/m/Zx81kq' })).toBe('https://www.acme.app/m/Zx81kq');
    expect(findLink({ text: 'Verify your number: bit.ly/3xYz9Q' })).toBe('https://bit.ly/3xYz9Q');
    expect(findLink('Verify your number: bit.ly/3xYz9Q')).toBe('https://bit.ly/3xYz9Q');
    // A domain without a path, an email address or a file name is no link.
    expect(extractLinks({ text: 'Questions? Visit acme.example or write to help@acme.example. See report.pdf' })).toEqual([]);
    // Codes in such a link are not codes.
    expect(findCode('Tap acme.app/m/482910 to sign in')).toBeNull();
  });

  test("link shorteners' endings, and any ending after www., count in text messages", () => {
    const links = (text: string): string[] => extractLinks({ text }).map((link) => link.url);
    expect(links('Your login link: dub.sh/x7Kp2Q')).toEqual(['https://dub.sh/x7Kp2Q']);
    expect(links('Verify: rb.gy/abc12x')).toEqual(['https://rb.gy/abc12x']);
    expect(links('Reset: nyti.ms/3xYz9Q')).toEqual(['https://nyti.ms/3xYz9Q']);
    expect(links('Docs: aka.ms/abc123')).toEqual(['https://aka.ms/abc123']);
    expect(links('Form: forms.gle/abc123XYZ')).toEqual(['https://forms.gle/abc123XYZ']);
    expect(links('Open www.notion.so/login/x7Kp')).toEqual(['https://www.notion.so/login/x7Kp']);
    expect(links('Go to www.acme.fyi/m/x')).toEqual(['https://www.acme.fyi/m/x']);
    expect(links('Visit www.example.museum/m/x')).toEqual(['https://www.example.museum/m/x']);
    expect(links('Sign in at www.acme.example')).toEqual(['https://www.acme.example']);
    // Without "www.", an ending that isn't a common one stays text: a file name, or a bare word with a dot.
    expect(links('See report.pdf/x and v1.2/beta, or notes.txt')).toEqual([]);
    // A number inside such a link is not the code.
    expect(findCode('Tap dub.sh/482910 to sign in')).toBeNull();
    expect(findCode('Your code is 551230. Details: rb.gy/482910')).toBe('551230');
  });

  // extraction-29
  test('the partial flag (a message that was probably cut) stops the guesses', () => {
    const links = extractLinks({ html: '<a href="https://acme.example/">Acme</a><p>Hi Sam, please confirm your email address.</p>' });
    expect(pickLink(links)?.url).toBe('https://acme.example/');
    expect(pickLink(links, { partial: true })).toBeNull();
    expect(pickLink(links, { host: 'acme.example' })?.url).toBe('https://acme.example/');
    expect(pickLink(links, { host: 'acme.example', partial: true })).toBeNull();
    expect(pickLink(links, { match: 'acme', partial: true })?.url).toBe('https://acme.example/');
    const whole = extractLinks({
      html: '<a href="https://acme.example/">Acme</a><a href="https://acme.example/verify?token=9f8e7d6c5b4a3928170">Verify my email</a>',
    });
    expect(pickLink(whole, { partial: true })?.url).toBe('https://acme.example/verify?token=9f8e7d6c5b4a3928170');
    // Either is enough: a button that says what it is behind a tracker, or an address that says it.
    const tracked = 'https://t.acme-mail.example/c/Kq8Zr3Yp1WbN5OtPa7Xc';
    expect(pickLink(extractLinks({ html: `<a href="https://acme.example/">Acme</a><a href="${tracked}">Verify my email</a>` }), { partial: true })?.url).toBe(tracked);
    const telling = 'https://acme.example/confirm/9f8e7d';
    expect(pickLink(extractLinks({ html: `<a href="https://acme.example/">Acme</a><a href="${telling}">this link</a>` }), { partial: true })?.url).toBe(telling);
    // With { host }, the name of that host says nothing: every link on auth.acme.example has "auth" in it.
    const onAuth = (href: string): ReturnType<typeof extractLinks> => extractLinks({ html: `<a href="${href}">Continue</a>` });
    expect(pickLink(onAuth('https://auth.acme.example/continue?step=2'), { host: 'auth.acme.example', partial: true })).toBeNull();
    expect(pickLink(onAuth('https://auth.acme.example/verify?step=2'), { host: 'auth.acme.example', partial: true })?.url).toBe(
      'https://auth.acme.example/verify?step=2',
    );
  });

  test('an email cut before its button does not give the logo link', () => {
    // QuickInbox keeps only the start of a very long HTML part, and cuts before an unfinished tag.
    const css = '.btn{display:inline-block;padding:12px 24px;border-radius:4px;background:#3555d6;color:#fff}\n'.repeat(150);
    const paragraph =
      '<p style="color:#333;font-family:Helvetica,Arial,sans-serif;font-size:16px;line-height:24px;margin:0 0 12px">' +
      'Thanks for joining Acme. We are excited to have you on board and cannot wait to show you around.</p>';
    const full =
      `<!doctype html><html><head><style>${css}</style></head><body><table>` +
      '<tr><td><a href="https://acme.example/?utm_source=email">Acme</a></td></tr>' +
      `<tr><td><p>Hi Sam, please confirm your email address.</p></td></tr><tr><td>${paragraph.repeat(30)}</td></tr>` +
      '<tr><td><a class="btn" href="https://acme.example/verify?token=9f8e7d6c5b4a3928170">Verify my email</a></td></tr>' +
      '</table></body></html>';
    let stored = full.slice(0, STORED_PART_LIMIT);
    if (stored.lastIndexOf('<') > stored.lastIndexOf('>')) stored = stored.slice(0, stored.lastIndexOf('<'));
    expect(stored).not.toContain('/verify?');
    // The email as this package reads it: cut, so its one link left (the logo) is not guessed.
    const email = new Email({ id: 'e1', to: 'acme7x.t', subject: 'Confirm your email', text: '', html: stored }, { namespace: 'acme7x' });
    expect(email.truncated).toBe(true);
    expect(email.link).toBeNull();
    expect(pickLink(extractLinks({ html: stored }), { partial: true })).toBeNull();
    // Without the cut flag, the one link would be the answer.
    expect(findLink({ html: stored })).toBe('https://acme.example/?utm_source=email');
    expect(findLink({ html: full })).toBe('https://acme.example/verify?token=9f8e7d6c5b4a3928170');
  });

  // extraction-32
  test('Turkish capital İ does not shift link texts', () => {
    const intro = 'MERHABA DEĞERLİ MÜŞTERİMİZ, HESABINIZI ETKİNLEŞTİRMEK İÇİN AŞAĞIDAKİ BAĞLANTIYI KULLANIN. İYİ GÜNLER DİLERİZ. '.repeat(2);
    const turkish = `<p>${intro}</p><a href="https://acme.example/verify?token=abc">Hesabımı doğrula</a> <a href="https://acme.example/help">Yardım</a>`;
    expect(extractLinks({ html: turkish })).toEqual([
      { url: 'https://acme.example/verify?token=abc', text: 'Hesabımı doğrula' },
      { url: 'https://acme.example/help', text: 'Yardım' },
    ]);
    expect(findLink(turkish)).toBe('https://acme.example/verify?token=abc');
  });
});

test.describe('htmlToText', () => {
  test('drops head, styles, scripts and comments and keeps the words', () => {
    const text = htmlToText(OTP_HTML);
    expect(text).toContain('Confirm your email');
    expect(text).toContain('482910');
    expect(text).not.toContain('font-size');
    expect(text).not.toContain('preheader');
    expect(text).not.toContain('Your code');
  });

  test('decodes named and numeric entities', () => {
    expect(htmlToText('<p>C&oacute;digo &amp; caf&#233; &#x2713; &nbsp;ok&hellip;</p>')).toBe('Código & café ✓ ok…');
  });

  test('every named reference of HTML is read as browsers read it, in its exact letter case', () => {
    expect(htmlToText('<p>a &notin; b &centerdot; c &timesbar; d &parallel; e</p>')).toBe('a ∉ b · c ⨱ d ∥ e');
    expect(htmlToText('<p>&rArr; &rarr; &Lt; &lt; &Prime; &prime; &TRADE; &fjlig; &CounterClockwiseContourIntegral;</p>')).toBe('⇒ → ≪ < ″ ′ ™ fj ∳');
    // A name in another letter case is no reference, as in browsers.
    expect(htmlToText('<p>&NBSP; &Nbsp; &Amp; &EURO;</p>')).toBe('&NBSP; &Nbsp; &Amp; &EURO;');
    // A legacy name at the start of a longer name counts only when the longer one is no reference.
    expect(htmlToText('<p>&notinva; &notinvaX; &notit; &ltdot; &ltx;</p>')).toBe('∉ ¬invaX; ¬it; ⋖ <x;');
  });

  test('names of the base object are no entities: they stay as written, as in browsers', () => {
    expect(htmlToText('<p>Hi &constructor; there &toString; &valueOf; &hasOwnProperty;</p>')).toBe('Hi &constructor; there &toString; &valueOf; &hasOwnProperty;');
    expect(extractLinks('<a href="https://app.example/v?a=1&constructor;b=2">Verify</a>')).toEqual([
      { url: 'https://app.example/v?a=1&constructor;b=2', text: 'Verify' },
    ]);
  });

  test('in text, the names browsers read without ";" are read the same way, the longest that fits', () => {
    expect(htmlToText('<p>Your verification code:&nbsp482910</p>')).toBe('Your verification code: 482910');
    expect(findCode({ html: '<p>Your verification code:&nbsp482910</p>' })).toBe('482910');
    expect(htmlToText('<p>&copy2026 Acme &AMP &auml &timesx &notit; R&D AT&T</p>')).toBe('©2026 Acme & ä ×x ¬it; R&D AT&T');
    // Numbers too: a number without ";" ends where its digits do.
    expect(htmlToText('<p>It&#39s &#x41g &#38 &#128 &#x110000x</p>')).toBe("It's Ag & € \ufffdx");
    // In an address or a picture's text, a name followed by "=", a letter or a digit is kept as it is.
    expect(extractLinks('<a href="https://app.example/v?a=1&copy=2">Verify</a>')[0]?.url).toBe('https://app.example/v?a=1&copy=2');
    expect(extractLinks('<a href="https://app.example/v?a=1&copy=2&amp&notit=3&ampb=4&lt">Verify</a>')[0]?.url).toBe(
      'https://app.example/v?a=1&copy=2&&notit=3&ampb=4<',
    );
    expect(extractLinks('<a href="https://x.example/p"><img src="p.png" alt="Tom &amp Jerry &copy2026 &notit"></a>')).toEqual([
      { url: 'https://x.example/p', text: 'Tom & Jerry &copy2026 &notit', image: true },
    ]);
  });

  test('a style tag that never closes only loses the tag', () => {
    expect(htmlToText('<style>body{}<p>Code 1234</p>')).toBe('body{}\nCode 1234');
  });

  test('a ">" inside a quoted value belongs to the tag, as browsers read it; a quote never closed ends at the next ">"', () => {
    expect(htmlToText('<p><img src="x.png" alt="Step 1 > Step 2"> Your code is 482910</p>')).toBe('Your code is 482910');
    expect(htmlToText("<p title='a > b'>Hi</p>")).toBe('Hi');
    expect(findCode({ html: '<p><img src="x.png" alt="Step 1 > Step 2"> Your code is 482910</p>' })).toBe('482910');
    expect(htmlToText('<p data-x="never closed>Hello</p>')).toBe('Hello');
    // Never slow, however the quotes are set.
    const started = performance.now();
    htmlToText(`<a b="${'x'.repeat(500_000)}`);
    htmlToText('<a b="'.repeat(150_000));
    htmlToText(`<a b="${'<p>x</p>'.repeat(100_000)}`);
    extractLinks({ html: '<a b="'.repeat(150_000) });
    expect(performance.now() - started).toBeLessThan(3000);
    // A long tag full of quoted values with no ">" (HTML cut inside a tag) is read once too.
    const cutTag = `<p>Hi</p><a${' b="x"'.repeat(50_000)}`;
    const begun = performance.now();
    htmlToText(cutTag);
    findCode({ html: cutTag });
    extractLinks({ html: cutTag });
    expect(performance.now() - begun).toBeLessThan(1500);
  });

  test('a quote opens a value only right after "=", as browsers read it, so a stray quote swallows nothing', () => {
    const doubled =
      '<p>Your verification code:</p><table><tr><td align="center"">482910</td></tr></table><p class="note">It expires in 10 minutes.</p>';
    expect(htmlToText(doubled)).toBe('Your verification code:\n\n482910\n\nIt expires in 10 minutes.');
    expect(findCode({ html: doubled })).toBe('482910');
    const button =
      '<p>Confirm your email:</p><a href="https://app.example/verify?t=abc123"" style="color:#fff">Verify my email</a>' +
      '<p>Questions? <a href="https://app.example/help">Help</a></p>';
    expect(extractLinks({ html: button })).toEqual([
      { url: 'https://app.example/verify?t=abc123', text: 'Verify my email' },
      { url: 'https://app.example/help', text: 'Help' },
    ]);
    expect(findLink(button)).toBe('https://app.example/verify?t=abc123');
    expect(findLink(button, { match: 'Verify' })).toBe('https://app.example/verify?t=abc123');
    // After a value without quotes, a quote is part of that value, as browsers read it.
    expect(htmlToText('<td align=center">482910</td><p class="note">Expires soon.</p>')).toBe('482910\nExpires soon.');
    expect(extractLinks({ html: '<a href=https://app.example/verify?t=abc123" class="btn">Verify</a> <a href="https://app.example/help">Help</a>' })).toEqual([
      { url: 'https://app.example/verify?t=abc123"', text: 'Verify' },
      { url: 'https://app.example/help', text: 'Help' },
    ]);
    // An inch mark in a value, and an apostrophe in a value in single quotes.
    expect(htmlToText('<img alt="24\\" monitor" src="m.png"><p>Your code: 482910</p><p>Verify</p>')).toBe('Your code: 482910\n\nVerify');
    expect(htmlToText("<a title='it's here' href=x>Go</a> <b>now</b>")).toBe('Go now');
    // "=" with no name before it starts a name, as in browsers: its quote opens no value.
    expect(htmlToText('<p ="x>">after</p>')).toBe('">after');
    // A link's address and a picture's text are their own attributes, not words in another one's value.
    expect(extractLinks({ html: `<a title='see href="https://bad.example/x"' href="https://good.example/verify">Verify</a>` })).toEqual([
      { url: 'https://good.example/verify', text: 'Verify' },
    ]);
    expect(extractLinks({ html: `<a href="https://good.example/verify"><img title='say alt="Hi"' alt="Verify"></a>` })).toEqual([
      { url: 'https://good.example/verify', text: 'Verify', image: true },
    ]);
    expect(extractLinks({ html: '<a href="https://good.example/verify"><img alt=Verify src=x.png></a>' })).toEqual([
      { url: 'https://good.example/verify', text: 'Verify', image: true },
    ]);
  });

  // extraction-5 (and the cause of extraction-4)
  test('the line breaks and indentation of the HTML source are single spaces', () => {
    const wrapped =
      '<p>\n    Thanks for signing up for Acme. Enter the code below to confirm your email address. The code expires in\n    10 minutes.\n  </p>\n  <p>\n    482910\n  </p>';
    const text = htmlToText(wrapped);
    expect(text).toContain('expires in 10 minutes');
    expect(text).toBe('Thanks for signing up for Acme. Enter the code below to confirm your email address. The code expires in 10 minutes.\n\n482910');
    // <pre> keeps its lines, and <br> still breaks one.
    expect(htmlToText('<pre>Code:\n482910\nBye</pre>')).toBe('Code:\n482910\nBye');
    expect(htmlToText('<p>Line one<br>\n  line two</p>')).toBe('Line one\nline two');
  });

  // extraction-4
  test('finds codes split over pretty-printed cells, spans and boxes', () => {
    const cells = '<p>Your verification code</p><table><tr>\n  <td>4</td>\n  <td>8</td>\n  <td>2</td>\n  <td>9</td>\n  <td>1</td>\n  <td>0</td>\n</tr></table>';
    expect(htmlToText(cells)).toBe('Your verification code\n\n4 8 2 9 1 0');
    expect(findCode(htmlToText(cells))).toBe('482910');
    expect(findCode(emailSources(cells, 'Hi'))).toBe('482910');
    const twoCells = '<p>Your verification code</p><table><tr>\n<td>482</td>\n<td>910</td>\n</tr></table>';
    expect(findCode(htmlToText(twoCells))).toBe('482910');
    const spans = '<p>Your verification code: <span>482</span>\n<span>910</span></p>';
    expect(htmlToText(spans)).toBe('Your verification code: 482 910');
    expect(findCode(htmlToText(spans))).toBe('482910');
    expect(findCode(htmlToText(spans.replace(/[ \t\n\r\f]+/g, ' ')))).toBe('482910');
    const spanPerLine = '<p>Your verification code:</p><p>\n<span>4</span>\n<span>8</span>\n<span>2</span>\n<span>9</span>\n<span>1</span>\n<span>0</span>\n</p>';
    expect(findCode(htmlToText(spanPerLine))).toBe('482910');
    const boxes = ['4', '8', '2', '9', '1', '0'].map((digit) => `<div style="display:inline-block">${digit}</div>`).join('');
    expect(findCode(htmlToText(`<p>Your verification code:</p>${boxes}`))).toBe('482910');
    const oneCell = '<p>Your verification code</p>\n<table>\n  <tr>\n    <td>\n      482910\n    </td>\n  </tr>\n</table>';
    expect(findCode(htmlToText(oneCell))).toBe('482910');
  });

  test('one-digit boxes far from a code word are not a code', () => {
    expect(findCode(htmlToText('<p>Rate us</p><div>1</div><div>2</div><div>3</div><div>4</div><div>5</div>'))).toBeNull();
  });

  // extraction-14
  test('reads &#128; to &#159; as the Windows-1252 characters browsers show', () => {
    expect(htmlToText('<p>482&#150;910</p>')).toBe('482\u2013910');
    expect(htmlToText('Don&#146;t')).toBe('Don\u2019t');
    expect(htmlToText('&#128;5 &#147;hi&#148;')).toBe('\u20ac5 \u201chi\u201d');
  });

  // extraction-31
  test('an empty comment "<!-->" or "<!--->" ends right there', () => {
    expect(htmlToText('<p>Hi</p><!--><p>Your code is 482910</p><!-- footer --><p>Bye</p>')).toBe('Hi\n\nYour code is 482910\n\nBye');
    expect(htmlToText('<p>Hi</p><!---><p>Your code is 482910</p><!-- footer --><p>Bye</p>')).toBe('Hi\n\nYour code is 482910\n\nBye');
    expect(htmlToText('<p>Hi</p><!----><p>Your code is 482910</p><p>Bye</p>')).toBe('Hi\n\nYour code is 482910\n\nBye');
  });

  // extraction-32
  test('Turkish capital İ does not shift the parts it removes', () => {
    expect(htmlToText('<TITLE>İİİİ</TITLE><p>İİİİİİİİ</p><STYLE>p{}</STYLE><p>Kod: 4821</p>')).toBe('İİİİİİİİ\n\nKod: 4821');
  });

  test('"<" that starts no tag is text, as in browsers', () => {
    expect(htmlToText('<p>if a < b and c > d</p>')).toBe('if a < b and c > d');
  });

  // Each case below reads as Chromium's own HTML parser reads it (checked against it).
  test('a "<" inside a tag is part of it, as browsers read it', () => {
    const missingEnd = '<p>Confirm:</p><a href="https://x.example/verify?t=abc"<span>Verify my email</span></a>';
    expect(htmlToText(missingEnd)).toBe('Confirm:\nVerify my email');
    expect(extractLinks({ html: missingEnd })).toEqual([{ url: 'https://x.example/verify?t=abc', text: 'Verify my email' }]);
    expect(extractLinks({ html: '<a href=https://x.example/v?a<b>Verify</a>' })).toEqual([{ url: 'https://x.example/v?a<b', text: 'Verify' }]);
    // The tag holds the attribute's number: it is no code in the text.
    const attribute = '<p title="Code: 111222" data-x=a<b>Your code is 482913</p>';
    expect(htmlToText(attribute)).toBe('Your code is 482913');
    expect(findCode({ html: attribute })).toBe('482913');
    expect(extractLinks({ html: '<a href="https://x.example/logo"><img src=x alt=Acme<b></a>' })).toEqual([
      { url: 'https://x.example/logo', text: 'Acme<b', image: true },
    ]);
    expect(extractLinks({ html: '<a href="https://x.example/next" title="Step 1 > Step 2">Next</a>' })).toEqual([{ url: 'https://x.example/next', text: 'Next' }]);
  });

  test('a comment ends at "--!>" too, and a "<!--" inside a tag starts none', () => {
    expect(htmlToText('<!-- note --!><p>Your code is 482913</p>')).toBe('Your code is 482913');
    const inTitle = '<a title="<!--" href="https://x.example/a">Open</a><p>Code 482913</p><!-- -->';
    expect(htmlToText(inTitle)).toBe('Open\nCode 482913');
    expect(extractLinks({ html: inTitle })).toEqual([{ url: 'https://x.example/a', text: 'Open' }]);
  });

  test('"<?...>", "<!...>" and "</ ...>" end at their first ">", as browsers read them', () => {
    expect(htmlToText('<?xml version="1.0"?><!DOCTYPE html><p>Code 482913</p>')).toBe('Code 482913');
    const bogus = '<?y <a href="https://x.example/1">x</a>';
    expect(htmlToText(bogus)).toBe('x');
    expect(extractLinks({ html: bogus })).toEqual([]);
    expect(htmlToText('<p>A</p></ <b>x</b>>B')).toBe('A\nx>B');
  });

  test('script, style, textarea and the like hold text, not tags', () => {
    expect(htmlToText('<textarea><b>Code</b> &amp; 482913</textarea>')).toBe('<b>Code</b> & 482913');
    expect(htmlToText('<xmp><b>Code</b> &amp; 482913</xmp>')).toBe('<b>Code</b> &amp; 482913');
    expect(htmlToText('<p>Hi</p><plaintext><b>Code</b> 482913 &amp;')).toBe('Hi\n<b>Code</b> 482913 &amp;');
    expect(
      extractLinks({ html: '<iframe><a href="https://x.example/fallback">Open</a></iframe><a href="https://x.example/verify">Verify</a>' }),
    ).toEqual([{ url: 'https://x.example/verify', text: 'Verify' }]);
    // After "<!--", a "<script" makes the next "</script" part of the script; without one, it ends there.
    expect(htmlToText('<script><!--<script>a="</script>"--></script><p>Code 482913</p>')).toBe('Code 482913');
    expect(htmlToText('<script><!-- a="</script>"--></script><p>Code 482913</p>')).toBe('"-->\nCode 482913');
  });

  test('a tag whose name goes on with other characters is no element of that name, and ends at its first ">"', () => {
    expect(htmlToText('<style.x>Code 482913</style.x>')).toBe('Code 482913');
    expect(htmlToText('<style>p{}</style.x>Hidden</style><p>Code 482913</p>')).toBe('Code 482913');
    expect(htmlToText('<p.x="y>Your code is 482913</p.x><p title="z">Other</p>')).toBe('Your code is 482913\n\nOther');
    expect(extractLinks({ html: '<a.b href="https://x.example/dot">Dot</a.b> <a-b href="https://x.example/dash">Dash</a-b>' })).toEqual([]);
  });

  test('what browsers show from <head> is read, and a template holds templates', () => {
    const head = '<html><head><title>Sign in</title><style>p{}</style><meta charset="utf-8">Your code is 482913</head><body></body></html>';
    expect(htmlToText(head)).toBe('Your code is 482913');
    expect(extractLinks({ html: '<head><a href="https://x.example/head">Verify</a></head>' })).toEqual([{ url: 'https://x.example/head', text: 'Verify' }]);
    const shown = [{ url: 'https://x.example/shown', text: 'y' }];
    expect(extractLinks({ html: '<template><template></template><a href="https://x.example/hidden">x</a></template><a href="https://x.example/shown">y</a>' })).toEqual(shown);
    expect(extractLinks({ html: '<template><!-- </template> --><a href="https://x.example/hidden">x</a></template><a href="https://x.example/shown">y</a>' })).toEqual(shown);
  });

  test('the text of a link read up to its size keeps no piece of a tag', () => {
    const html = `<a href="https://x.example/verify">${'x'.repeat(3990)}<span class="long-class-name">Verify</span></a>`;
    expect(extractLinks({ html })).toEqual([{ url: 'https://x.example/verify', text: 'x'.repeat(3990) }]);
  });

  // extraction-16
  test('reads at most the first 1,000,000 characters', () => {
    const text = htmlToText(`<p>${'a '.repeat(500_000)}</p><p>THE END</p>`);
    expect(text).not.toContain('THE END');
    expect(text.length).toBeLessThanOrEqual(1_000_000);
  });

  test('stays fast on huge, broken HTML', () => {
    const evil =
      '<style>'.repeat(20_000) +
      '<a href="https://x.example/'.repeat(5_000) +
      '<!--'.repeat(1_000) +
      '9'.repeat(100_000) +
      ' code '.repeat(20_000);
    const started = Date.now();
    const text = htmlToText(evil);
    findCode(text);
    extractLinks({ html: evil, text });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  // extraction-16: each of these took seconds before (numbers in comments); now milliseconds.
  test('stays fast on long reports and on inputs that made regular expressions backtrack', () => {
    const timed = (run: () => unknown): number => {
      const started = performance.now();
      run();
      return performance.now() - started;
    };
    // 40,000 small numbers in one line of text, 276k characters: 11 s before.
    const table = Array.from({ length: 40_000 }, (_, i) => `row ${i % 97} `).join('');
    expect(timed(() => findCode(table))).toBeLessThan(1500);
    // A 2.5 MB HTML report (an email's .code took 8 s).
    const rows = Array.from(
      { length: 16_000 },
      (_, i) =>
        `<tr><td style="padding:4px 8px;border-bottom:1px solid #eee">Item ${i % 50}</td>` +
        `<td style="padding:4px 8px">${((i * 7) % 900) + 100}</td><td style="padding:4px 8px">${i % 12} units</td></tr>`,
    );
    const report = `<html><head><style>td{font-family:Arial}</style></head><body><h1>Your monthly report</h1><table>${rows.join('\n')}</table></body></html>`;
    expect(report.length).toBeGreaterThan(2_000_000);
    expect(timed(() => findCode(emailSources(report, 'Your December report')))).toBeLessThan(1500);
    expect(timed(() => extractLinks({ html: report }))).toBeLessThan(1500);
    // "<a" and 100,000 letters with no ">": 5 s before.
    expect(timed(() => htmlToText(`<a${'b'.repeat(100_000)}`))).toBeLessThan(500);
    // 40,000 times "<b " with no ">", read as a string: 2 s before.
    expect(timed(() => findLink('<b '.repeat(40_000)))).toBeLessThan(500);
    // 30,000 anchors and a single "</a>" at the end.
    expect(timed(() => extractLinks({ html: `${'<a href="https://x.example/p">'.repeat(30_000)}Verify</a>` }))).toBeLessThan(1500);
    // Many short numbers in a 200,000-character text (the most findCode reads of one source).
    expect(timed(() => findCode('1 2 3 '.repeat(40_000)))).toBeLessThan(1500);
  });
});

test.describe('helpers given what they read, or the wrong input', () => {
  /** The message of the error a call throws, which must be a QuickInboxError with code INVALID_ARGUMENT (never a TypeError). */
  const refused = (call: () => unknown): string => {
    let thrown: unknown;
    try {
      call();
    } catch (error) {
      thrown = error;
    }
    expect(isQuickInboxError(thrown), String(thrown)).toBe(true);
    expect((thrown as QuickInboxError).code).toBe('INVALID_ARGUMENT');
    return (thrown as QuickInboxError).message;
  };

  test('findCode reads an email given as { subject, html, text }, and HTML given as one string', () => {
    // A code in boxes, one digit to a cell, is a code only in the words of the HTML.
    const boxes = '<p>Your verification code:</p><table><tr><td>7</td><td>7</td><td>1</td><td>2</td><td>0</td><td>4</td></tr></table>';
    expect(findCode(boxes)).toBe('771204');
    expect(findCode({ html: boxes })).toBe('771204');
    expect(findCode({ subject: 'Your code: 556677', text: 'Welcome aboard', html: null })).toBe('556677');
    // The README's example.
    expect(findCode({ subject: 'Welcome', html: '<p>Your code: <b>771 204</b></p>' })).toBe('771204');
  });

  test('findCode reads the first 200,000 characters of a text and of the words in an HTML part: a code after them is not found', () => {
    const words = 'Thanks for joining Acme. ';
    expect(findCode(`${words.repeat(7_900)}Your code is 482910.`)).toBe('482910');
    expect(findCode(`${words.repeat(8_010)}Your code is 482910.`)).toBeNull();
    expect(findCode({ html: `<p>${words.repeat(7_900)}</p><p>Your code is 482910.</p>` })).toBe('482910');
    expect(findCode({ html: `<p>${words.repeat(8_010)}</p><p>Your code is 482910.</p>` })).toBeNull();
  });

  test('extractLinks reads the first 1,000,000 characters of HTML and 200,000 of text and of the words in the HTML, and keeps the first 500 links', () => {
    const verify = 'https://acme.example/verify?token=9f8e7d6c5b4a3928170';
    const words = 'Thanks for joining Acme. ';
    const urls = (input: { html?: string; text?: string }) => extractLinks(input).map((link) => link.url);
    // An address written out in a text part, or in the words of an HTML part.
    expect(urls({ text: `${words.repeat(7_900)}Verify: ${verify}` })).toEqual([verify]);
    expect(urls({ text: `${words.repeat(8_010)}Verify: ${verify}` })).toEqual([]);
    expect(urls({ html: `<p>${words.repeat(7_900)}</p><p>Verify: ${verify}</p>` })).toEqual([verify]);
    expect(urls({ html: `<p>${words.repeat(8_010)}</p><p>Verify: ${verify}</p>` })).toEqual([]);
    // A link of the HTML.
    expect(urls({ html: `<p>${'a '.repeat(499_000)}</p><a href="${verify}">Verify my email</a>` })).toEqual([verify]);
    expect(urls({ html: `<p>${'a '.repeat(500_000)}</p><a href="${verify}">Verify my email</a>` })).toEqual([]);
    // The first 500 links.
    const pages = Array.from({ length: 600 }, (_, i) => `<a href="https://acme.example/p/${i}">Page ${i}</a>`).join('');
    const links = urls({ html: `${pages}<a href="${verify}">Verify my email</a>` });
    expect(links).toHaveLength(500);
    expect(links.at(-1)).toBe('https://acme.example/p/499');
    expect(findLink({ html: `<a href="${verify}">Verify my email</a>${pages}` })).toBe(verify);
  });

  test('extractLinks takes one string too: HTML when it has a tag, else text', () => {
    expect(extractLinks('Track it at https://shop.example/t/42')).toEqual([{ url: 'https://shop.example/t/42', text: '' }]);
    expect(extractLinks('<a href="https://app.example/v">Verify</a>')).toEqual([{ url: 'https://app.example/v', text: 'Verify' }]);
  });

  test('wrong input or options fail with INVALID_ARGUMENT and say what was expected', () => {
    const read = 'findCode() takes the text or HTML as a string, or { subject, html, text }';
    expect(refused(() => findCode(null as never))).toBe(`${read}, got null.`);
    expect(refused(() => findCode(482913 as never))).toBe(`${read}, got number 482913.`);
    expect(refused(() => findCode([null] as never))).toBe('findCode() takes sources as { text, kind }, and one is null.');
    expect(refused(() => findCode([{ text: 5 }] as never))).toBe('The "text" of each source given to findCode() must be a string, and one has number 5.');
    expect(refused(() => findCode([{ text: 'Code 123456', kind: 'title' }] as never))).toContain(`must be 'subject' or 'body', and one has "title".`);
    expect(refused(() => findCode({ html: 5 } as never))).toBe('findCode() takes "html" as a string, got number 5.');
    expect(refused(() => findCode('Code 123456', 6 as never))).toBe('findCode() takes its options as an object, such as { length: 6 }, got number 6.');
    for (const length of [6.5, 0, -6, '6', null, [6, 8], { min: 0 }, { max: 7.5 }]) {
      expect(refused(() => findCode('Code 123456', { length: length as never }))).toMatch(/^"length" must be a whole number of characters/);
    }
    expect(refused(() => findCode('Code 123456', { length: { min: 9, max: 6 } }))).toContain('give the smaller number as "min"');
    expect(refused(() => findCode('Code 123456', { length: { min: 9 } }))).toBe(
      '"length" asks for codes of at least 9 characters, but without "max" a code has at most 8. Give "max" too, such as { min: 9, max: 9 } for codes of exactly 9.',
    );
    expect(refused(() => findCode('Code 123', { length: { max: 3 } }))).toContain('without "min" a code has at least 4');
    expect(refused(() => findCode('Code 123456', { pattern: 'Code (\\d+)' as never }))).toMatch(/^"pattern" must be a regular expression/);
    expect(refused(() => findCode('Code 123456', { alphanumeric: 'yes' as never }))).toBe('"alphanumeric" must be true or false, got "yes".');

    expect(refused(() => findLink(undefined as never))).toBe(
      'findLink() takes the HTML or text as a string, { html, text }, or links from extractLinks(), got undefined.',
    );
    expect(refused(() => findLink([{ href: 'https://app.example' }] as never))).toBe(
      'Each link given to findLink() needs its "url" as a string, and one has undefined.',
    );
    expect(refused(() => findLink([{ url: 'https://app.example/v', text: 5 }] as never))).toContain('"text" of each link');
    expect(refused(() => findLink('https://app.example/v', 'app.example' as never))).toBe(
      "findLink() takes its options as an object, such as { host: 'app.example' }, got a string.",
    );
    for (const host of ['', '  ', 'https://', 42]) {
      expect(refused(() => findLink('https://app.example/v', { host: host as never }))).toMatch(/^"host" must be a host name/);
    }
    expect(refused(() => findLink('https://app.example/v', { match: 5 as never }))).toContain('"match" must be a string or a regular expression');
    expect(refused(() => pickLink([], { host: 5 as never }))).toMatch(/^"host" must be a host name/);
    expect(refused(() => extractLinks(null as never))).toBe('extractLinks() takes the HTML or text as a string, or { html, text }, got null.');
    expect(refused(() => extractLinks({ text: 5 } as never))).toBe('extractLinks() takes "text" as a string, got number 5.');
    expect(refused(() => htmlToText(null as never))).toBe('htmlToText() takes the HTML as a string, got null.');
    expect(refused(() => htmlToText(5 as never))).toBe('htmlToText() takes the HTML as a string, got number 5.');
    // A long string is shown cut short.
    expect(refused(() => findCode('Code 123456', { pattern: 'x'.repeat(500) as never }))).toContain(`got "${'x'.repeat(40)}…".`);
  });

  test('options left out or null, links without text and a range with one end that fits all work', () => {
    expect(findCode('Your code is 482913', null as never)).toBe('482913');
    expect(findLink('<a href="https://app.example/verify">Verify</a>', null as never)).toBe('https://app.example/verify');
    expect(findLink([{ url: 'https://app.example/verify' } as never])).toBe('https://app.example/verify');
    expect(findCode('Your code is 123456789', { length: { min: 9 }, alphanumeric: true })).toBe('123456789');
    expect(findCode('Your code is 4829', { length: { max: 5 } })).toBe('4829');
    // With your own pattern, the length doesn't decide the code.
    expect(findCode('Ref 12', { pattern: /Ref (\d+)/, length: { min: 9 } })).toBe('12');
    expect(htmlToText('')).toBe('');
  });
});
