import { dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A place in a source file, as Playwright reports it for a step. */
export interface CallerLocation {
  file: string;
  line: number;
  column: number;
}

// One frame of a V8 stack, without its leading spaces: "at fn (/path/to/file.js:12:34)",
// "at /path/to/file.js:12:34", "at async fn (file:///path/to/file.mjs:12:34)", "at C:\\x\\y.js:1:2",
// "at \\\\server\\share\\y.js:1:2". A path may hold brackets (a folder such as "Dropbox (Acme)" or
// "app (copy)"), so it starts right after "at " or after the first " (" that a path follows, and
// runs to the last ":line:column". Frames of Node's own code ("node:internal/...") and those
// without a file ("<anonymous>", "(index 0)") have no such path, so they give nothing.
const FRAME = /^at (?:async )?(?:.*? \()?((?:file:\/\/|\/|[A-Za-z]:[\\/]|\\\\)[^\n]*):(\d+):(\d+)\)?$/;

/** The file, line and column of one line of a stack, or undefined for a frame without a file of its own. @internal */
export function parseFrame(line: string): CallerLocation | undefined {
  const trimmed = line.trim();
  // Code run by eval names the file that called eval, inside its own frame: not a place to point at.
  if (trimmed.includes('(eval at ')) return undefined;
  const match = FRAME.exec(trimmed);
  if (!match) return undefined;
  let file = match[1] as string;
  if (file.startsWith('file://')) {
    try {
      file = fileURLToPath(file);
    } catch {
      return undefined;
    }
  }
  return { file, line: Number(match[2]), column: Number(match[3]) };
}

function frames(stack: string | undefined): CallerLocation[] {
  const out: CallerLocation[] = [];
  for (const line of (stack ?? '').split('\n').slice(1)) {
    const frame = parseFrame(line);
    if (frame) out.push(frame);
  }
  return out;
}

/**
 * The folder this package's code runs from: the package's own files (dist/, or src/ where
 * Playwright maps them through the source maps), and src/ in its own tests.
 */
const ownDir: string | undefined = (() => {
  const first = frames(new Error().stack)[0];
  return first ? dirname(first.file) : undefined;
})();

/**
 * Where the user's code called into this package: the first stack frame outside it.
 * Given to Playwright as the step's location, so a failed wait points at the test's own line.
 */
export function callerLocation(): CallerLocation | undefined {
  if (!ownDir) return undefined;
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = Math.max(limit, 30);
  let stack: string | undefined;
  try {
    stack = new Error().stack;
  } finally {
    Error.stackTraceLimit = limit;
  }
  return frames(stack).find((frame) => frame.file !== ownDir && !frame.file.startsWith(ownDir + sep) && !frame.file.startsWith(`${ownDir}/`));
}
