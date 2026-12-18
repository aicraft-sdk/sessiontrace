#!/usr/bin/env node
// Writes a synthetic Claude Code history into a throwaway home folder, so sessiontrace can be tried (and
// screenshotted) without touching real sessions. Everything here is invented: projects, prompts and numbers.
//
//   node scripts/demo-data.mjs /tmp/sessiontrace-demo
//   HOME=/tmp/sessiontrace-demo node dist/cli.js serve
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const out = resolve(process.argv[2] ?? 'sessiontrace-demo-home')
let seed = 7
const rand = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296)
const pick = (a) => a[Math.floor(rand() * a.length)]
const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1))

const projects = [
  { cwd: '/work/webshop-api', tasks: ['Add rate limiting to the checkout endpoint', 'Fix flaky order total rounding test', 'Migrate payments client to v3 SDK', 'Write OpenAPI docs for /orders'] },
  { cwd: '/work/mobile-app', tasks: ['Fix crash when opening an empty cart', 'Add dark mode to settings screen', 'Speed up the product list scroll'] },
  { cwd: '/work/docs-site', tasks: ['Rewrite the getting started guide', 'Fix broken links after the rename'] },
]
const models = [['claude-sonnet-4-5', 0.6], ['claude-opus-4-5', 0.25], ['claude-haiku-4-5', 0.15]]
const files = ['src/server.ts', 'src/routes/orders.ts', 'src/lib/money.ts', 'src/cart.tsx', 'README.md', 'package.json', 'src/payments/client.ts', 'docs/index.md']
const tools = [['Read', 40], ['Grep', 14], ['Edit', 22], ['Bash', 18], ['Write', 4], ['Glob', 6]]
const weighted = (list) => { let r = rand() * list.reduce((s, [, w]) => s + w, 0); for (const [v, w] of list) { if ((r -= w) <= 0) return v } return list[0][0] }

let n = 0
function session(project, task, start, opts = {}) {
  const sid = `demo-${String(++n).padStart(3, '0')}-${int(1000, 9999)}`
  const model = weighted(models)
  const lines = []
  let t = start.getTime()
  const ts = () => new Date((t += int(2, 40) * 1000)).toISOString()
  const base = { sessionId: sid, cwd: project.cwd, gitBranch: 'main', version: '2.1.0' }
  lines.push(JSON.stringify({ ...base, type: 'user', timestamp: ts(), message: { role: 'user', content: task } }))
  const steps = int(opts.steps ?? 14, (opts.steps ?? 14) + 20)
  let ctx = int(9000, 16000)
  for (let i = 0; i < steps; i++) {
    const tool = opts.loop && i >= 5 && i < 5 + opts.loop ? 'Bash' : weighted(tools)
    const id = `toolu_${sid}_${i}`
    const failed = opts.loop && i >= 5 && i < 5 + opts.loop
    const input = tool === 'Bash' ? { command: failed ? 'pnpm test --filter orders' : pick(['git status', 'pnpm build', 'pnpm lint', 'ls src']) }
      : tool === 'Grep' ? { pattern: pick(['rateLimit', 'formatMoney', 'useCart', 'TODO']) } : { file_path: pick(files) }
    ctx += int(300, 4500)
    lines.push(JSON.stringify({ ...base, type: 'assistant', timestamp: ts(), message: { id: `msg_${sid}_${i}`, type: 'message', role: 'assistant', model,
      content: [{ type: 'text', text: pick(['Looking at the code.', 'Let me check that.', 'Applying the change.', 'Running the tests.']) }, { type: 'tool_use', id, name: tool, input }],
      usage: { input_tokens: int(40, 400), output_tokens: int(120, 1400), cache_read_input_tokens: ctx, cache_creation_input_tokens: int(200, 3000) } } }))
    lines.push(JSON.stringify({ ...base, type: 'user', timestamp: ts(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: !!failed,
      content: failed ? 'FAIL src/routes/orders.test.ts\n  expected 2 calls, received 3' : 'ok' }] } }))
  }
  lines.push(JSON.stringify({ ...base, type: 'assistant', timestamp: ts(), message: { id: `msg_${sid}_end`, type: 'message', role: 'assistant', model,
    content: [{ type: 'text', text: 'Done. The change is in place and the tests pass.' }], usage: { input_tokens: 120, output_tokens: 260, cache_read_input_tokens: ctx, cache_creation_input_tokens: 400 } } }))
  const dir = join(out, '.claude', 'projects', project.cwd.replace(/\//g, '-'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${sid}.jsonl`), lines.join('\n') + '\n')
}

const now = new Date()
for (let d = 13; d >= 0; d--) {
  const count = d % 7 === 0 || d % 7 === 6 ? int(0, 1) : int(2, 5)
  for (let k = 0; k < count; k++) {
    const p = pick(projects)
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - d, int(8, 17), int(0, 59))
    session(p, pick(p.tasks), start, { loop: d === 2 && k === 0 ? 7 : 0, steps: int(10, 26) })
  }
}
console.log(`Wrote ${n} synthetic sessions to ${out}\nTry: HOME=${out} node dist/cli.js serve`)
