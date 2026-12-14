import type { WorkSession } from './types.js'

// Factory Log time rules (Decision 7): points at most 45 min apart form one
// session; a session starts 5 min before its first point (clipped at the day
// start) and ends at its last point. Pure: no I/O.
export const SESSION_GAP_MS = 45 * 60_000
export const SESSION_LEAD_MS = 5 * 60_000

export function sessionize(points: number[], projectKey: string, dayStart: number, dayEnd: number): WorkSession[] {
  const pts = [...new Set(points.filter((p) => p >= dayStart && p < dayEnd))].sort((a, b) => a - b)
  const out: WorkSession[] = []
  let last = -Infinity
  for (const p of pts) {
    const cur = out[out.length - 1]
    if (cur && p - last <= SESSION_GAP_MS) {
      cur.end = p
      cur.points++
    } else {
      out.push({ projectKey, start: Math.max(dayStart, p - SESSION_LEAD_MS), end: p, points: 1 })
    }
    last = p
  }
  return out
}

export const activeMs = (s: WorkSession[]): number => s.reduce((a, x) => a + (x.end - x.start), 0)
