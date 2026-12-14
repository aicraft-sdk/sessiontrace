// Barrel re-export. The implementation lives in src/optimize/*.
// This shell preserves every existing `from './optimize.js'` import
// (cli.ts, dashboard.tsx, menubar-json.ts, tests/optimize*.test.ts).
export * from './optimize/index.js'
