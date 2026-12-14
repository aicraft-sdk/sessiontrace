// Mutual-exclusion probe for store-concurrency.spec.ts.
// argv: <counterFile> <rounds> [nolock]. Each round is a read-modify-write of a number in <counterFile> with a short
// pause between the read and the write: without mutual exclusion updates are lost. With `nolock` the same loop
// runs unprotected (the spec's negative control, proving the probe can see a missing lock).
import { readFile, writeFile } from 'node:fs/promises'
import { withStoreLock } from '../../worklog/store-protocol.ts'

const [counterFile, rounds, mode] = process.argv.slice(2)

async function bump() {
  const current = Number((await readFile(counterFile, 'utf8')).trim() || '0')
  await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 4)))
  await writeFile(counterFile, String(current + 1))
}

for (let n = 0; n < Number(rounds); n++) {
  if (mode === 'nolock') await bump()
  else await withStoreLock(counterFile, bump, { timeoutMs: 30_000 })
}
