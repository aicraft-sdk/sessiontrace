// Local-day arithmetic for the work log (Decision 7). Day bounds use the
// server process's local time zone, so DST days are 23 h / 25 h.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export interface ParsedDate { y: number; m: number; d: number; date: string }

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function fmt(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${pad(m)}-${pad(d)}`
}

/** Strict `YYYY-MM-DD` parser (regex plus calendar round-trip); null when invalid. */
export function parseDateParam(s: string | null | undefined): ParsedDate | null {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return null
  const y = Number(s.slice(0, 4))
  const m = Number(s.slice(5, 7))
  const d = Number(s.slice(8, 10))
  const probe = new Date(y, m - 1, d)
  if (probe.getFullYear() !== y || probe.getMonth() !== m - 1 || probe.getDate() !== d) return null
  return { y, m, d, date: s }
}

function mustParse(date: string): ParsedDate {
  const p = parseDateParam(date)
  if (!p) throw new Error(`invalid date: ${date}`)
  return p
}

export function localDayBounds(date: string): { start: number; end: number } {
  const { y, m, d } = mustParse(date)
  return { start: new Date(y, m - 1, d).getTime(), end: new Date(y, m - 1, d + 1).getTime() }
}

/** Local `YYYY-MM-DD` of an epoch-ms instant. */
export function dayKey(ms: number): string {
  const t = new Date(ms)
  return fmt(t.getFullYear(), t.getMonth() + 1, t.getDate())
}

export function addDays(date: string, n: number): string {
  const { y, m, d } = mustParse(date)
  const t = new Date(y, m - 1, d + n)
  return fmt(t.getFullYear(), t.getMonth() + 1, t.getDate())
}

/** Monday of the calendar week containing `date`. */
export function weekStart(date: string): string {
  const { y, m, d } = mustParse(date)
  const dow = new Date(y, m - 1, d).getDay() // 0 = Sunday
  return addDays(date, -((dow + 6) % 7))
}

export function minuteFloor(ms: number): number {
  return ms - (ms % 60_000)
}
