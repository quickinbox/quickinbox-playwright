// Where a wait's step points: the user's own line, read from a V8 stack frame.
import { expect, test } from '@playwright/test';
import { parseFrame } from '../../src/location.js';

test('stack frames give their file, line and column, also when a folder name holds brackets', () => {
  const cases: Array<[string, { file: string; line: number; column: number } | undefined]> = [
    ['    at /home/u/app/tests/signup.spec.ts:12:3', { file: '/home/u/app/tests/signup.spec.ts', line: 12, column: 3 }],
    ['    at Object.<anonymous> (/home/u/app/tests/signup.spec.ts:12:3)', { file: '/home/u/app/tests/signup.spec.ts', line: 12, column: 3 }],
    // A folder such as Dropbox's "Dropbox (Acme)", or a copied project "app (copy)".
    ['    at /home/u/Dropbox (Acme)/app/tests/signup.spec.ts:12:3', { file: '/home/u/Dropbox (Acme)/app/tests/signup.spec.ts', line: 12, column: 3 }],
    ['    at fn (/home/u/Dropbox (Acme)/app/tests/signup.spec.ts:22:15)', { file: '/home/u/Dropbox (Acme)/app/tests/signup.spec.ts', line: 22, column: 15 }],
    ['    at fn (/home/u/app (copy)/node_modules/@quickinbox/playwright/dist/index.js:100:7)', { file: '/home/u/app (copy)/node_modules/@quickinbox/playwright/dist/index.js', line: 100, column: 7 }],
    ['    at Object.<anonymous> (C:\\Users\\u\\Dropbox (Acme)\\app\\tests\\signup.spec.ts:12:3)', { file: 'C:\\Users\\u\\Dropbox (Acme)\\app\\tests\\signup.spec.ts', line: 12, column: 3 }],
    ['    at C:\\Users\\u\\app\\tests\\signup.spec.ts:12:3', { file: 'C:\\Users\\u\\app\\tests\\signup.spec.ts', line: 12, column: 3 }],
    ['    at fn (\\\\server\\share\\app\\tests\\signup.spec.ts:4:5)', { file: '\\\\server\\share\\app\\tests\\signup.spec.ts', line: 4, column: 5 }],
    // After an await, and under another name.
    ['    at async /home/u/app/tests/signup.spec.ts:30:5', { file: '/home/u/app/tests/signup.spec.ts', line: 30, column: 5 }],
    ['    at async signUp (/home/u/Dropbox (Acme)/app/tests/helpers.ts:8:10)', { file: '/home/u/Dropbox (Acme)/app/tests/helpers.ts', line: 8, column: 10 }],
    ['    at Object.named [as alias] (/home/u/app/tests/helpers.ts:4:50)', { file: '/home/u/app/tests/helpers.ts', line: 4, column: 50 }],
    ['    at new Signup (/home/u/app/tests/helpers.ts:2:1)', { file: '/home/u/app/tests/helpers.ts', line: 2, column: 1 }],
    // Frames without a file of their own give nothing.
    ['    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)', undefined],
    ['    at ModuleJob.run (node:internal/modules/esm/module_job:271:25)', undefined],
    ['    at node:internal/main/run_main_module:28:49', undefined],
    ['    at async Promise.all (index 0)', undefined],
    ['    at Array.map (<anonymous>)', undefined],
    ['    at eval (eval at <anonymous> (/home/u/app/tests/helpers.ts:7:12), <anonymous>:1:21)', undefined],
    ['Error: No email arrived', undefined],
  ];
  for (const [frame, expected] of cases) expect(parseFrame(frame), frame).toEqual(expected);
  // A file URL, with a space in it.
  const url = parseFrame('    at file:///home/u/Dropbox%20(Acme)/app/tests/signup.spec.mjs:9:7');
  expect(url).toEqual({ file: '/home/u/Dropbox (Acme)/app/tests/signup.spec.mjs', line: 9, column: 7 });
});
