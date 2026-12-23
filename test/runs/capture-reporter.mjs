// A reporter for the nested runs in test/unit/fixture-runs.spec.ts: it writes what each test
// did (status, errors with their locations, steps with their locations, annotations and
// attachments) to the file named by the outputFile option.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export default class CaptureReporter {
  constructor(options = {}) {
    this.outputFile = options.outputFile;
    this.tests = [];
  }

  printsToStdio() {
    return false;
  }

  onTestEnd(test, result) {
    const steps = [];
    const walk = (list) => {
      for (const step of list) {
        steps.push({ title: step.title, category: step.category, location: step.location, error: step.error?.message });
        walk(step.steps);
      }
    };
    walk(result.steps);
    this.tests.push({
      title: test.title,
      location: test.location,
      status: result.status,
      expectedStatus: test.expectedStatus,
      errors: result.errors.map((e) => ({ message: e.message, location: e.location, stack: e.stack })),
      annotations: [...test.annotations, ...(result.annotations ?? [])],
      attachments: result.attachments.map((a) => ({ name: a.name, contentType: a.contentType, body: a.body?.toString('utf8') })),
      steps,
      duration: result.duration,
    });
  }

  onEnd() {
    mkdirSync(dirname(this.outputFile), { recursive: true });
    writeFileSync(this.outputFile, JSON.stringify(this.tests, null, 2));
  }
}
