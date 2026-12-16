import React from 'react'
import { Text } from 'ink'
import { estimateMark, formatCost, formatTokens } from '../format.js'
import type { ProjectSummary } from '../types.js'
import { type ContextBudget } from '../context-budget.js'
import { shortProject } from '../project-path.js'
import {
  DIM,
  GOLD,
  ORANGE,
  PANEL_COLORS,
  PANEL_CHROME,
  HBar,
  Panel,
  fit,
} from './_shared.js'

const PROJECT_COL_AVG = 7
const PROJECT_COL_BASE_WIDTH = 30
const PROJECT_COL_WITH_OVERHEAD_WIDTH = 40

export function ProjectBreakdown({ projects, pw, bw, budgets, cursorIndex }: { projects: ProjectSummary[]; pw: number; bw: number; budgets?: Map<string, ContextBudget>; cursorIndex?: number }) {
  const maxCost = Math.max(...projects.map(p => p.totalCostUSD))
  const hasBudgets = budgets && budgets.size > 0
  const nw = Math.max(8, pw - bw - (hasBudgets ? PROJECT_COL_WITH_OVERHEAD_WIDTH : PROJECT_COL_BASE_WIDTH))
  return (
    <Panel title="By Project" color={PANEL_COLORS.project} width={pw}>
      <Text dimColor wrap="truncate-end">
        {''.padEnd(bw + 1 + nw)}{'cost'.padStart(8)}{'avg/s'.padStart(PROJECT_COL_AVG)}{'sess'.padStart(6)}{hasBudgets ? 'overhead'.padStart(10) : ''}
      </Text>
      {projects.slice(0, 8).map((project, i) => {
        const budget = budgets?.get(project.project)
        const avgCost = project.sessions.length > 0
          ? formatCost(project.totalCostUSD / project.sessions.length)
          : '-'
        const isFocused = cursorIndex === i
        const namePrefix = isFocused ? '> ' : '  '
        const nameWidth = nw - namePrefix.length
        return (
          <Text key={`${project.project}-${i}`} wrap="truncate-end">
            <HBar value={project.totalCostUSD} max={maxCost} width={bw} />
            <Text color={isFocused ? ORANGE : DIM}> {namePrefix}{fit(shortProject(project.project), nameWidth)}</Text>
            <Text color={GOLD}>{(estimateMark(project.estimatedCostUSD) + formatCost(project.totalCostUSD)).padStart(8)}</Text>
            <Text color={GOLD}>{avgCost.padStart(PROJECT_COL_AVG)}</Text>
            <Text>{String(project.sessions.length).padStart(6)}</Text>
            {hasBudgets && <Text color="#7B9EF5">{(budget ? formatTokens(budget.total) : '-').padStart(10)}</Text>}
          </Text>
        )
      })}
    </Panel>
  )
}

const TOP_SESSIONS_DATE_LEN = 10
const TOP_SESSIONS_COST_COL = 8
const TOP_SESSIONS_CALLS_COL = 6

export function TopSessions({ projects, pw, bw }: { projects: ProjectSummary[]; pw: number; bw: number }) {
  const allSessions = projects.flatMap(p =>
    p.sessions.map(s => ({ ...s, projectName: p.project }))
  )
  const top = [...allSessions].sort((a, b) => b.totalCostUSD - a.totalCostUSD).slice(0, 5)

  if (top.length === 0) {
    return <Panel title="Top Sessions" color={PANEL_COLORS.sessions} width={pw}><Text dimColor>No sessions</Text></Panel>
  }

  const maxCost = top[0].totalCostUSD
  const nw = Math.max(8, pw - bw - TOP_SESSIONS_COST_COL - TOP_SESSIONS_CALLS_COL - 1 - PANEL_CHROME)

  return (
    <Panel title="Top Sessions" color={PANEL_COLORS.sessions} width={pw}>
      <Text dimColor wrap="truncate-end">{''.padEnd(bw + 1 + nw)}{'cost'.padStart(TOP_SESSIONS_COST_COL)}{'calls'.padStart(TOP_SESSIONS_CALLS_COL)}</Text>
      {top.map((session, i) => {
        const date = session.firstTimestamp
          ? session.firstTimestamp.slice(0, TOP_SESSIONS_DATE_LEN)
          : '----------'
        const label = `${date} ${shortProject(session.projectName)}`
        return (
          <Text key={`${session.sessionId}-${i}`} wrap="truncate-end">
            <HBar value={session.totalCostUSD} max={maxCost} width={bw} />
            <Text dimColor> {fit(label, nw - 1)}</Text>
            <Text color={GOLD}>{(estimateMark(session.estimatedCostUSD) + formatCost(session.totalCostUSD)).padStart(TOP_SESSIONS_COST_COL)}</Text>
            <Text>{String(session.apiCalls).padStart(TOP_SESSIONS_CALLS_COL)}</Text>
          </Text>
        )
      })}
    </Panel>
  )
}
