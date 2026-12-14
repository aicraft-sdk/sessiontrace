import type { WorklogDeps } from './deps.js'
import type { DayPayload, ProjectDay, RecapState, WeekDayRecap } from './types.js'
import { buildRecapPrompt, isEligibleTitleKind, recapInputs, recapSignature, recapSignatureInputs, validateRecap } from './recap.js'
import { runRecap } from './recap-cli.js'
import { createRecapQueue } from './recap-queue.js'
import { RECAP_STORE_FILE, createRecapStore, type RecapStore } from './recap-store.js'
import { dayKey } from './time.js'
import { join } from 'node:path'

// Recap attach (Decision 1 split rule: recap wiring only). A recap is attached to the
// project days of a payload AFTER the payload (and the day memo) was built, per request,
// so a cached day never freezes a `pending` recap. Attaching never waits for a model:
// `attachDay` (day.json) reads the cache and at most queues a run (queue limits live in
// recap-queue.ts); `peekDay` (week.json) only reads the cache and never queues anything, so
// opening Week cannot spend the hourly cap that yesterday's Day view needs.
// Callers reach this only after the route's rejectReason() guard let the request in.

export const NO_CLI_REASON = 'no claude or cursor-agent on PATH (or recaps are off)'
const NO_INPUT_REASON = 'no titled tasks to summarize'
const LIMIT_REASON = 'hourly recap limit reached, reload later to retry'
const PEEK_REASON = 'open the day to generate its recap'
const UNSETTLED_REASON = 'waiting for older history to finish loading'
/** How long the global `indexing.done` flag may hold one day|project key before its recap is queued anyway (a non-partial day already holds everything the inline budget found). */
const SETTLE_CAP_MS = 120_000
const MAX_GATED_KEYS = 500
const LOG_EVERY_MS = 60_000
const FAILURE_TTL_MS = 6 * 3_600_000
const MAX_TITLES = 3

export interface Recaps {
  /** The payload with `recap` set on each project day (finished days only; today and later stay `none`). */
  attachDay(day: DayPayload): DayPayload
  /** Same shape as `attachDay`, from the cache only: an uncached project-day is `unavailable` (never `pending`, nothing is queued), unless its run is already queued or running. */
  peekDay(day: DayPayload): DayPayload
  /** The Week row recap from the (already attached) project days of one date. */
  weekRow(projects: ProjectDay[]): WeekDayRecap
  /** Resolves when no run is queued or running; never rejects. */
  idle(): Promise<void>
  close(): void
}

export function createRecaps(deps: WorklogDeps): Recaps {
  let store: RecapStore | null = null
  let lastLogAt = Number.NEGATIVE_INFINITY
  // A store problem is a cache miss; the server log hears about it at most once a minute.
  const onStoreError = (err: unknown): void => {
    const at = deps.now()
    if (at - lastLogAt < LOG_EVERY_MS) return
    lastLogAt = at
    console.error('[worklog] recap store problem (treated as a cache miss):', err instanceof Error ? err.message : String(err))
  }
  const getStore = (): RecapStore => (store ??= createRecapStore(join(deps.cacheDir, RECAP_STORE_FILE), { onError: onStoreError }))
  const queue = createRecapQueue({ now: deps.now })
  // First gated request per queue key (epoch ms of deps.now): the start of its 120 s hold. Bounded; the oldest is dropped.
  const gatedSince = new Map<string, number>()

  /**
   * Decision 8: a day whose data may still change gets no run (a recap of half a day is cached under the full-day
   * key's signature only until the data arrives, and then it is re-run: wasted quota). `partial` always blocks;
   * a not-done global index blocks for at most SETTLE_CAP_MS per key.
   */
  function settled(key: string, day: DayPayload): boolean {
    if (day.partial) return false
    if (day.diagnostics.indexing.done) {
      gatedSince.delete(key)
      return true
    }
    const now = deps.now()
    const since = gatedSince.get(key) ?? now
    if (!gatedSince.has(key)) {
      gatedSince.set(key, since)
      while (gatedSince.size > MAX_GATED_KEYS) gatedSince.delete(gatedSince.keys().next().value as string)
    }
    return now - since >= SETTLE_CAP_MS
  }

  function stateOf(date: string, pd: ProjectDay, enqueue: boolean, day: DayPayload): RecapState {
    const cli = deps.recapCli
    if (cli === null) return { status: 'unavailable', reason: NO_CLI_REASON }
    const inputs = recapInputs(pd)
    if (inputs.length === 0) return { status: 'unavailable', reason: NO_INPUT_REASON }
    const key = `${date}|${pd.project.key}`
    const signature = recapSignature(date, pd.project.key, recapSignatureInputs(pd), cli, deps.recapModel)
    const entry = getStore().get(key)
    if (entry && entry.signature === signature) {
      if (entry.text !== undefined) return { status: 'ready', text: entry.text, cli: entry.cli }
      if (entry.failedAt !== undefined && deps.now() - entry.failedAt < FAILURE_TTL_MS) return { status: 'failed', reason: entry.reason ?? 'recap failed' }
    }
    if (!enqueue) return queue.has(key) ? { status: 'pending' } : { status: 'unavailable', reason: PEEK_REASON }
    // Only attachDay gets here, and only after today, no CLI, no input and the cache lookup: those answers never wait for indexing.
    if (!settled(key, day)) return queue.has(key) ? { status: 'pending' } : { status: 'unavailable', reason: UNSETTLED_REASON }
    const prompt = buildRecapPrompt(pd.project.name, inputs)
    const verdict = queue.enqueue(key, async (signal) => {
      const record = (e: { text: string } | { reason: string }): void =>
        getStore().set(key, { signature, cli, ...('text' in e ? { text: e.text } : { failedAt: deps.now(), reason: e.reason }) })
      try {
        const raw = await runRecap(cli, prompt, { exec: deps.recapExec, cwd: deps.recapCwd, signal, ...(deps.recapModel !== undefined ? { model: deps.recapModel } : {}) })
        // Shutdown: nothing is written after close(), whatever the child answered.
        if (signal.aborted) return
        const v = validateRecap(raw, inputs)
        record(v.ok ? { text: v.text } : { reason: `recap rejected: ${v.reason}` })
      } catch (err) {
        // A shutdown abort is not a failed recap: record nothing (it would be cached for 6 h) and log nothing.
        if (signal.aborted) return
        // The client only ever sees the fixed reason; the detail goes to the server log.
        console.error('[worklog] recap run failed:', err instanceof Error ? err.message : String(err))
        record({ reason: 'recap CLI failed' })
      }
    })
    if (verdict !== 'capped') gatedSince.delete(key)
    if (verdict === 'capped') return { status: 'failed', reason: LIMIT_REASON }
    if (verdict === 'closed') return { status: 'unavailable', reason: 'the work log is shutting down' }
    return { status: 'pending' }
  }

  const attach = (day: DayPayload, enqueue: boolean): DayPayload =>
    day.date >= dayKey(deps.now()) ? day : { ...day, projects: day.projects.map((p) => ({ ...p, recap: stateOf(day.date, p, enqueue, day) })) }

  function weekRow(projects: ProjectDay[]): WeekDayRecap {
    const recaps = projects.map((p) => p.recap)
    if (recaps.every((r) => r.status === 'none')) return { status: 'none' }
    const tasks = projects.flatMap((p) => p.tasks).sort((a, b) => b.lastTs - a.lastTs)
    // Only generated or written titles when the day has any; else the raw titles (the page escapes them).
    const eligible = tasks.filter((t) => isEligibleTitleKind(t.titleKind))
    const titles = [...new Set((eligible.length > 0 ? eligible : tasks).map((t) => t.title))].slice(0, MAX_TITLES)
    const texts = recaps.flatMap((r) => (r.status === 'ready' ? [r.text] : []))
    const text = texts.length > 0 ? { text: texts.join(' ') } : {}
    if (recaps.some((r) => r.status === 'pending')) return { status: 'pending', ...text, titles }
    if (texts.length > 0) return { status: 'ready', ...text, titles }
    const bad = recaps.find((r): r is Extract<RecapState, { reason: string }> => r.status === 'unavailable' || r.status === 'failed')
    return { status: bad?.status ?? 'unavailable', ...(bad ? { reason: bad.reason } : {}), titles }
  }

  return { attachDay: (d) => attach(d, true), peekDay: (d) => attach(d, false), weekRow, idle: () => queue.idle(), close: () => queue.close() }
}
