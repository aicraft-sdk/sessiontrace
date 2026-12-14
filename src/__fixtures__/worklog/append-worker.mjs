// Multi-process append worker for store-concurrency.spec.ts (property PP-5).
// argv: <storePath> <workerIndex> <count>. Loads the store protocol straight from
// source under `node --experimental-strip-types`, so the module must keep to
// node: builtins and erasable TS syntax.
import { randomUUID } from 'node:crypto'
import { lockedAppendLine } from '../../worklog/store-protocol.ts'

const [storePath, index, count] = process.argv.slice(2)
for (let n = 0; n < Number(count); n++) {
  const event = {
    schemaVersion: 1,
    id: randomUUID(),
    taskID: `task_worker${index}`,
    timestamp: new Date().toISOString(),
    kind: n === 0 ? 'task.started' : 'task.reported',
    project: { name: 'proj-a', path: '/fx/proj-a' },
    taskTitle: `worker ${index}`,
    source: { tool: 'test' },
    summary: `event ${n} from worker ${index}`,
  }
  // A 30 s wait (not the 5 s default): under a loaded CI box a live holder can legitimately take a while.
  await lockedAppendLine(storePath, JSON.stringify(event), { timeoutMs: 30_000 })
}
