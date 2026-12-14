'use strict';

// Single source of truth for how the Cursor worker thread is bundled. esbuild.config.cjs builds it next to
// cli.js (dist/cursor-worker.js); when the CLI runs from source (vitest, tsx) the
// runner builds the same entry into a temp dir with the same options (src/providers/cursor-worker-locate.ts).

const path = require('node:path');

const WORKER_ENTRY = 'src/providers/cursor-worker.ts';

function workerBuildOptions(pkgRoot, outfile) {
  return {
    entryPoints: [path.join(pkgRoot, WORKER_ENTRY)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['node:*'],
    tsconfig: path.join(pkgRoot, 'tsconfig.lib.json'),
    legalComments: 'none',
    logLevel: 'silent',
  };
}

function buildCursorWorker(pkgRoot, outfile) {
  return require('esbuild').buildSync(workerBuildOptions(pkgRoot, outfile));
}

module.exports = { WORKER_ENTRY, workerBuildOptions, buildCursorWorker };
