import { defineConfig } from 'vite';
import { defaultExclude } from 'vitest/config';

// node:sqlite is available only on Node >= 22. Exclude tests that depend on it
// when running on an older runtime so CI doesn't false-fail.
const nodeMajor = parseInt(process.version.slice(1));
const sqliteExclude =
  nodeMajor < 22
    ? ['src/timeline/index/schema.spec.ts', 'src/timeline/index/fix-suite.spec.ts', 'src/timeline/index/ingest.spec.ts', 'src/timeline/index/query.spec.ts', 'src/timeline/index/db-load.spec.ts', 'src/timeline/index/parity.spec.ts', 'src/timeline/index/migrate-v2.spec.ts', 'src/timeline/index/fix-2.spec.ts', 'src/timeline/index/hook-handler-resilience.spec.ts', 'src/worklog/sources/cursor.spec.ts', 'src/worklog/sources/cursor-faults.spec.ts', 'src/worklog/service-sources.spec.ts', 'src/worklog/service-sources-cursor.spec.ts', 'src/worklog/service-sources-cursor-retry.spec.ts', 'src/timeline/server-worklog-cursor.spec.ts']
    : [];
// Merge with vitest defaults so we don't accidentally unsuppress node_modules etc.
const exclude = [...defaultExclude, ...sqliteExclude];

export default defineConfig({
  test: {
    globals: true,
    cache: {
      dir: 'node_modules/.vite',
    },
    environment: 'node',
    // Every worker starts with HOME at an empty decoy dir; leaks into it fail the run (see vitest.global-setup.ts).
    globalSetup: ['./vitest.global-setup.ts'],
    env: { FORCE_COLOR: '1' },
    include: ['src/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
    exclude,
    reporters: ['default'],
    coverage: {
      reportsDirectory: 'coverage',
      provider: 'v8',
    },
  },
});
