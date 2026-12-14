/**
 * CachePanel — Ink TUI panel for the cache efficiency report.
 * Hotkey: C (uppercase) from dashboard view.
 * Return: b or esc.
 *
 * Follows the same structure as optimize-view.tsx (63-LOC pattern).
 */

import React from 'react'
import { Box, Text } from 'ink'
import { formatCost, formatTokens } from '../format.js'
import type { CacheReport } from '../optimize/cache-report.js'
import { DIM, GOLD, ORANGE } from './_shared.js'

const GREEN = '#5BF5A0'

// Truncate a sessionId to 12 chars for display.
// UUID session IDs are always ≥36 chars; the padEnd branch never fires in production.
function shortSess(id: string): string {
  return id.slice(0, 12)
}

export function CachePanel({ report, width }: { report: CacheReport; width: number }) {
  const hitPct = (report.cacheHitRate * 100).toFixed(1)

  return (
    <Box flexDirection="column" width={width}>
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={ORANGE}
        paddingX={1}
        width={width}
      >
        <Text bold color={ORANGE}>Cache Efficiency Report</Text>
        <Text>
          <Text dimColor>Hit rate:     </Text>
          <Text bold color={GOLD}>{hitPct}%</Text>
        </Text>
        <Text>
          <Text dimColor>Cache reads:  </Text>
          <Text>{formatTokens(report.totalCacheReads)} tokens</Text>
        </Text>
        <Text>
          <Text dimColor>Cache writes: </Text>
          <Text>{formatTokens(report.totalCacheCreations)} tokens</Text>
        </Text>
        <Text>
          <Text dimColor>$ saved:      </Text>
          <Text color={GREEN}>{formatCost(report.cacheSavingsUSD)}</Text>
          <Text dimColor> (vs no-cache baseline)</Text>
        </Text>
      </Box>

      {report.hottestSessions.length > 0 && (
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor={DIM}
          paddingX={1}
          width={width}
          marginTop={1}
        >
          <Text bold dimColor>Top Sessions by Cache Reads</Text>
          {report.hottestSessions.map((sess) => (
            <Text key={sess.sessionId} wrap="truncate-end">
              <Text color={GOLD}>{shortSess(sess.sessionId)}</Text>
              <Text dimColor>  reads: </Text>
              <Text>{formatTokens(sess.cacheReads)}</Text>
              <Text dimColor>  writes: </Text>
              <Text>{formatTokens(sess.cacheCreations)}</Text>
              <Text dimColor>  savings: </Text>
              <Text color={GREEN}>{formatCost(sess.savingsUSD)}</Text>
            </Text>
          ))}
        </Box>
      )}

      {report.hottestSessions.length === 0 && (
        <Box paddingX={1} width={width} marginTop={1}>
          <Text dimColor>No cache activity found in indexed events.</Text>
        </Box>
      )}

      <Box paddingX={1} width={width}>
        <Text dimColor>Pricing heuristic: claude-sonnet-4-6 rates. Press b or esc to return.</Text>
      </Box>
    </Box>
  )
}
