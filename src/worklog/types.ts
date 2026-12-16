// Shared work log types (SPEC-0028). All numbers in these payloads are computed
// by deterministic server code; the browser only renders them.

export type WorklogSource = 'claude' | 'cursor' | 'report'

export interface ProjectRef { key: string; name: string; path: string }

export type TitleKind = 'ai-title' | 'composer-name' | 'summary' | 'report' | 'first-prompt' | 'fallback'

/** One passive conversation within one project. */
export interface SourceSession {
  source: 'claude' | 'cursor'
  sessionId: string
  project: ProjectRef
  title: string
  titleKind: TitleKind
  /** Epoch ms floored to the minute, sorted, unique. */
  points: number[]
}

export interface WorkSession { projectKey: string; start: number; end: number; points: number }

export interface TaskView {
  id: string
  kind: 'derived' | 'reported'
  title: string
  titleKind: TitleKind
  summary?: string
  summaries?: string[]
  status: 'Doing' | 'Done'
  project: ProjectRef
  sources: WorklogSource[]
  firstTs: number
  lastTs: number
  /** Passive session ids absorbed by a report. */
  attributed?: string[]
}

export type RecapState =
  | { status: 'none' }
  | { status: 'pending' }
  | { status: 'ready'; text: string; cli: string }
  | { status: 'unavailable' | 'failed'; reason: string }

export interface ProjectDay {
  project: ProjectRef
  activeMs: number
  sessions: WorkSession[]
  tasks: TaskView[]
  recap: RecapState
}

export interface Diagnostics {
  sources: Record<WorklogSource, { found: boolean; reason?: string; sessions?: number; notes?: string[]; /** Report source only: ISO time of the newest log event. */ lastEventAt?: string }>
  excludedProjects: number
  logProblems: Array<{ line: number; reason: 'malformed' | 'future-version' }>
  /** Cache-level problems (index load/save) that belong to no source; shown whichever sources are found. Absent when none. */
  general?: string[]
  indexing: { done: boolean; percent: number }
}

export interface DayPayload {
  date: string
  timeZone: string
  dayStart: number
  dayEnd: number
  /** Sum of the shown projects' active time ("agent time"): projects that ran at the same time count twice, so it can exceed 24 h. */
  activeMs: number
  /** Wall-clock active time: the union of the shown projects' session minutes, never more than the day's length. */
  wallActiveMs: number
  projects: ProjectDay[]
  /** Projects the caller hid (the unattributed pseudo-project is counted in `unattributedCount` instead, unless shown and hidden by key). */
  hiddenCount: number
  /** The keys behind `hiddenCount` (so the page can tell which saved hidden keys matched nothing). */
  hiddenKeys?: string[]
  /** Chats of the `cursor (no workspace)` pseudo-project on this day, whether or not they are shown. */
  unattributedCount: number
  diagnostics: Diagnostics
  /** True when the request's inline time budget left older history unread; refetch once the background pass has caught up. */
  partial: boolean
  generatedAt: string
}

/** `status.json`: a cheap change stamp plus per-source availability (stat calls only; never starts a recap). */
export interface StatusPayload {
  /** Changes whenever source data or indexing state changes; the browser reloads its page only then. */
  stamp: string
  sources: Diagnostics['sources']
  indexing: Diagnostics['indexing']
  reportLog: { path: string; exists: boolean; lastEventAt?: string }
}

/** One line of the agent-written report log (Decision 4). Exactly these keys are ever written. */
export interface WorklogEvent {
  schemaVersion: 1
  id: string
  taskID: string
  /** ISO 8601 UTC. */
  timestamp: string
  kind: 'task.started' | 'task.reported' | 'task.archived'
  project: { name: string; path: string }
  taskTitle?: string
  source: { tool: string; sessionID?: string }
  summary?: string
}

export type LogProblem = Diagnostics['logProblems'][number]

/** Request-level facts a multi-day payload carries next to its numbers. */
export interface RangeMeta {
  diagnostics: Diagnostics
  partial: boolean
  /** Distinct hidden projects active in the range (the unattributed pseudo-project is counted in `unattributedCount` instead). */
  hiddenCount: number
  /** The keys behind `hiddenCount`. */
  hiddenKeys?: string[]
  /** Distinct chats of the `cursor (no workspace)` pseudo-project in the range, whether or not they are shown. */
  unattributedCount: number
  generatedAt: string
}

/** The day's recap on a Week row: the ready project recaps joined (no extra model call), with the day's top task titles as the fallback. */
export interface WeekDayRecap {
  status: RecapState['status']
  /** The ready recaps of the day's shown projects, joined with a space. */
  text?: string
  reason?: string
  /** Up to 3 task titles of the day, newest first; present whenever status is not `none` (also with a ready recap). */
  titles?: string[]
}

export interface WeekDay {
  date: string
  /** The day's local bounds (a DST day is 23 h or 25 h long): the chart places session bars on this track. */
  dayStart: number
  dayEnd: number
  /** Same value as `day.json`'s `activeMs` (sum across projects). */
  activeMs: number
  /** Union of the shown projects' minutes: the number the Week chart leads with. */
  wallActiveMs: number
  sessions: Array<{ projectKey: string; start: number; end: number }>
  /** Set by the service (finished days only get more than `none`). */
  recap?: WeekDayRecap
}

export interface ProjectShare { project: ProjectRef; activeMs: number; share: number }

export interface WeekPayload extends RangeMeta {
  /** Monday. */
  start: string
  /** Sunday. */
  end: string
  timeZone: string
  activeMs: number
  wallActiveMs: number
  /** Exactly 7 entries, Monday first. */
  days: WeekDay[]
  totals: ProjectShare[]
  /** Done tasks of the week, reported first, then newest first. */
  shipped: TaskView[]
}

/** 'month': from the 1st of the current local month (the dashboard's "this month" period). */
export type InsightsRange = '7' | '30' | 'month' | '90' | 'all'
/** The dashboard's provider filter: only passive sessions of this tool (reported tasks are kept either way). */
export type SessionSourceFilter = 'claude' | 'cursor'

export interface InsightsProject extends ProjectShare { activeDays: number }

export interface InsightsPayload extends RangeMeta {
  range: InsightsRange
  /** First and last day of the range (`all` starts at the earliest indexed day). */
  from: string
  to: string
  timeZone: string
  /** Sum across projects (the shares' denominator). */
  totalActiveMs: number
  wallActiveMs: number
  byProject: InsightsProject[]
  /** Exactly 182 days, oldest first, ending today. `activeMs` is the per-project sum, `wallActiveMs` the union. */
  heatmap: Array<{ date: string; activeMs: number; wallActiveMs: number }>
  /** `range=all` only: true when the history reaches the lookback cap, so older activity is not shown. */
  capped?: boolean
  /** First day that is looked at when `capped` (older days are ignored). */
  cappedFromDay?: string
  /** Present when a project was requested but has no detail: why (the name is a display name, never the key path). */
  missingProject?: { state: 'hidden' | 'outside-range' | 'none'; name: string }
  /** Present when the requested project was active in the range. */
  project?: { project: ProjectRef; activeMs: number; activeDays: number; daily: Array<{ date: string; activeMs: number }>; tasks: TaskView[] }
}
