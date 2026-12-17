// GET /api/compare.json?a=<session>&b=<session>: two sessions side by side (see compare-sessions.ts). Takes one
// timeline slot, like any scan.
import type { ServerResponse } from 'http'
import { CompareInputError, compareSessions, scannerCompareDeps } from './compare-sessions.js'
import type { SessionScanner } from './session-scan.js'

const SAFE_ID = /^[a-zA-Z0-9_-]{1,128}$/

export async function handleCompare(
  url: URL,
  res: ServerResponse,
  scanner: Pick<SessionScanner, 'timeline'>,
  acquire: (signal: AbortSignal) => Promise<(() => void) | null>,
  send: (res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>) => void,
  onLoadError: (err: unknown) => void,
): Promise<void> {
  const a = url.searchParams.get('a') ?? '', b = url.searchParams.get('b') ?? ''
  if (!SAFE_ID.test(a) || !SAFE_ID.test(b)) { send(res, 400, { error: 'a and b must be session ids' }); return }
  const ac = new AbortController()
  res.on('close', () => { if (!res.writableFinished) ac.abort() })
  const release = await acquire(ac.signal)
  if (!release) {
    if (!ac.signal.aborted) send(res, 503, { error: 'timeline scans are busy; retry in a few seconds', code: 'timeline_busy' }, { 'retry-after': '3' })
    return
  }
  try {
    const result = await compareSessions(scannerCompareDeps(scanner), a, b)
    if (!ac.signal.aborted) send(res, 200, result)
  } catch (err) {
    if (err instanceof CompareInputError) send(res, 404, { error: err.message })
    else if (!ac.signal.aborted) onLoadError(err)
  } finally {
    release()
  }
}
