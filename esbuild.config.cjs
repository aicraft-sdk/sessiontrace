'use strict';

const { execSync } = require('node:child_process');
const path = require('node:path');
const { buildCursorWorker } = require('./build-cursor-worker.cjs');

module.exports = {
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __cjsCreateRequire } from 'module';\nconst require = __cjsCreateRequire(import.meta.url);",
  },
  jsx: 'automatic',
  alias: {
    'react-devtools-core': path.join(__dirname, 'src/__stubs__/react-devtools-core.js'),
  },
  plugins: [
    {
      // The CLI is a single bundle, but the Cursor parse runs in a worker thread that needs its own script:
      // build cursor-worker.js next to cli.js (it is part of the published package).
      name: 'build-cursor-worker',
      setup(build) {
        build.onEnd((result) => {
          if (result.errors.length > 0) return;
          const outfile =
            build.initialOptions.outfile ||
            path.join(build.initialOptions.outdir || path.resolve(__dirname, 'dist'), 'cli.js');
          buildCursorWorker(__dirname, path.join(path.dirname(outfile), 'cursor-worker.js'));
        });
      },
    },
    {
      name: 'chmod-cli',
      setup(build) {
        build.onEnd((result) => {
          if (result.errors.length === 0) {
            try {
              execSync(`chmod +x ${JSON.stringify(path.join(__dirname, 'dist', 'cli.js'))}`);
            } catch {
              // Non-fatal: exec bit may not apply on all platforms
            }
          }
        });
      },
    },
  ],
};
