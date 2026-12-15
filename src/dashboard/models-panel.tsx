import React from 'react'
import { Text } from 'ink'
import { estimateMark, formatCost, stripAnsi } from '../format.js'
import type { ProjectSummary } from '../types.js'
import {
  DIM,
  GOLD,
  LANG_DISPLAY_NAMES,
  PANEL_COLORS,
  HBar,
  Panel,
  fit,
} from './_shared.js'

const MODEL_COL_COST = 8
const MODEL_COL_CACHE = 7
const MODEL_COL_CALLS = 7
const MODEL_NAME_WIDTH = 14

export function ModelBreakdown({ projects, pw, bw }: { projects: ProjectSummary[]; pw: number; bw: number }) {
  const modelTotals: Record<string, { calls: number; costUSD: number; estimatedUSD: number; freshInput: number; cacheRead: number; cacheWrite: number }> = {}
  for (const project of projects) {
    for (const session of project.sessions) {
      for (const [model, data] of Object.entries(session.modelBreakdown)) {
        if (!modelTotals[model]) modelTotals[model] = { calls: 0, costUSD: 0, estimatedUSD: 0, freshInput: 0, cacheRead: 0, cacheWrite: 0 }
        modelTotals[model].calls += data.calls
        modelTotals[model].costUSD += data.costUSD
        modelTotals[model].estimatedUSD += data.estimatedCostUSD ?? 0
        modelTotals[model].freshInput += data.tokens.inputTokens
        modelTotals[model].cacheRead += data.tokens.cacheReadInputTokens
        modelTotals[model].cacheWrite += data.tokens.cacheCreationInputTokens
      }
    }
  }
  const sorted = Object.entries(modelTotals).sort(([, a], [, b]) => b.costUSD - a.costUSD)
  const maxCost = sorted[0]?.[1]?.costUSD ?? 0

  return (
    <Panel title="By Model" color={PANEL_COLORS.model} width={pw}>
      <Text dimColor wrap="truncate-end">{''.padEnd(bw + 1 + MODEL_NAME_WIDTH)}{'cost'.padStart(MODEL_COL_COST)}{'cache'.padStart(MODEL_COL_CACHE)}{'calls'.padStart(MODEL_COL_CALLS)}</Text>
      {sorted.map(([model, data], i) => {
        const totalInput = data.freshInput + data.cacheRead + data.cacheWrite
        const cacheHit = totalInput > 0 ? (data.cacheRead / totalInput) * 100 : 0
        const cacheLabel = totalInput > 0 ? `${cacheHit.toFixed(1)}%` : '-'
        return (
          <Text key={`${model}-${i}`} wrap="truncate-end">
            <HBar value={data.costUSD} max={maxCost} width={bw} />
            <Text> {fit(model, MODEL_NAME_WIDTH)}</Text>
            <Text color={GOLD}>{(estimateMark(data.estimatedUSD) + formatCost(data.costUSD)).padStart(MODEL_COL_COST)}</Text>
            <Text>{cacheLabel.padStart(MODEL_COL_CACHE)}</Text>
            <Text>{String(data.calls).padStart(MODEL_COL_CALLS)}</Text>
          </Text>
        )
      })}
    </Panel>
  )
}

export function ToolBreakdown({ projects, pw, bw, title, filterPrefix }: { projects: ProjectSummary[]; pw: number; bw: number; title?: string; filterPrefix?: string }) {
  const toolTotals: Record<string, number> = {}
  for (const project of projects) {
    for (const session of project.sessions) {
      for (const [tool, data] of Object.entries(session.toolBreakdown)) {
        if (filterPrefix) { if (!tool.startsWith(filterPrefix)) continue } else { if (tool.startsWith('lang:')) continue }
        toolTotals[tool] = (toolTotals[tool] ?? 0) + data.calls
      }
    }
  }
  const sorted = Object.entries(toolTotals).sort(([, a], [, b]) => b - a)
  const maxCalls = sorted[0]?.[1] ?? 0
  const nw = Math.max(6, pw - bw - 15)
  return (
    <Panel title={title ?? 'Core Tools'} color={PANEL_COLORS.tools} width={pw}>
      <Text dimColor wrap="truncate-end">{''.padEnd(bw + 1 + nw)}{'calls'.padStart(7)}</Text>
      {sorted.slice(0, 10).map(([tool, calls]) => {
        const raw = filterPrefix ? tool.slice(filterPrefix.length) : tool
        const display = filterPrefix ? (LANG_DISPLAY_NAMES[raw] ?? raw) : raw
        return (
          <Text key={tool} wrap="truncate-end">
            <HBar value={calls} max={maxCalls} width={bw} />
            <Text> {fit(stripAnsi(display), nw)}</Text>
            <Text>{String(calls).padStart(7)}</Text>
          </Text>
        )
      })}
    </Panel>
  )
}

/// Aggregates MCP call counts across all sessions in the given projects.
/// Returns rows sorted descending by call count. Exported for testing.
export function computeMcpBreakdown(projects: ProjectSummary[]): { server: string; calls: number }[] {
  const mcpTotals: Record<string, number> = {}
  for (const project of projects) {
    for (const session of project.sessions) {
      for (const [server, data] of Object.entries(session.mcpBreakdown)) {
        mcpTotals[server] = (mcpTotals[server] ?? 0) + data.calls
      }
    }
  }
  return Object.entries(mcpTotals)
    .sort(([, a], [, b]) => b - a)
    .map(([server, calls]) => ({ server, calls }))
}

export function McpBreakdown({ projects, pw, bw }: { projects: ProjectSummary[]; pw: number; bw: number }) {
  const sorted = computeMcpBreakdown(projects)
  if (sorted.length === 0) return <Panel title="MCP Servers" color={PANEL_COLORS.mcp} width={pw}><Text dimColor>No MCP usage</Text></Panel>
  const maxCalls = sorted[0]?.calls ?? 0
  const nw = Math.max(6, pw - bw - 15)
  return (
    <Panel title="MCP Servers" color={PANEL_COLORS.mcp} width={pw}>
      <Text dimColor wrap="truncate-end">{''.padEnd(bw + 1 + nw)}{'calls'.padStart(6)}</Text>
      {sorted.slice(0, 8).map(({ server, calls }) => (
        <Text key={server} wrap="truncate-end"><HBar value={calls} max={maxCalls} width={bw} /><Text> {fit(stripAnsi(server), nw)}</Text><Text>{String(calls).padStart(6)}</Text></Text>
      ))}
    </Panel>
  )
}

export function BashBreakdown({ projects, pw, bw }: { projects: ProjectSummary[]; pw: number; bw: number }) {
  const bashTotals: Record<string, number> = {}
  for (const project of projects) { for (const session of project.sessions) { for (const [cmd, data] of Object.entries(session.bashBreakdown)) { bashTotals[cmd] = (bashTotals[cmd] ?? 0) + data.calls } } }
  const sorted = Object.entries(bashTotals).sort(([, a], [, b]) => b - a)
  if (sorted.length === 0) return <Panel title="Shell Commands" color={PANEL_COLORS.bash} width={pw}><Text dimColor>No shell commands</Text></Panel>
  const maxCalls = sorted[0]?.[1] ?? 0
  const nw = Math.max(6, pw - bw - 15)
  return (
    <Panel title="Shell Commands" color={PANEL_COLORS.bash} width={pw}>
      <Text dimColor wrap="truncate-end">{''.padEnd(bw + 1 + nw)}{'calls'.padStart(7)}</Text>
      {sorted.slice(0, 10).map(([cmd, calls]) => (
        <Text key={cmd} wrap="truncate-end"><HBar value={calls} max={maxCalls} width={bw} /><Text> {fit(stripAnsi(cmd), nw)}</Text><Text>{String(calls).padStart(7)}</Text></Text>
      ))}
    </Panel>
  )
}
