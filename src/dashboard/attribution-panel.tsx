import React from 'react'
import { Box, Text } from 'ink'
import type { ProjectSummary } from '../types.js'
import { formatCost, formatTokens } from '../format.js'
import { DIM, ORANGE, GOLD } from './_shared.js'

export type AttributionRow = {
  tag: string
  sessions: number
  tokensIn: number
  tokensOut: number
  costUSD: number
  pct: number
}

/**
 * Pure function — no I/O. Takes parsed sessions and returns attribution rows
 * bucketed by tag. Sessions with multiple tags are counted in each tag's bucket.
 * Sessions with no tags (empty or undefined) go into the '(untagged)' bucket.
 * Sorted desc by costUSD; '(untagged)' always last.
 */
export function buildTagAttribution(projects: ProjectSummary[]): AttributionRow[] {
  const buckets = new Map<string, { sessions: number; tokensIn: number; tokensOut: number; costUSD: number }>()

  function ensureBucket(tag: string) {
    if (!buckets.has(tag)) {
      buckets.set(tag, { sessions: 0, tokensIn: 0, tokensOut: 0, costUSD: 0 })
    }
    return buckets.get(tag)!
  }

  for (const project of projects) {
    for (const session of project.sessions) {
      const tags = session.tags && session.tags.length > 0 ? session.tags : ['(untagged)']
      for (const tag of tags) {
        const bucket = ensureBucket(tag)
        bucket.sessions++
        bucket.tokensIn += session.totalInputTokens
        bucket.tokensOut += session.totalOutputTokens
        bucket.costUSD += session.totalCostUSD
      }
    }
  }

  // M2: denominator is the true pre-bucketing project total so that pct values
  // for multi-tagged sessions can exceed 100% and the sum reflects double-counting.
  const totalCostUSD = projects.reduce((s, p) => s + p.totalCostUSD, 0)

  const tagged: AttributionRow[] = []
  const untaggedRows: AttributionRow[] = []

  for (const [tag, b] of buckets.entries()) {
    const row: AttributionRow = {
      tag,
      sessions: b.sessions,
      tokensIn: b.tokensIn,
      tokensOut: b.tokensOut,
      costUSD: b.costUSD,
      pct: totalCostUSD > 0 ? (b.costUSD / totalCostUSD) * 100 : 0,
    }
    if (tag === '(untagged)') {
      untaggedRows.push(row)
    } else {
      tagged.push(row)
    }
  }

  tagged.sort((a, b) => b.costUSD - a.costUSD)
  return [...tagged, ...untaggedRows]
}

function colW(width: number): { tag: number; sessions: number; tokensIn: number; tokensOut: number; cost: number; pct: number } {
  const base = Math.max(40, width - 4)
  const tag = Math.max(12, Math.min(24, Math.floor(base * 0.25)))
  const rest = base - tag
  const sessions = Math.floor(rest * 0.10)
  const tokensIn = Math.floor(rest * 0.18)
  const tokensOut = Math.floor(rest * 0.18)
  const cost = Math.floor(rest * 0.20)
  const pct = rest - sessions - tokensIn - tokensOut - cost
  return { tag, sessions, tokensIn, tokensOut, cost, pct }
}

function fitCell(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) : s.padEnd(n)
}

export function AttributionPanel({ rows, width }: { rows: AttributionRow[]; width: number }) {
  const cols = colW(width)
  // H5: reliable heuristic — if pct sum exceeds 100.5%, multi-tag double-counting
  // definitely occurred. Single-tag sessions sum to exactly 100%; 0.5% buffer
  // absorbs floating-point drift without masking real multi-tag scenarios.
  const hasMultiTag = rows.reduce((s, r) => s + r.pct, 0) > 100.5

  const header = (
    <Text>
      <Text bold color={ORANGE}>{fitCell('Tag', cols.tag)}</Text>
      <Text dimColor>{fitCell('Sess', cols.sessions)}</Text>
      <Text dimColor>{fitCell('Tokens In', cols.tokensIn)}</Text>
      <Text dimColor>{fitCell('Tokens Out', cols.tokensOut)}</Text>
      <Text dimColor>{fitCell('Cost USD', cols.cost)}</Text>
      <Text dimColor>{fitCell('% Total', cols.pct)}</Text>
    </Text>
  )

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={ORANGE} paddingX={1} width={width}>
      <Text bold color={ORANGE}>Per-Tag Attribution</Text>
      {header}
      {rows.length === 0 && <Text dimColor>No sessions found.</Text>}
      {rows.map((row) => (
        <Text key={row.tag} wrap="truncate-end">
          <Text color={row.tag === '(untagged)' ? DIM : GOLD}>{fitCell(row.tag, cols.tag)}</Text>
          <Text>{fitCell(String(row.sessions), cols.sessions)}</Text>
          <Text>{fitCell(formatTokens(row.tokensIn), cols.tokensIn)}</Text>
          <Text>{fitCell(formatTokens(row.tokensOut), cols.tokensOut)}</Text>
          <Text>{fitCell(formatCost(row.costUSD), cols.cost)}</Text>
          <Text>{fitCell(row.pct.toFixed(1) + '%', cols.pct)}</Text>
        </Text>
      ))}
      <Box marginTop={1}>
        <Text dimColor>Press b or esc to return.{hasMultiTag ? ' * Sessions with multiple tags counted in each bucket. Sum may exceed total.' : ''}</Text>
      </Box>
    </Box>
  )
}
