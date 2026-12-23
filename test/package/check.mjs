// Packs the package as npm would publish it, installs the tarball in empty projects and
// checks that it works for its users:
//   - the tarball holds only dist/, src/ (for the source maps), README.md, LICENSE,
//     CHANGELOG.md and package.json
//   - its source maps hold no absolute path and point at files it has, its types import
//     only "@playwright/test", and they name how much of an email the helpers read
//   - ESM import and CommonJS require of both entry points
//   - TypeScript types, with "nodenext", "bundler" and the old "node10" module resolution,
//     in a CommonJS project, and in a nested install where Playwright's own packages are not
//     hoisted
//   - the fixtures in a real Playwright run, from an ES module and from a CommonJS test file,
//     with the oldest and the newest Playwright we support (against a small local stand-in
//     for the API: no key, no network): a failed wait reported at the test's own line, from
//     both (with Playwright 1.40, only in its file for the .mjs test, whose line numbers it
//     gets wrong on Node 22 and later), its step too, where Playwright lets a step say where
//     it is, and a wait in afterEach, from both, that ends before the test's own timeout, by
//     the time Playwright really gives it. The newest run is in a folder whose name holds a
//     space and brackets, as Dropbox names a team's folder.
//   - "@quickinbox/playwright/client" loads without Playwright installed
//
// Run with `npm run test:package` (after `npm run build`). `--keep` leaves the work folder,
// also when a check fails (without it, the folder is removed either way).
// `--out <folder>` copies the tarball there once every check passed, so a release publishes
// the very file that was checked.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The options are read first, so a mistyped one stops the check before it starts, not after.
let keep = false;
let out;
for (let i = 2; i < process.argv.length; i++) {
  const option = process.argv[i];
  if (option === '--keep') {
    keep = true;
  } else if (option === '--out') {
    out = process.argv[++i];
    if (!out || out.startsWith('-')) {
      console.error('--out needs a folder: npm run test:package -- --out <folder>');
      process.exit(1);
    }
  } else {
    console.error(`Unknown option ${JSON.stringify(option)}. The options are --keep and --out <folder>.`);
    process.exit(1);
  }
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const work = mkdtempSync(join(tmpdir(), 'quickinbox-pack-'));

// The checks run against a local stand-in, never with the QuickInbox settings of whoever runs them.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('QUICKINBOX_')));

function run(command, args, cwd, env = {}, shell = false) {
  return execFileSync(command, args, {
    cwd,
    env: { ...cleanEnv, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell,
  });
}

// Node and the tools run as scripts of this Node, with no shell in between, so a path with a
// space (as in a Windows user folder) stays one argument on every system.
const node = (args, cwd, env) => run(process.execPath, args, cwd, env);

// Under `npm run`, npm says where its own script is.
const npmCli = /npm-cli\.js$/.test(process.env.npm_execpath ?? '') ? process.env.npm_execpath : undefined;

function npm(args, cwd) {
  if (npmCli) return node([npmCli, ...args], cwd);
  if (process.platform !== 'win32') return run('npm', args, cwd);
  // npm.cmd needs a shell on Windows, which splits an argument at its spaces unless it is quoted.
  return run('npm.cmd', args.map((arg) => (/[\s&()^%!"]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg)), cwd, {}, true);
}

/** The installed file nearest to `dir`, as Node would find the package from there. */
function nearest(dir, ...parts) {
  for (let at = dir; ; at = dirname(at)) {
    const candidate = join(at, 'node_modules', ...parts);
    if (existsSync(candidate)) return candidate;
    if (dirname(at) === at) throw new Error(`${parts.join('/')} is not installed for ${dir}`);
  }
}

function step(title, body) {
  process.stdout.write(`- ${title} ... `);
  try {
    const note = body();
    console.log(note ? `ok (${note})` : 'ok');
  } catch (error) {
    console.log('FAILED');
    if (error.stdout) console.error(error.stdout);
    if (error.stderr) console.error(error.stderr);
    if (!error.stdout && !error.stderr) console.error(error);
    // A failed check removes its work folder too (it holds whole installs), unless --keep.
    if (keep) console.error(`Left the work folder at ${work}`);
    else rmSync(work, { recursive: true, force: true });
    process.exit(1);
  }
}

let tarball;
step('npm pack', () => {
  const [result] = JSON.parse(npm(['pack', '--json', '--pack-destination', work], root));
  tarball = join(work, result.filename);
  const unexpected = result.files
    .map((file) => file.path)
    .filter((path) => !/^(dist\/[\w.-]+|src\/[\w.-]+\.ts|README\.md|LICENSE|CHANGELOG\.md|package\.json)$/.test(path));
  if (unexpected.length) throw new Error(`Files that should not be published: ${unexpected.join(', ')}`);
  for (const needed of ['README.md', 'LICENSE', 'CHANGELOG.md', 'src/index.ts', 'dist/index.js', 'dist/index.cjs', 'dist/index.d.ts', 'dist/index.d.cts', 'dist/client.js', 'dist/client.cjs', 'dist/client.d.ts', 'dist/client.d.cts']) {
    if (!result.files.some((file) => file.path === needed)) throw new Error(`${needed} is missing from the tarball`);
  }
  return `${result.files.length} files, ${(result.size / 1000).toFixed(1)} kB`; // kB as npm counts it
});

function project(name, dependencies, { nested = false, cwd = work } = {}) {
  const dir = join(cwd, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, private: true, type: 'module' }, null, 2));
  const strategy = nested ? ['--install-strategy=nested'] : [];
  npm(['install', '--no-audit', '--no-fund', '--ignore-scripts', '--loglevel=error', ...strategy, tarball, ...dependencies], dir);
  return dir;
}

// A small stand-in for the QuickInbox API: one namespace, and one email for any address asked about.
const MOCK = `
import { createServer } from 'node:http';
export function startMock() {
  const now = () => Math.floor(Date.now() / 1000);
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json', date: new Date().toUTCString() }); res.end(JSON.stringify(body)); };
    if (req.headers['x-api-key'] !== 'qk_live_pack_check') return send(401, { error: 'Not signed in.' });
    if (url.pathname === '/api/business/namespaces') return send(200, { namespaces: [{ id: 1, prefix: 'pack1234', domain: 'quickinbox.net', status: 'active' }] });
    if (url.pathname === '/api/business/mail') {
      const to = url.searchParams.get('to') || '';
      return send(200, { total: 1, messages: [{ id: 'm-' + to, to, from: 'app@example.com', subject: 'Your code', receivedAt: now(), text: 'Your code is 654321.', links: [], hasHtml: false }] });
    }
    const one = url.pathname.match(/^\\/api\\/business\\/mail\\/(m-[^/]+)$/);
    if (one) {
      const to = decodeURIComponent(one[1]).slice(2);
      return send(200, { namespace: 'pack1234', message: { id: one[1], to, from: 'app@example.com', subject: 'Your code', text: 'Your code is 654321.', html: '', headers: [], receivedAt: now() } });
    }
    send(404, { error: 'Not found.' });
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({ server, url: 'http://127.0.0.1:' + server.address().port })));
}
`;

// A test that takes 3 s of its 8 s, then an afterEach wait. After the test body Playwright
// keeps its own count of the time left: the wait must end before Playwright's timeout, with
// the package's own message, which says whose time it was (PACK_CHECK_WHO: the hook's own on
// Playwright 1.43 and later, the test's before) and how much of it was left. That must be the
// time Playwright really gives the hook (PACK_CHECK_LEFT, in seconds: "least-most"), so a
// clock that reads too low, and cuts waits short, fails here too.
const afterEachCheck = (title) => `test.describe(${JSON.stringify(`${title}, in afterEach`)}, () => {
  test.afterEach(async ({ inbox }) => {
    const error = await inbox.waitForEmail({ subject: 'Never sent', timeout: 60_000 }).then(() => undefined, (e) => e);
    const said = error && /stopped early because (the test|the afterEach hook) itself had only ([\\d.]+) (s|ms) left/.exec(error.message);
    if (!said) {
      throw new Error('The wait in afterEach did not stop before the test timeout: ' + (error ? error.message : 'it found an email'));
    }
    if (said[1] !== process.env.PACK_CHECK_WHO) {
      throw new Error('The wait in afterEach named ' + said[1] + ' as the one whose time ran out, not ' + process.env.PACK_CHECK_WHO + ': ' + error.message);
    }
    const [least, most] = process.env.PACK_CHECK_LEFT.split('-').map(Number);
    const left = Number(said[2]) / (said[3] === 'ms' ? 1000 : 1);
    if (!(left >= least && left <= most)) {
      throw new Error('The wait in afterEach said the test had ' + left + ' s left, but Playwright gave the hook ' + least + ' to ' + most + ' s: ' + error.message);
    }
  });
  test(${JSON.stringify(title)}, async () => {
    await new Promise((done) => setTimeout(done, 3000));
  });
});`;

// Where Playwright reported each test's steps (the JSON report leaves that out).
const STEPS_REPORTER = `
const { writeFileSync } = require('node:fs');
module.exports = class StepsReporter {
  constructor(options) { this.outputFile = options.outputFile; this.tests = []; }
  printsToStdio() { return false; }
  onTestEnd(test, result) {
    const steps = [];
    const walk = (list) => { for (const step of list) { steps.push({ title: step.title, location: step.location }); walk(step.steps); } };
    walk(result.steps);
    this.tests.push({ title: test.title, steps });
  }
  onEnd() { writeFileSync(this.outputFile, JSON.stringify(this.tests, null, 2)); }
};
`;

const SPEC = `
import { test, expect, QuickInbox } from '@quickinbox/playwright';
import { startMock } from './mock.mjs';

let mock;
test.beforeAll(async () => { mock = await startMock(); });
test.afterAll(async () => { mock.server.close(); });
test.use({ quickinboxOptions: async ({ quickinboxOptions }, use) => use({ ...quickinboxOptions, apiKey: 'qk_live_pack_check', baseUrl: mock.url, pollInterval: 200 }) });

test('the inbox fixture gives an address and reads its code', async ({ inbox, quickinbox }) => {
  expect(inbox.address).toMatch(/^pack1234\\.the-inbox-fixture-gives-[a-z]{8}@quickinbox\\.net$/);
  expect(await inbox.waitForCode()).toBe('654321');
  expect(quickinbox).toBeInstanceOf(QuickInbox);
});

test('a wait that gets nothing fails at its own line', async ({ inbox }) => {
  await inbox.waitForEmail({ subject: 'Never sent', timeout: 600 }); // WAIT-LINE
});

${afterEachCheck('a wait in afterEach ends before the test timeout')}
`;

const specLine = SPEC.split('\n').findIndex((line) => line.includes('// WAIT-LINE')) + 1;

// The same fixtures from the CommonJS build, as a project without "type": "module" loads them.
const CJS_SPEC = `
const { test, expect, QuickInbox } = require('@quickinbox/playwright');

let mock;
test.beforeAll(async () => { mock = await (await import('./mock.mjs')).startMock(); });
test.afterAll(async () => { mock.server.close(); });
test.use({ quickinboxOptions: async ({ quickinboxOptions }, use) => use({ ...quickinboxOptions, apiKey: 'qk_live_pack_check', baseUrl: mock.url, pollInterval: 200 }) });

test('the CommonJS build reads a code in Playwright too', async ({ inbox, quickinbox }) => {
  expect(inbox.address).toMatch(/@quickinbox\\.net$/);
  expect(await inbox.waitForCode()).toBe('654321');
  expect(quickinbox).toBeInstanceOf(QuickInbox);
});

test('a wait from the CommonJS build fails at its own line', async ({ inbox }) => {
  await inbox.waitForEmail({ subject: 'Never sent', timeout: 600 }); // CJS-WAIT-LINE
});

${afterEachCheck('a wait in afterEach from the CommonJS build ends before the test timeout')}
`;

const cjsSpecLine = CJS_SPEC.split('\n').findIndex((line) => line.includes('// CJS-WAIT-LINE')) + 1;

function fixtureRun(name, playwrightVersion, { exactLocation, stepLocation, afterEachLeft, afterEachWho, folder }) {
  const dir = project(name, [`@playwright/test@${playwrightVersion}`], folder ? { cwd: join(work, folder) } : {});
  // A test file's full path, as Playwright may give it (with or without links resolved).
  const paths = (file) => [join(dir, file), realpathSync(join(dir, file))];
  writeFileSync(join(dir, 'mock.mjs'), MOCK);
  writeFileSync(join(dir, 'fixtures.spec.mjs'), SPEC);
  writeFileSync(join(dir, 'fixtures-cjs.spec.cjs'), CJS_SPEC);
  writeFileSync(join(dir, 'steps-reporter.cjs'), STEPS_REPORTER);
  // A short test timeout, so the afterEach check is quick on every Playwright version.
  writeFileSync(
    join(dir, 'playwright.config.mjs'),
    `export default { testMatch: /\\.spec\\.[cm]js$/, timeout: 8000, reporter: [['json', { outputFile: 'report.json' }], ['./steps-reporter.cjs', { outputFile: ${JSON.stringify(join(dir, 'steps.json'))} }]] };\n`,
  );
  try {
    node([nearest(dir, '@playwright', 'test', 'cli.js'), 'test'], dir, { CI: '1', PACK_CHECK_LEFT: afterEachLeft, PACK_CHECK_WHO: afterEachWho });
  } catch (error) {
    // Two tests fail on purpose, so the run ends with exit code 1.
    if (error.status !== 1) throw error;
  }
  const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
  const specs = report.suites.flatMap(function all(suite) {
    return [...(suite.specs ?? []), ...(suite.suites ?? []).flatMap(all)];
  });
  const result = (title) => {
    const spec = specs.find((s) => s.title === title);
    if (!spec) throw new Error(`No test "${title}" in the report: ${JSON.stringify(report.errors ?? [])}`);
    return spec.tests[0].results[0];
  };
  const passed = result('the inbox fixture gives an address and reads its code');
  if (passed.status !== 'passed') throw new Error(`The fixture test did not pass: ${JSON.stringify(passed.errors, null, 2)}`);
  const fromCjs = result('the CommonJS build reads a code in Playwright too');
  if (fromCjs.status !== 'passed') throw new Error(`The CommonJS fixture test did not pass: ${JSON.stringify(fromCjs.errors, null, 2)}`);
  for (const title of ['a wait in afterEach ends before the test timeout', 'a wait in afterEach from the CommonJS build ends before the test timeout']) {
    const afterEach = result(title);
    if (afterEach.status !== 'passed') throw new Error(`"${title}": the afterEach check failed: ${JSON.stringify(afterEach.errors, null, 2)}`);
  }
  const where = (title, file, line, exact) => {
    const failed = result(title);
    const error = failed.errors?.[0] ?? failed.error;
    if (failed.status !== 'failed' || !/No email/.test(error?.message ?? '') || !/Never sent/.test(error?.message ?? '')) {
      throw new Error(`The failing wait did not end with the expected message: ${JSON.stringify(failed, null, 2)}`);
    }
    const at = error.location;
    // Playwright itself reads a frame without a function's name wrongly in a folder whose name
    // holds " (" (it takes ".../Dropbox (" for the name), so there only the file's name is checked
    // for the error. The step's place, which this package works out, must be exact all the same.
    const inTest = at && (folder ? at.file.split(/[\\/]/).pop() === file : paths(file).includes(at.file));
    if (!inTest) {
      throw new Error(`The failed wait was reported at ${JSON.stringify(at)}, not in ${join(dir, file)}`);
    }
    if (exact && at.line !== line) {
      throw new Error(`The failed wait was reported at ${JSON.stringify(at)}, not at ${file}:${line}`);
    }
    return `${file}:${at.line}`;
  };
  // Playwright 1.40 reports wrong line numbers in .mjs test files on Node 22 and later (Node 20
  // gets them right), for its own expect() too, so with that version only the file is checked there.
  const esm = where('a wait that gets nothing fails at its own line', 'fixtures.spec.mjs', specLine, exactLocation);
  const cjs = where('a wait from the CommonJS build fails at its own line', 'fixtures-cjs.spec.cjs', cjsSpecLine, true);
  if (!stepLocation) return `Playwright ${playwrightVersion}, failed waits reported at ${esm} and ${cjs}`;
  // Playwright 1.48 and later let a step say where it is: each wait's step must be at the
  // test's own line, from both builds, never inside the package.
  const steps = JSON.parse(readFileSync(join(dir, 'steps.json'), 'utf8'));
  const ours = steps.flatMap((t) => t.steps.filter((s) => /^(Wait for |Check that no email)/.test(s.title)).map((s) => ({ test: t.title, ...s })));
  const inPackage = ours.filter((s) => !s.location || !/fixtures(-cjs)?\.spec\.[cm]js$/.test(s.location.file));
  if (inPackage.length) throw new Error(`Steps not reported in the test file: ${JSON.stringify(inPackage, null, 2)}`);
  const stepAt = (title, file, line) => {
    const step = ours.find((s) => s.test === title && s.title.startsWith('Wait for an email at '));
    if (!step || !paths(file).includes(step.location?.file) || step.location.line !== line) {
      throw new Error(`The step of the failed wait in "${title}" was reported at ${JSON.stringify(step?.location)}, not at ${file}:${line}`);
    }
  };
  stepAt('a wait that gets nothing fails at its own line', 'fixtures.spec.mjs', specLine);
  stepAt('a wait from the CommonJS build fails at its own line', 'fixtures-cjs.spec.cjs', cjsSpecLine);
  return `Playwright ${playwrightVersion}, failed waits and their steps reported at ${esm} and ${cjs}, ${ours.length} steps in the test files`;
}

const devVersion = (name) => String(pkg.devDependencies[name]).replace(/^[^\d]*/, '');
const minPlaywright = String(pkg.peerDependencies['@playwright/test']).replace(/^>=\s*/, '');
const typeDeps = [`@playwright/test@${devVersion('@playwright/test')}`, `typescript@${devVersion('typescript')}`, `@types/node@${devVersion('@types/node')}`];

let full;
step('install with Playwright and TypeScript', () => {
  full = project('full', typeDeps);
});

const installed = () => join(full, 'node_modules', '@quickinbox', 'playwright');

step('source maps hold no absolute path, and point at files of the package', () => {
  const dist = join(installed(), 'dist');
  const maps = readdirSync(dist).filter((file) => file.endsWith('.map'));
  if (maps.length === 0) throw new Error('No source maps in dist/');
  for (const name of maps) {
    const map = JSON.parse(readFileSync(join(dist, name), 'utf8'));
    const paths = [map.file, map.sourceRoot, ...(map.sources ?? [])].filter(Boolean);
    const absolute = paths.filter((path) => isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('file:'));
    if (absolute.length) throw new Error(`${name} holds absolute paths: ${absolute.join(', ')}`);
    (map.sources ?? []).forEach((source, i) => {
      // Stack traces show these paths: each must be a file the package has, or come with its content.
      if (!existsSync(join(dist, source)) && typeof map.sourcesContent?.[i] !== 'string') throw new Error(`${name}: source ${source} is not in the package`);
    });
  }
  return `${maps.length} maps`;
});

step('types import nothing but "@playwright/test" and their own files', () => {
  const dist = join(installed(), 'dist');
  const bad = [];
  for (const name of readdirSync(dist).filter((file) => /\.d\.c?ts$/.test(file))) {
    // Without comments: their examples import '@quickinbox/playwright', as users do.
    const text = readFileSync(join(dist, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const [, from] of text.matchAll(/(?:from|import\()\s*['"]([^'"]+)['"]/g)) {
      if (from !== '@playwright/test' && !/^\.\/[\w.-]+\.(c?js)$/.test(from)) bad.push(`${name}: ${from}`);
    }
  }
  if (bad.length) throw new Error(`Unexpected imports in the types: ${bad.join(', ')}`);
});

step('the types say how much of an email the helpers read', () => {
  // Users see the limits only where an editor shows them: on the declarations that ship.
  const dist = join(installed(), 'dist');
  const missing = [];
  for (const name of ['client.d.ts', 'client.d.cts']) {
    // The comments' lines joined, as an editor shows them.
    const text = readFileSync(join(dist, name), 'utf8').replace(/\s*\n\s*\*?\s*/g, ' ');
    for (const needed of [
      'at most 500 links, from the first 1,000,000 characters of HTML and the first 200,000 characters of text and of the words in the HTML',
      'the first 200,000 characters of each text and of the words in the HTML',
    ]) {
      if (!text.includes(needed)) missing.push(`${name}: "${needed}"`);
    }
  }
  if (missing.length) throw new Error(`The types don't name the limits: ${missing.join(', ')}`);
});

step('ESM import', () => {
  writeFileSync(
    join(full, 'esm.mjs'),
    `import { test, expect, QuickInbox, QuickInboxError, findCode, findLink, extractLinks } from '@quickinbox/playwright';
import * as client from '@quickinbox/playwright/client';
if (typeof test.extend !== 'function' || typeof expect !== 'function') throw new Error('test/expect missing');
if (client.QuickInbox !== QuickInbox) throw new Error('two copies of QuickInbox');
if (findCode('Your code is 123456') !== '123456') throw new Error('findCode');
if (findLink(extractLinks({ text: 'Go to https://a.example/verify?t=1' })) !== 'https://a.example/verify?t=1' || findLink('<a href="https://a.example/v?t=2">Verify</a>') !== 'https://a.example/v?t=2') throw new Error('findLink');
if (!(new QuickInboxError('x', { code: 'TIMEOUT' }) instanceof Error)) throw new Error('QuickInboxError');
console.log('ok');
`,
  );
  node(['esm.mjs'], full);
});

step('CommonJS require', () => {
  writeFileSync(
    join(full, 'cjs.cjs'),
    `const { test, QuickInbox, findCode } = require('@quickinbox/playwright');
const client = require('@quickinbox/playwright/client');
if (typeof test.extend !== 'function') throw new Error('test missing');
if (client.QuickInbox !== QuickInbox) throw new Error('two copies of QuickInbox');
if (findCode('Code: 482-913', { length: 6 }) !== '482913') throw new Error('findCode');
console.log('ok');
`,
  );
  node(['cjs.cjs'], full);
});

const TYPES = `import { defineConfig, mergeTests, test as base } from '@playwright/test';
import { test, expect, QuickInbox, type Email, type Inbox, type QuickInboxErrorCode, type QuickInboxTestOptions } from '@quickinbox/playwright';
import { QuickInbox as Client, isQuickInboxError } from '@quickinbox/playwright/client';

export const config = defineConfig<QuickInboxTestOptions>({ timeout: 120_000, use: { quickinboxOptions: { timeout: 90_000, namespace: 'acme' } } });

test.use({ quickinboxOptions: { timeout: 90_000 } });
test.use({ quickinboxOptions: async ({ quickinboxOptions }, use) => use({ ...quickinboxOptions, timeout: 120_000 }) });

const appTest = base.extend<{ appUrl: string }>({ appUrl: 'https://app.example' });
const both = mergeTests(test, appTest);
both('merged', async ({ inbox, appUrl }) => {
  const address: string = inbox.address + appUrl;
  expect(address).toContain('@');
});

test('types', async ({ page, inbox, quickinbox }) => {
  const box: Inbox = inbox;
  const code: string = await box.waitForCode({ subject: /code/i, timeout: 30_000 });
  const link: string = await inbox.waitForLink({ match: /verify/ });
  const email: Email = await inbox.waitForEmail({ from: 'app@example.com' });
  const html: string = email.html;
  await inbox.expectNoEmail({ subject: 'Reset', timeout: 5_000 });
  const other: Inbox = await quickinbox.createInbox({ label: 'second' });
  const totp: { code: string; expiresAt: Date } = await quickinbox.getTotpCode('JBSWY3DPEHPK3PXP');
  const client: Client = quickinbox;
  await page.fill('#code', code + link + html + other.address + totp.code + String(client));
  try { await inbox.waitForEmail(); } catch (error) { if (isQuickInboxError(error, 'TIMEOUT')) { const c: QuickInboxErrorCode = error.code; expect(c).toBe('TIMEOUT'); } }
});

new QuickInbox({ apiKey: 'qk_live_x', namespace: 'acme', phoneNumber: '+15551234567' });
`;

const tsc = (dir, file, extra = []) =>
  node([nearest(dir, 'typescript', 'bin', 'tsc'), '--noEmit', '--strict', '--target', 'es2022', '--types', 'node', ...extra, file], dir);

step('TypeScript, module "nodenext"', () => {
  writeFileSync(join(full, 'types-nodenext.ts'), TYPES);
  tsc(full, 'types-nodenext.ts', ['--skipLibCheck', 'false', '--module', 'nodenext', '--moduleResolution', 'nodenext']);
});

step('TypeScript, module "esnext" with "bundler" resolution', () => {
  writeFileSync(join(full, 'types-bundler.ts'), TYPES);
  tsc(full, 'types-bundler.ts', ['--module', 'esnext', '--moduleResolution', 'bundler']);
});

step('TypeScript, module "commonjs" with the old "node10" resolution (via typesVersions)', () => {
  writeFileSync(join(full, 'types-node10.ts'), TYPES);
  tsc(full, 'types-node10.ts', ['--skipLibCheck', 'false', '--module', 'commonjs', '--moduleResolution', 'node10']);
});

step('TypeScript, CommonJS project', () => {
  const dir = join(full, 'cjs-project');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'cjs-project', private: true, type: 'commonjs' }));
  writeFileSync(join(dir, 'types.cts'), TYPES);
  tsc(dir, 'types.cts', ['--module', 'nodenext', '--moduleResolution', 'nodenext', '--typeRoots', join(full, 'node_modules/@types')]);
});

step('TypeScript, nested install (Playwright\'s own packages not hoisted, as with pnpm)', () => {
  const dir = project('nested', typeDeps, { nested: true });
  if (existsSync(join(dir, 'node_modules', 'playwright'))) throw new Error('npm hoisted "playwright" anyway, so this check proves nothing');
  writeFileSync(join(dir, 'types.ts'), TYPES);
  tsc(dir, 'types.ts', ['--skipLibCheck', 'false', '--module', 'nodenext', '--moduleResolution', 'nodenext']);
});

// After a test that passed, Playwright 1.43 and later give its after-hooks a new slot of the
// test's timeout (8 s), the hook's own; older versions leave them what the test left (8 s less
// the 3 s it took).
step('fixtures in a Playwright run (newest)', () =>
  fixtureRun('pw-new', devVersion('@playwright/test'), {
    exactLocation: true,
    stepLocation: true,
    afterEachLeft: '7-8',
    afterEachWho: 'the afterEach hook',
    folder: 'Dropbox (Acme)',
  }),
);
step('fixtures in a Playwright run (oldest supported)', () =>
  fixtureRun('pw-old', minPlaywright, { exactLocation: false, stepLocation: false, afterEachLeft: '4-5', afterEachWho: 'the test' }),
);

step('"/client" without Playwright installed', () => {
  const dir = project('client-only', []);
  writeFileSync(
    join(dir, 'client.mjs'),
    `import { QuickInbox, findCode } from '@quickinbox/playwright/client';
if (typeof QuickInbox !== 'function' || findCode('PIN 4821') !== '4821') throw new Error('client');
console.log('ok');
`,
  );
  writeFileSync(join(dir, 'client.cjs'), `const { QuickInbox } = require('@quickinbox/playwright/client'); if (typeof QuickInbox !== 'function') throw new Error('client');\n`);
  node(['client.mjs'], dir);
  node(['client.cjs'], dir);
});

if (out) {
  mkdirSync(resolve(out), { recursive: true });
  copyFileSync(tarball, join(resolve(out), basename(tarball)));
}
if (!keep) rmSync(work, { recursive: true, force: true });
console.log(`Package check passed.${out ? ` The checked tarball is ${join(resolve(out), basename(tarball))}` : ''}`);
