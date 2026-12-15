import React from 'react'
import { Box, Text } from 'ink'
import { estimateMark, estimateNote, formatCost, formatTokens } from '../format.js'
import type { ProjectSummary } from '../types.js'
import { type PlanUsage } from '../plan-usage.js'
import { planDisplayName } from '../plans.js'
import {
  DIM,
  GOLD,
  ORANGE,
  PANEL_COLORS,
  PERIODS,
  PERIOD_LABELS,
  PLAN_BAR_WIDTH,
  PROVIDER_COLORS,
  getProviderDisplayName,
  renderPlanBar,
  type Period,
  type View,
} from './_shared.js'

export function Overview({ projects, label, width, planUsage }: { projects: ProjectSummary[]; label: string; width: number; planUsage?: PlanUsage }) {
  const totalCost = projects.reduce((s, p) => s + p.totalCostUSD, 0)
  const estimatedCost = projects.reduce((s, p) => s + (p.estimatedCostUSD ?? 0), 0)
  const totalCalls = projects.reduce((s, p) => s + p.totalApiCalls, 0)
  const totalSessions = projects.reduce((s, p) => s + p.sessions.length, 0)
  const allSessions = projects.flatMap(p => p.sessions)
  const totalInput = allSessions.reduce((s, sess) => s + sess.totalInputTokens, 0)
  const totalOutput = allSessions.reduce((s, sess) => s + sess.totalOutputTokens, 0)
  const totalCacheRead = allSessions.reduce((s, sess) => s + sess.totalCacheReadTokens, 0)
  const totalCacheWrite = allSessions.reduce((s, sess) => s + sess.totalCacheWriteTokens, 0)
  const allInputTokens = totalInput + totalCacheRead + totalCacheWrite
  const cacheHit = allInputTokens > 0
    ? (totalCacheRead / allInputTokens) * 100 : 0
  const planLabel = planUsage ? `${planDisplayName(planUsage.plan.id)}: ${formatCost(planUsage.spentApiEquivalentUsd)} API-equivalent vs ${formatCost(planUsage.budgetUsd)} plan` : ''
  const planPct = planUsage ? `${planUsage.percentUsed.toFixed(1)}%` : ''
  const planColor = planUsage
    ? planUsage.status === 'over'
      ? '#F55B5B'
      : planUsage.status === 'near'
        ? ORANGE
        : '#5BF58C'
    : DIM

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={PANEL_COLORS.overview} paddingX={1} width={width}>
      <Text wrap="truncate-end">
        <Text bold color={ORANGE}>sessiontrace</Text>
        <Text dimColor>  {label}</Text>
      </Text>
      <Text wrap="truncate-end">
        <Text bold color={GOLD}>{estimateMark(estimatedCost)}{formatCost(totalCost)}</Text>
        <Text dimColor> cost{estimateNote(estimatedCost)}   </Text>
        <Text bold>{totalCalls.toLocaleString()}</Text>
        <Text dimColor> calls   </Text>
        <Text bold>{String(totalSessions)}</Text>
        <Text dimColor> sessions   </Text>
        <Text bold>{cacheHit.toFixed(1)}%</Text>
        <Text dimColor> cache hit</Text>
      </Text>
      <Text dimColor wrap="truncate-end">
        {formatTokens(totalInput)} in   {formatTokens(totalOutput)} out   {formatTokens(totalCacheRead)} cached   {formatTokens(totalCacheWrite)} written
      </Text>
      {planUsage && (
        <>
          <Text wrap="truncate-end">
            <Text color={planColor}>{planLabel}</Text>
            <Text>  </Text>
            <Text color={planColor}>{renderPlanBar(planUsage.percentUsed, PLAN_BAR_WIDTH)}</Text>
            <Text> </Text>
            <Text bold color={planColor}>{planPct}</Text>
          </Text>
          <Text dimColor wrap="truncate-end">
            {planUsage.status === 'under'
              ? `Well within plan. Projected month: ${formatCost(planUsage.projectedMonthUsd)} (reset in ${planUsage.daysUntilReset} days).`
              : planUsage.status === 'near'
                ? `Approaching plan limit. Projected month: ${formatCost(planUsage.projectedMonthUsd)} (reset in ${planUsage.daysUntilReset} days).`
                : `${(planUsage.spentApiEquivalentUsd / Math.max(planUsage.budgetUsd, 1)).toFixed(1)}x your subscription value. Projected month: ${formatCost(planUsage.projectedMonthUsd)} (reset in ${planUsage.daysUntilReset} days).`}
          </Text>
        </>
      )}
    </Box>
  )
}

export function PeriodTabs({ active, providerName, showProvider }: { active: Period; providerName?: string; showProvider?: boolean }) {
  return (
    <Box justifyContent="space-between" paddingX={1}>
      <Box gap={1}>
        {PERIODS.map(p => (
          <Text key={p} bold={active === p} color={active === p ? ORANGE : DIM}>
            {active === p ? `[ ${PERIOD_LABELS[p]} ]` : `  ${PERIOD_LABELS[p]}  `}
          </Text>
        ))}
      </Box>
      {showProvider && providerName && (
        <Box><Text color={DIM}>|  </Text><Text color={ORANGE} bold>[p]</Text><Text bold color={PROVIDER_COLORS[providerName] ?? ORANGE}> {getProviderDisplayName(providerName)}</Text></Box>
      )}
    </Box>
  )
}

export function StatusBar({ width, showProvider, view, findingCount, optimizeAvailable, compareAvailable }: { width: number; showProvider?: boolean; view?: View; findingCount?: number; optimizeAvailable?: boolean; compareAvailable?: boolean }) {
  const isOptimize = view === 'optimize'
  return (
    <Box borderStyle="round" borderColor={DIM} width={width} justifyContent="center" paddingX={1}>
      <Text>
        {isOptimize
          ? <><Text color={ORANGE} bold>b</Text><Text dimColor> back   </Text></>
          : <><Text color={ORANGE} bold>{'<'}</Text><Text color={ORANGE}>{'>'}</Text><Text dimColor> switch   </Text></>}
        <Text color={ORANGE} bold>q</Text><Text dimColor> quit   </Text>
        <Text color={ORANGE} bold>1</Text><Text dimColor> today   </Text>
        <Text color={ORANGE} bold>2</Text><Text dimColor> week   </Text>
        <Text color={ORANGE} bold>3</Text><Text dimColor> 30 days   </Text>
        <Text color={ORANGE} bold>4</Text><Text dimColor> month   </Text>
        <Text color={ORANGE} bold>5</Text><Text dimColor> all time</Text>
        {!isOptimize && optimizeAvailable && findingCount != null && findingCount > 0 && (
          <><Text dimColor>   </Text><Text color={ORANGE} bold>o</Text><Text dimColor> optimize</Text><Text color="#F55B5B"> ({findingCount})</Text></>
        )}
        {!isOptimize && compareAvailable && (
          <><Text dimColor>   </Text><Text color={ORANGE} bold>c</Text><Text dimColor> compare</Text></>
        )}
        {!isOptimize && (<><Text dimColor>   </Text><Text color={ORANGE} bold>t</Text><Text dimColor> timeline</Text></>)}
        {showProvider && (<><Text dimColor>   </Text><Text color={ORANGE} bold>p</Text><Text dimColor> provider</Text></>)}
      </Text>
    </Box>
  )
}
