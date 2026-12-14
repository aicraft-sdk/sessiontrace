import React from 'react'
import { Box, Text } from 'ink'
import type { ProjectSummary } from './types.js'
import { formatCost, formatTokens } from './format.js'
import { aggregateProjectIntoDays } from './day-aggregator.js'
import { shortProject } from './project-path.js'

const ORANGE = '#FF8C42'
const DIM = '#555555'
const GOLD = '#FFD700'
const PROJECT_COLOR = '#5BF5A0'

const COL_DATE = 10
const COL_COST = 9
const COL_CALLS = 7
const COL_TOKENS = 9

/// Per-project daily drilldown view (issue #93). Renders one row per day with
/// date, calls, cost, and total tokens (in + out). Reuses
/// aggregateProjectIntoDays so totals reconcile with the parent dashboard.
export function ProjectDrilldown({ project, width }: { project: ProjectSummary; width: number }) {
  const days = aggregateProjectIntoDays(project)

  if (days.length === 0) {
    return (
      <Box flexDirection="column" borderStyle="round" borderColor={PROJECT_COLOR} paddingX={1} width={width}>
        <Text bold color={PROJECT_COLOR}>{shortProject(project.project)}</Text>
        <Text dimColor>No usage data for this project.</Text>
        <Text dimColor>Press <Text color={ORANGE} bold>esc</Text> to return.</Text>
      </Box>
    )
  }

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={PROJECT_COLOR} paddingX={1} width={width}>
      <Text wrap="truncate-end">
        <Text bold color={PROJECT_COLOR}>{shortProject(project.project)}</Text>
        <Text dimColor>  per-day breakdown ({days.length} day{days.length === 1 ? '' : 's'})</Text>
      </Text>
      <Text dimColor wrap="truncate-end">
        {'date'.padEnd(COL_DATE)}
        {'calls'.padStart(COL_CALLS)}
        {'cost'.padStart(COL_COST)}
        {'tokens'.padStart(COL_TOKENS)}
      </Text>
      {days.map((d) => {
        const tokens = d.inputTokens + d.outputTokens + d.cacheReadTokens + d.cacheWriteTokens
        return (
          <Text key={d.date} wrap="truncate-end">
            <Text dimColor>{d.date.padEnd(COL_DATE)}</Text>
            <Text>{String(d.calls).padStart(COL_CALLS)}</Text>
            <Text color={GOLD}>{formatCost(d.cost).padStart(COL_COST)}</Text>
            <Text>{formatTokens(tokens).padStart(COL_TOKENS)}</Text>
          </Text>
        )
      })}
      <Text> </Text>
      <Text dimColor>Press <Text color={ORANGE} bold>esc</Text> to return.</Text>
      <Text dimColor wrap="truncate-end">{`Total: ${formatCost(project.totalCostUSD)} across ${project.sessions.length} session${project.sessions.length === 1 ? '' : 's'}`}</Text>
      <Text color={DIM}>{' '}</Text>
    </Box>
  )
}
