import { runCursorTask, type CursorTaskRequest, type CursorTaskResult } from './cursor-task.js'

// How a Cursor task is executed. The production runner is a worker thread (cursor-worker-runner.ts);
// unit tests inject `inThreadRunner` (or a fake) so they can run the parse function without a Worker.

export type { CursorTaskRequest, CursorTaskResult }

/** Resolves with the task result; rejects (a provider error) when the task cannot complete. */
export type CursorRunner = (req: CursorTaskRequest, signal?: AbortSignal) => Promise<CursorTaskResult>

export const inThreadRunner: CursorRunner = (req) => runCursorTask(req)
