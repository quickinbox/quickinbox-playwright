import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative } from 'node:path';
import { defineConfig } from 'tsup';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

/**
 * The CommonJS pass of tsup writes the build folder's absolute path into its source maps
 * (`file`, and a first source that is the output file itself). A published map must not hold
 * a path of the machine that built it, so every path becomes relative to the map.
 */
function relativeSourceMaps(dir: string): void {
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.map'))) {
    const path = join(dir, name);
    const map = JSON.parse(readFileSync(path, 'utf8')) as { file?: string; sources?: string[]; sourceRoot?: string };
    if (map.file && isAbsolute(map.file)) map.file = basename(map.file);
    if (map.sourceRoot && isAbsolute(map.sourceRoot)) map.sourceRoot = '';
    map.sources = (map.sources ?? []).map((source) => (isAbsolute(source) ? relative(dir, source).split('\\').join('/') : source));
    writeFileSync(path, JSON.stringify(map));
  }
}

export default defineConfig({
  entry: { index: 'src/index.ts', client: 'src/client-entry.ts' },
  format: ['esm', 'cjs'],
  dts: true,
  // index and client share one chunk, so both entry points give the same QuickInbox class.
  splitting: true,
  // The maps point at src/, which is published with the package, so they don't carry it again.
  sourcemap: true,
  esbuildOptions(options) {
    options.sourcesContent = false;
  },
  clean: true,
  target: 'node20',
  platform: 'node',
  // Never bundled: the user's own Playwright must be the one that runs the tests.
  external: ['@playwright/test'],
  define: { __PACKAGE_VERSION__: JSON.stringify(version) },
  async onSuccess() {
    relativeSourceMaps('dist');
  },
});
