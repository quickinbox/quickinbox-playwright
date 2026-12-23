// A tiny stand-in for your own app: a signup form that emails a 6-digit code and a
// confirmation link, then checks them. Plain Node.js, no dependencies.
//
// A real app sends its emails through its own provider (SES, SendGrid, Postmark, SMTP...).
// This demo sends them through the QuickInbox Send API instead, so it runs with nothing
// but your QUICKINBOX_API_KEY. The tests don't care how the email was sent: they read
// it from the QuickInbox inbox, as they would read your app's real emails.
//
// It needs an API key for the whole team: a key limited to one namespace can't send email.
// It sends from your first active namespace on quickinbox.net, or from QUICKINBOX_NAMESPACE:
// the Send API refuses a namespace whose name looks official, with words like "security",
// "login" or "billing", so that one needs a plain name.
//
//   QUICKINBOX_API_KEY=qk_live_... node examples/signup-demo/server.mjs
//   then open http://127.0.0.1:3456
//
// It listens on this computer only, and sends only to addresses in your own namespaces.

import { createServer } from 'node:http';
import { randomBytes, randomInt } from 'node:crypto';

const PORT = Number(process.env.PORT || 3456);
const HOST = '127.0.0.1';
const BASE_URL = `http://${HOST}:${PORT}`;
const API = (process.env.QUICKINBOX_BASE_URL || 'https://quickinbox.net').replace(/\/+$/, '');
const API_KEY = (process.env.QUICKINBOX_API_KEY || '').trim();

/** Signups waiting for their code or link, by email address. */
const pending = new Map();
/** Confirmed accounts. */
const accounts = new Set();

if (!API_KEY) {
  console.error(
    'QUICKINBOX_API_KEY is not set. Make a free key at https://quickinbox.net/business-signup?utm_source=github&utm_medium=plugin',
  );
  process.exit(1);
}

async function api(method, path, body) {
  const response = await fetch(API + path, {
    method,
    headers: {
      accept: 'application/json',
      'x-api-key': API_KEY,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`QuickInbox answered ${response.status}: ${data.error || 'no details'}`);
  return data;
}

let namespaces;
/** Your active QuickInbox namespaces, read once. */
async function activeNamespaces() {
  if (!namespaces) {
    const answer = await api('GET', '/api/business/namespaces');
    namespaces = (answer.namespaces || []).filter((ns) => ns.status === 'active');
  }
  return namespaces;
}

/**
 * The demo's "From" address: a made-up address in your own namespace, `<namespace>.acme-app@<its domain>`
 * (the Send API takes a sender whose first part, before the dot, is one of your namespaces).
 */
async function senderAddress() {
  const active = await activeNamespaces();
  const wanted = (process.env.QUICKINBOX_NAMESPACE || '').trim().toLowerCase();
  const ns = wanted ? active.find((n) => n.prefix === wanted) : (active.find((n) => n.domain === 'quickinbox.net') ?? active[0]);
  if (!ns) throw new Error(wanted ? `No active namespace "${wanted}" on this key.` : 'This key has no active namespace.');
  return `${ns.prefix}.acme-app@${ns.domain}`;
}

/** True for an address in one of your namespaces, like `acme7x.anything@quickinbox.net`. */
async function isYourAddress(email) {
  const [local, domain] = email.split('@');
  const prefix = local.split('.')[0];
  return (await activeNamespaces()).some((ns) => ns.prefix === prefix && ns.domain === domain && local.length > prefix.length + 1);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function page(title, body, status = 200) {
  return {
    status,
    html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Acme</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 4rem auto; padding: 0 1rem; color: #1d2433; }
  label { display: block; margin: 1rem 0 0.25rem; font-weight: 600; }
  input { width: 100%; box-sizing: border-box; padding: 0.6rem; font: inherit; border: 1px solid #b8c0cc; border-radius: 6px; }
  button { margin-top: 1.25rem; padding: 0.6rem 1.2rem; font: inherit; color: #fff; background: #3555d6; border: 0; border-radius: 6px; cursor: pointer; }
  .error { color: #b42318; }
</style>
</head>
<body>
${body}
</body>
</html>`,
  };
}

function signupForm(error = '') {
  return page(
    'Create your account',
    `<h1>Create your Acme account</h1>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/signup">
  <label for="email">Email</label>
  <input id="email" name="email" type="email" autocomplete="email" required>
  <label for="password">Password</label>
  <input id="password" name="password" type="password" minlength="8" autocomplete="new-password" required>
  <button type="submit">Create account</button>
</form>`,
    error ? 400 : 200,
  );
}

function codeForm(email, error = '') {
  return page(
    'Check your email',
    `<h1>Check your email</h1>
<p>We sent a 6-digit code to <strong>${escapeHtml(email)}</strong>.</p>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/verify">
  <input type="hidden" name="email" value="${escapeHtml(email)}">
  <label for="code">Verification code</label>
  <input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" required>
  <button type="submit">Verify</button>
</form>`,
    error ? 400 : 200,
  );
}

/** The signup email, written like a real one: the code sits among other numbers. */
function signupEmail(email, code, link) {
  const text = [
    'Hi there,',
    '',
    'Thanks for signing up for Acme. Enter this code to confirm your email address:',
    '',
    `    ${code}`,
    '',
    'The code expires in 10 minutes.',
    `Or confirm with this link: ${link}`,
    '',
    "If you didn't sign up, you can ignore this email.",
    '',
    'Acme Inc. · 1200 Example Street, Suite 300 · Springfield, IL 62701',
    `Unsubscribe: ${BASE_URL}/unsubscribe`,
  ].join('\n');
  const html = `<!doctype html>
<html><body style="margin:0;background:#f4f6fb;font-family:Arial,sans-serif;color:#1d2433">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 12px">
<table role="presentation" width="480" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px">
<tr><td style="padding:28px 32px">
  <h1 style="font-size:20px;margin:0 0 16px">Confirm your email</h1>
  <p>Thanks for signing up for Acme. Enter this code to confirm your email address:</p>
  <p style="font-size:32px;letter-spacing:6px;font-weight:bold;margin:20px 0">${code}</p>
  <p>The code expires in 10 minutes.</p>
  <p><a href="${escapeHtml(link)}" style="display:inline-block;background:#3555d6;color:#ffffff;padding:12px 20px;border-radius:6px;text-decoration:none">Confirm my email</a></p>
  <p style="color:#5b6475;font-size:13px">If you didn't sign up for ${escapeHtml(email)}, you can ignore this email.</p>
</td></tr>
<tr><td style="padding:16px 32px;color:#8a93a6;font-size:12px">
  Acme Inc. · 1200 Example Street, Suite 300 · Springfield, IL 62701 ·
  <a href="${BASE_URL}/unsubscribe" style="color:#8a93a6">Unsubscribe</a>
</td></tr>
</table>
</td></tr></table>
</body></html>`;
  return { subject: 'Confirm your Acme account', text, html };
}

async function signup(form) {
  const email = String(form.get('email') || '').trim().toLowerCase();
  const password = String(form.get('password') || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return signupForm('Please enter a valid email address.');
  if (password.length < 8) return signupForm('The password needs at least 8 characters.');
  // A real app emails anyone who signs up. This demo uses your QuickInbox key, so it only
  // emails addresses in your own namespaces, never someone else's inbox.
  let yours;
  try {
    yours = await isYourAddress(email);
  } catch (error) {
    // Shown in the terminal too, so a failed test run says why no email came.
    console.error(`Could not read your QuickInbox namespaces: ${error.message}`);
    return page('Email not sent', `<h1>Email not sent</h1><p class="error" role="alert">${escapeHtml(error.message)}</p>`, 502);
  }
  if (!yours) {
    return signupForm('This demo only sends to addresses in your QuickInbox namespaces, like yournamespace.anything@quickinbox.net.');
  }
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const token = randomBytes(16).toString('hex');
  const link = `${BASE_URL}/confirm?email=${encodeURIComponent(email)}&token=${token}`;
  pending.set(email, { code, token, expiresAt: Date.now() + 10 * 60_000 });
  const message = signupEmail(email, code, link);
  try {
    await api('POST', '/api/business/mail/send', { from: await senderAddress(), to: email, ...message });
  } catch (error) {
    // Shown in the terminal too, so a failed test run says why no email came.
    console.error(`Could not send the signup email to ${email}: ${error.message}`);
    return page('Email not sent', `<h1>Email not sent</h1><p class="error" role="alert">${escapeHtml(error.message)}</p>`, 502);
  }
  return codeForm(email);
}

function confirmed(email, how) {
  pending.delete(email);
  accounts.add(email);
  return page(
    how === 'link' ? 'Email confirmed' : 'Welcome',
    `<h1>${how === 'link' ? 'Email confirmed' : 'Welcome to Acme'}</h1><p>Your account <strong>${escapeHtml(email)}</strong> is ready.</p>`,
  );
}

function verify(form) {
  const email = String(form.get('email') || '').trim().toLowerCase();
  const code = String(form.get('code') || '').replace(/\s+/g, '');
  const entry = pending.get(email);
  if (!entry || entry.expiresAt < Date.now()) return signupForm('That signup has expired. Please sign up again.');
  if (code !== entry.code) return codeForm(email, "That code isn't right. Check the email and try again.");
  return confirmed(email, 'code');
}

function confirmLink(url) {
  const email = String(url.searchParams.get('email') || '').toLowerCase();
  const entry = pending.get(email);
  if (!entry || entry.expiresAt < Date.now() || url.searchParams.get('token') !== entry.token) {
    return page('Link expired', '<h1>This link has expired</h1><p><a href="/">Sign up again</a></p>', 400);
  }
  return confirmed(email, 'link');
}

async function readForm(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 10_000) break;
  }
  return new URLSearchParams(body);
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url || '/', BASE_URL);
  let result;
  try {
    if (request.method === 'GET' && url.pathname === '/') result = signupForm();
    else if (request.method === 'POST' && url.pathname === '/signup') result = await signup(await readForm(request));
    else if (request.method === 'POST' && url.pathname === '/verify') result = verify(await readForm(request));
    else if (request.method === 'GET' && url.pathname === '/confirm') result = confirmLink(url);
    else if (request.method === 'GET' && url.pathname === '/unsubscribe') result = page('Unsubscribed', '<h1>Unsubscribed</h1>');
    else result = page('Not found', '<h1>Not found</h1>', 404);
  } catch (error) {
    result = page('Error', `<h1>Something went wrong</h1><p class="error">${escapeHtml(error.message)}</p>`, 500);
  }
  response.writeHead(result.status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  response.end(result.html);
});

server.listen(PORT, HOST, () => console.log(`Acme demo app on ${BASE_URL}`));
