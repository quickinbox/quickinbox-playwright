// Runs test/runs/behaviour.spec.ts in a Playwright run of its own and checks what the
// fixtures did around each test: what a reporter sees, as a user would in their report.
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

interface Captured {
  title: string;
  status: string;
  expectedStatus: string;
  errors: Array<{ message: string; location?: { file: string; line: number; column: number }; stack?: string }>;
  annotations: Array<{ type: string; description?: string }>;
  attachments: Array<{ name: string; contentType: string; body?: string }>;
  steps: Array<{ title: string; category: string; location?: { file: string; line: number; column: number }; error?: string }>;
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const behaviourFile = join(root, 'test/runs/behaviour.spec.ts');
const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');

test.describe.configure({ mode: 'serial' });

let results: Captured[] = [];
let output = '';

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const captureFile = join(test.info().outputDir, 'capture.json');
  mkdirSync(test.info().outputDir, { recursive: true });
  // Only what a run needs: none of this run's own Playwright settings may leak into the nested one.
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', CAPTURE_FILE: captureFile };
  output = await new Promise<string>((done) => {
    // --expose-gc, for the test that checks that a stopped wait is freed: given to Node itself, as
    // Node 20 before 20.18 and 22 before 22.3 refuse it in NODE_OPTIONS. Playwright's workers inherit it.
    // Its own output folder: by default it would clear test-results, where this run keeps its files.
    const args = ['--expose-gc', cli, 'test', '--config', 'test/runs/playwright.config.ts', '--output', join(test.info().outputDir, 'nested')];
    execFile(process.execPath, args, { cwd: root, env, timeout: 110_000 }, (_error, stdout, stderr) =>
      done(`${stdout}\n${stderr}`),
    );
  });
  try {
    results = JSON.parse(readFileSync(captureFile, 'utf8')) as Captured[];
  } catch {
    throw new Error(`The nested run wrote no results. Its output:\n${output}`);
  }
});

function result(title: string): Captured {
  const found = results.find((r) => r.title === title);
  if (!found) throw new Error(`No result for "${title}". Output:\n${output}`);
  return found;
}

test('a failed test gets an attachment with what reached its inbox', () => {
  const failed = result('fails, and attaches what reached its inbox');
  expect(failed.status).toBe('failed');
  const attachment = failed.attachments.find((a) => a.name === 'quickinbox-inbox.json');
  expect(attachment?.contentType).toBe('application/json');
  type Attached = { subject: string; code: string | null; links: unknown[]; linkCount?: number; text: string; textLength?: number };
  const summary = JSON.parse(attachment!.body!) as { address: string; emails: Attached[] };
  expect(summary.address).toMatch(/^acme7x\.fails-and-attaches-what-[a-z]{8}@quickinbox\.net$/);
  expect(summary.emails).toHaveLength(2);
  const welcome = summary.emails.find((e) => e.subject === 'Welcome to Acme');
  expect(welcome).toMatchObject({ code: '135790', text: 'Your code is 135790' });
  expect(welcome).not.toHaveProperty('linkCount');
  expect(welcome).not.toHaveProperty('textLength');
  // A long email: its first 20 links and 2,000 characters, and how many there are.
  const newsletter = summary.emails.find((e) => e.subject === 'Newsletter');
  const fullText = `${Array.from({ length: 25 }, (_, i) => `https://acme.example/page/${i + 1}`).join('\n')}\n${'News. '.repeat(500)}`;
  expect(newsletter?.links).toHaveLength(20);
  expect(newsletter?.linkCount).toBe(25);
  expect(newsletter?.text).toHaveLength(2000);
  expect(newsletter?.textLength).toBe(fullText.length);
});

test('with no time left in teardown, the attachment says so instead of making the test time out', () => {
  const failed = result('fails with almost no time left for its attachment');
  expect(failed.status).toBe('failed');
  // Only the test's own failure: no timeout in teardown.
  expect(failed.errors).toHaveLength(1);
  const attachment = failed.attachments.find((a) => a.name === 'quickinbox-inbox.json');
  const summary = JSON.parse(attachment!.body!) as { address: string; error?: string };
  expect(summary.error).toBe('Could not read the inbox: the test had no time left to read it');
});

test('a wait the test left running is stopped when the test ends, and does not fail the next test', () => {
  const left = result('ends while a wait it started is still running');
  expect(left.status).toBe('passed');
  expect(left.annotations).toContainEqual(expect.objectContaining({ type: 'quickinbox', description: expect.stringContaining('Stopped 2 waits still running') }));
  const next = result('runs on after a wait was left running by the test before');
  expect(next.status).toBe('passed');
  expect(next.errors).toEqual([]);
});

test('a wait the test left running is freed once stopped, with every chain on it', () => {
  const left = result('ends while a chain on a wait it left running holds an object');
  expect(left.status).toBe('passed');
  expect(left.annotations).toContainEqual(expect.objectContaining({ type: 'quickinbox', description: expect.stringContaining('Stopped a wait still running') }));
  const freed = result('the stopped wait of the test before, and its chain, are freed');
  expect(freed.errors).toEqual([]);
  expect(freed.status).toBe('passed');
});

test('a clean-up call the test left running finishes, and a wait on an ended test\'s inbox says why it fails', () => {
  const left = result('ends while a clean-up call it started is still running');
  expect(left.status).toBe('passed');
  const next = result('runs on after a clean-up call was left running by the test before');
  expect(next.errors).toEqual([]);
  expect(next.status).toBe('passed');
});

test('a slow worker fixture does not count against the time a wait gets', () => {
  const slow = result('gets its whole wait after a slow worker fixture');
  expect(slow.errors).toEqual([]);
  expect(slow.status).toBe('passed');
});

test('waits are not cut short while Playwright ignores timeouts', () => {
  const paused = result('waits are not cut short while Playwright ignores timeouts (page.pause, PWDEBUG)');
  expect(paused.errors).toEqual([]);
  expect(paused.status).toBe('passed');
});

test('expectNoEmail with too little test time left fails at once, blaming the time, not QuickInbox', () => {
  const short = result('expectNoEmail with too little test time left fails at once and says so');
  expect(short.errors).toEqual([]);
  expect(short.status).toBe('passed');
});

test('a wait started with under a second left in the test still ends before its timeout', () => {
  const late = result('a wait started with under a second left ends before the test timeout');
  expect(late.errors).toEqual([]);
  expect(late.status).toBe('passed');
});

test("a step of the system clock after the test started, before its fixtures were set up, doesn't change its time left", () => {
  const stepped = result('a clock step after the test started does not change its time left');
  expect(stepped.errors).toEqual([]);
  expect(stepped.status).toBe('passed');
});

test('a wait in afterEach gets the time Playwright gives after-hooks, not what the test body left', () => {
  const withHook = result('uses most of its own time, leaving the afterEach wait its own');
  expect(withHook.errors).toEqual([]);
  expect(withHook.status).toBe('passed');
});

test('a wait in a fixture with a timeout of its own names that fixture and its timeout in the tip', () => {
  const inFixture = result('a wait in a fixture with a timeout of its own names that fixture');
  expect(inFixture.errors).toEqual([]);
  expect(inFixture.status).toBe('passed');
});

test("a wait in an afterEach hook names the hook and the time Playwright gave it, not the test body's timeout", () => {
  const inHook = result("names the afterEach hook and its own timeout, not the test body's");
  expect(inHook.errors).toEqual([]);
  expect(inHook.status).toBe('passed');
  const message = inHook.annotations.find((a) => a.type === 'afterEach wait')?.description;
  expect(message).toContain('The wait stopped early because the afterEach hook itself had only 3 s left.');
  expect(message).toContain('Give the afterEach hook more time with test.setTimeout(120_000) at its start (its timeout is 3 s now).');
  expect(message).not.toContain("the test's timeout is 2 s");
});

test('in a test that is already slow, the tip leaves out test.slow(), which would give no more time', () => {
  const slow = result('a wait in a test that is already slow does not offer test.slow() again');
  expect(slow.errors).toEqual([]);
  expect(slow.status).toBe('passed');
});

test("a failed wait's step points at the test's own line, and its error's stack reaches it", () => {
  const failed = result('a failed wait points at the line that started it');
  expect(failed.status).toBe('failed');
  const line = readFileSync(behaviourFile, 'utf8').split('\n').findIndex((text) => text.includes('// WAIT-LINE')) + 1;
  expect(failed.errors[0]?.message).toContain('No email');
  const step = failed.steps.find((s) => s.title.startsWith('Wait for an email at '));
  expect(step?.location).toMatchObject({ file: behaviourFile, line });
  // Here the package runs from its source folder, so Playwright shows the first frame outside
  // node_modules, in src/. Installed, the package is in node_modules and the report shows the
  // test's line; test/package/check.mjs checks that. The test's frame must be in the stack.
  expect(failed.errors[0]?.stack).toContain(`${behaviourFile}:${line}:`);
});
