import React from 'react'
import { Box, Text } from 'ink'
import { formatCost, formatTokens } from '../format.js'
import type { ProjectSummary } from '../types.js'
import { type WasteFinding, type WasteAction } from '../optimize.js'
import {
  DIM,
  GOLD,
  IMPACT_PANEL_COLORS,
  ORANGE,
} from './_shared.js'
import { SubagentRoiPanel } from './subagent-roi-panel.js'

const GRADE_COLORS: Record<string, string> = { A: '#5BF5A0', B: '#5BF5A0', C: GOLD, D: ORANGE, F: '#F55B5B' }

// Extracted as a pure function (rather than inlined in the component) so the
// line-split logic is directly unit-testable without an Ink renderer.
// HIGH #6: the 'settings-json' branch must be purely additive — 'paste' keeps
// its original single-block rendering ([action.text]), not a newline split.
export function actionLines(action: WasteAction): string[] {
  if (action.type === 'file-content') return action.content.split('\n')
  if (action.type === 'settings-json') return [JSON.stringify(action.patch)]
  if (action.type === 'command') return action.text.split('\n')
  return [action.text]
}

function FindingAction({ action }: { action: WasteAction }) {
  const lines = actionLines(action)
  return (<><Text dimColor>{action.label}</Text>{lines.map((line, i) => <Text key={i} color="#5BF5E0">  {line}</Text>)}</>)
}

function FindingPanel({ index, finding, costRate, width }: { index: number; finding: WasteFinding; costRate: number; width: number }) {
  const costSaved = finding.tokensSaved * costRate
  const color = IMPACT_PANEL_COLORS[finding.impact] ?? DIM
  const label = finding.impact.charAt(0).toUpperCase() + finding.impact.slice(1)
  const trendBadge = finding.trend === 'improving' ? ' improving ↓' : ''
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={color} paddingX={1} width={width}>
      <Text wrap="truncate-end">
        <Text bold>{index}. {finding.title}</Text>
        <Text>  </Text>
        <Text color={color}>{label}</Text>
        {trendBadge && <Text color="#5BF5A0">{trendBadge}</Text>}
      </Text>
      <Text dimColor wrap="wrap">{finding.explanation}</Text>
      <Text color={GOLD}>Savings: ~{formatTokens(finding.tokensSaved)} tokens (~{formatCost(costSaved)})</Text>
      <Text> </Text>
      <FindingAction action={finding.fix} />
    </Box>
  )
}

export function OptimizeView({ findings, costRate, projects, label, width, healthScore, healthGrade }: { findings: WasteFinding[]; costRate: number; projects: ProjectSummary[]; label: string; width: number; healthScore: number; healthGrade: string }) {
  const periodCost = projects.reduce((s, p) => s + p.totalCostUSD, 0)
  const totalTokens = findings.reduce((s, f) => s + f.tokensSaved, 0)
  const totalCost = totalTokens * costRate
  const pctRaw = periodCost > 0 ? (totalCost / periodCost) * 100 : 0
  const pct = pctRaw >= 1 ? pctRaw.toFixed(0) : pctRaw.toFixed(1)
  const gradeColor = GRADE_COLORS[healthGrade] ?? DIM
  return (
    <Box flexDirection="column" width={width}>
      <Box flexDirection="column" borderStyle="round" borderColor={ORANGE} paddingX={1} width={width}>
        <Text wrap="truncate-end">
          <Text bold color={ORANGE}>sessiontrace Optimize</Text>
          <Text dimColor>  {label}   Setup: </Text>
          <Text bold color={gradeColor}>{healthGrade}</Text>
          <Text dimColor> ({healthScore}/100)</Text>
        </Text>
        <Text color="#5BF5A0" wrap="truncate-end">Savings: ~{formatTokens(totalTokens)} tokens (~{formatCost(totalCost)}, ~{pct}% of spend)</Text>
      </Box>
      {findings.map((f, i) => <FindingPanel key={i} index={i + 1} finding={f} costRate={costRate} width={width} />)}
      <Box paddingX={1} width={width}><Text dimColor>Token estimates are approximate.</Text></Box>
      <SubagentRoiPanel width={width} />
    </Box>
  )
}
