// Barrel re-export. The implementation lives in src/dashboard/*.
// This shell preserves every existing `from './dashboard.js'` import
// (cli.ts → renderDashboard, tests/dashboard.test.ts → computeMcpBreakdown,
// and the historical shortProject re-export consumed by some tests).
export * from './dashboard/index.js'
