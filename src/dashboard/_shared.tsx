import React from 'react'
import { Box, Text } from 'ink'
import type { TaskCategory } from '../types.js'
import { DEFAULT_THEME } from './theme.js'

export type Period = 'today' | 'week' | '30days' | 'month' | 'all'
export type View = 'dashboard' | 'optimize' | 'compare' | 'timeline' | 'cache' | 'attribution' | 'diff'

export const PERIODS: Period[] = ['today', 'week', '30days', 'month', 'all']
export const PERIOD_LABELS: Record<Period, string> = {
  today: 'Today',
  week: '7 Days',
  '30days': '30 Days',
  month: 'This Month',
  all: 'All Time',
}

export const MIN_WIDE = 90
export const ORANGE = DEFAULT_THEME.orange
export const DIM = DEFAULT_THEME.dim
export const GOLD = DEFAULT_THEME.gold
export const PLAN_BAR_WIDTH = 10

export const LANG_DISPLAY_NAMES: Record<string, string> = {
  javascript: 'JavaScript', typescript: 'TypeScript', python: 'Python',
  rust: 'Rust', go: 'Go', java: 'Java', cpp: 'C++', c: 'C', csharp: 'C#',
  ruby: 'Ruby', php: 'PHP', swift: 'Swift', kotlin: 'Kotlin',
  html: 'HTML', css: 'CSS', scss: 'SCSS', json: 'JSON', yaml: 'YAML',
  sql: 'SQL', shell: 'Shell', shellscript: 'Shell Script', bash: 'Bash',
  typescriptreact: 'TSX', javascriptreact: 'JSX',
  markdown: 'Markdown', dockerfile: 'Dockerfile', toml: 'TOML',
}

export const PANEL_COLORS = DEFAULT_THEME.panel

export const PROVIDER_COLORS: Record<string, string> = DEFAULT_THEME.provider

export const CATEGORY_COLORS: Record<TaskCategory, string> = DEFAULT_THEME.category as Record<TaskCategory, string>

export const IMPACT_PANEL_COLORS: Record<string, string> = DEFAULT_THEME.impact

export const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  all: 'All',
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  pi: 'Pi',
}

export function getProviderDisplayName(name: string): string {
  return PROVIDER_DISPLAY_NAMES[name] ?? name
}

function toHex(r: number, g: number, b: number): string {
  return '#' + [r, g, b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('')
}

function lerp(a: number, b: number, t: number): number {
  return a + t * (b - a)
}

export function gradientColor(pct: number): string {
  if (pct <= 0.33) {
    const t = pct / 0.33
    return toHex(lerp(91, 245, t), lerp(158, 200, t), lerp(245, 91, t))
  }
  if (pct <= 0.66) {
    const t = (pct - 0.33) / 0.33
    return toHex(lerp(245, 255, t), lerp(200, 140, t), lerp(91, 66, t))
  }
  const t = (pct - 0.66) / 0.34
  return toHex(lerp(255, 245, t), lerp(140, 91, t), lerp(66, 91, t))
}

/** Returns { start: Date, end: Date }. NOTE: commands/_shared.ts has a same-named export returning { range, label } — different shape. */
export function getDateRange(period: Period): { start: Date; end: Date } {
  const now = new Date()
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999)
  switch (period) {
    case 'today': return { start: new Date(now.getFullYear(), now.getMonth(), now.getDate()), end }
    case 'week': return { start: new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7), end }
    case '30days': return { start: new Date(now.getFullYear(), now.getMonth(), now.getDate() - 30), end }
    case 'month': return { start: new Date(now.getFullYear(), now.getMonth(), 1), end }
    case 'all': return { start: new Date(0), end }
  }
}

export type Layout = { dashWidth: number; wide: boolean; halfWidth: number; barWidth: number }

export function getLayout(columns?: number): Layout {
  const termWidth = columns || parseInt(process.env['COLUMNS'] ?? '') || 80
  const dashWidth = Math.min(160, termWidth)
  const wide = dashWidth >= MIN_WIDE
  const halfWidth = wide ? Math.floor(dashWidth / 2) : dashWidth
  const inner = halfWidth - 4
  const barWidth = Math.max(6, Math.min(10, inner - 30))
  return { dashWidth, wide, halfWidth, barWidth }
}

export function HBar({ value, max, width }: { value: number; max: number; width: number }) {
  if (max === 0) return <Text color={DIM}>{'░'.repeat(width)}</Text>
  const filled = Math.round((value / max) * width)
  const fillChars: React.ReactNode[] = []
  for (let i = 0; i < Math.min(filled, width); i++) {
    fillChars.push(<Text key={i} color={gradientColor(i / width)}>{'█'}</Text>)
  }
  return (
    <Text>
      {fillChars}
      <Text color="#333333">{'░'.repeat(Math.max(width - filled, 0))}</Text>
    </Text>
  )
}

export const PANEL_CHROME = 4

export function Panel({ title, color, children, width }: { title: string; color: string; children: React.ReactNode; width: number }) {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={color} paddingX={1} width={width} overflowX="hidden">
      <Text bold color={color}>{title}</Text>
      {children}
    </Box>
  )
}

export function fit(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) : s.padEnd(n)
}

export function renderPlanBar(percentUsed: number, width: number): string {
  if (percentUsed <= 100) {
    const capped = Math.max(0, percentUsed)
    const filled = Math.round((capped / 100) * width)
    return `${'▓'.repeat(filled)}${'░'.repeat(Math.max(0, width - filled))}`
  }
  const factor = percentUsed / 100
  const chevrons = Math.min(4, Math.max(1, Math.floor(Math.log10(factor)) + 1))
  return `${'▓'.repeat(width)}${'▶'.repeat(chevrons)}`
}

export function Row({ wide, width, children }: { wide: boolean; width: number; children: React.ReactNode }) {
  if (wide) return <Box width={width}>{children}</Box>
  return <>{children}</>
}
