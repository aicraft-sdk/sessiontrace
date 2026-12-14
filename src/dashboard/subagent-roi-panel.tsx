/**
 * SubagentRoiPanel — self-loading Ink TUI panel for subagent ROI.
 *
 * Rendered as a sub-panel appended to OptimizeView.
 * Loads data via queryEvents + computeSubagentRoi on mount.
 * Shows top-10 highest-spend subagents with outcomeUsed flag.
 *
 * Pattern: 3-state async (loading / error / data) matching cache-panel.tsx.
 * No changes to index.tsx state, hotkeys, or imports.
 */

import React, { useState, useEffect } from 'react'
import { Box, Text } from 'ink'
import { formatCost } from '../format.js'
import { computeSubagentRoi, type SubagentRoiRow } from '../optimize/subagent-roi.js'
import { queryEvents } from '../timeline/index/query.js'
import { attributeCosts } from '../timeline/cost-attribution.js'
import { FALLBACK_PRICING } from '../models.js'
import { DIM, GOLD, ORANGE } from './_shared.js'

const GREEN = '#5BF5A0'
const RED = '#F55B5B'
const AMBER = '#F59E0B'

function outcomeColor(row: SubagentRoiRow): string {
  if (row.toolCalls === 0) return AMBER
  return row.outcomeUsed ? GREEN : RED
}

function outcomeSymbol(row: SubagentRoiRow): string {
  if (row.toolCalls === 0) return '~'
  return row.outcomeUsed ? '✓' : '✗'
}

export function SubagentRoiPanel({ width }: { width: number }) {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [rows, setRows] = useState<SubagentRoiRow[] | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setRows(null)

    try {
      const events = queryEvents({ limit: 10000 })
      const costMap = attributeCosts(events, FALLBACK_PRICING)
      // costMap values are CostEntry objects; extract costUSD for the heuristic
      const simpleMap = new Map<string, number>(
        Array.from(costMap.entries()).map(([k, v]) => [k, v.costUSD])
      )
      const result = computeSubagentRoi(events, simpleMap)
      if (!cancelled) {
        setRows(result)
        setLoading(false)
      }
    } catch (e) {
      if (!cancelled) {
        setError((e as Error).message ?? 'Unknown error')
        setLoading(false)
      }
    }

    return () => { cancelled = true }
  }, [])

  if (loading) {
    return (
      <Box paddingX={1} width={width} marginTop={1}>
        <Text dimColor>Loading subagent ROI...</Text>
      </Box>
    )
  }

  if (error) {
    return (
      <Box paddingX={1} width={width} marginTop={1}>
        <Text color={RED}>ROI error: {error}</Text>
      </Box>
    )
  }

  const data = rows ?? []

  return (
    <Box flexDirection="column" width={width} marginTop={1}>
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={ORANGE}
        paddingX={1}
        width={width}
      >
        <Text bold color={ORANGE}>Subagent ROI  <Text dimColor>(heuristic — output-overlap detection)</Text></Text>
        {data.length === 0 && (
          <Text dimColor>No Task/Agent spawns found in indexed events.</Text>
        )}
        {data.map((row, i) => (
          <Text key={row.taskNodeId} wrap="truncate-end">
            <Text color={GOLD}>{String(i + 1).padStart(2)}. </Text>
            <Text>{row.label.slice(0, 22).padEnd(22)} </Text>
            <Text color={GOLD}>{formatCost(row.costUSD)}</Text>
            <Text dimColor>  {row.toolCalls}calls  {Math.round(row.durationMs / 1000)}s  d{row.depth}  </Text>
            <Text color={outcomeColor(row)}>{outcomeSymbol(row)}</Text>
          </Text>
        ))}
      </Box>
      <Box flexDirection="row" gap={2} paddingX={1} width={width}>
        <Text dimColor>ROI: </Text>
        <Text color={GREEN}>✓ used</Text>
        <Text color={RED}>✗ unused</Text>
        <Text color={AMBER}>~ unknown</Text>
      </Box>
    </Box>
  )
}
