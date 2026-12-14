import { parentPort, workerData } from 'node:worker_threads'
import { runCursorTask, createTaskPacer, type CursorTaskRequest } from './cursor-task.js'

// Worker-thread entry (built next to cli.js as cursor-worker.js). Receives the task request as workerData,
// posts back plain data only (structured-clone safe), and never touches anything outside the Cursor database.

async function main(): Promise<void> {
  if (!parentPort) throw new Error('cursor-worker must run inside a worker thread')
  const port = parentPort
  try {
    const result = await runCursorTask(workerData as CursorTaskRequest, createTaskPacer())
    port.postMessage({ type: 'result', result })
  } catch (err) {
    port.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) })
  }
}

void main()
