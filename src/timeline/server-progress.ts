import type { IncomingMessage, ServerResponse } from 'http'
import { parseProgress } from '../parser/providers.js'

export function handleParseProgress(_req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  })
  const send = (): void => {
    try {
      const { parsing, done, total } = parseProgress
      const percent = total > 0 ? Math.round((done / total) * 100) : (parsing ? 0 : 100)
      const cached = !parsing && total === 0
      res.write('data: ' + JSON.stringify({ parsing, done, total, percent, cached }) + '\n\n')
    } catch {
      clearInterval(interval)    // safe: declared before send() is first called
      clearInterval(exitPoll)    // safe: declared before send() is first called
      if (!res.writableEnded) res.end()
    }
  }
  const safeSend = (): void => { if (!res.writableEnded) send() }
  const interval = setInterval(safeSend, 200)
  const exitPoll = setInterval(() => {
    if (!parseProgress.parsing) {
      clearInterval(exitPoll)
      setTimeout(safeSend, 50)
      setTimeout(() => { clearInterval(interval); if (!res.writableEnded) res.end() }, 300)
    }
  }, 100)
  send()   // moved here: interval and exitPoll are now fully initialised
  _req.on('close', () => {
    clearInterval(interval)
    clearInterval(exitPoll)
    if (!res.writableEnded) res.end()
  })
}
