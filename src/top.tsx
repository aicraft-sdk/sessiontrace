import React, { useState, useEffect } from 'react'
import { render, Box, Text, useApp, useInput, useWindowSize } from 'ink'
import type { LiveSessionRow, LivenessPartial, SessionStatus } from './live-sessions.js'
import { buildTopSnapshot } from './live-sessions.js'
import { CONTEXT_WARN_THRESHOLD, CONTEXT_CRITICAL_THRESHOLD } from './context-usage.js'
import type { InspectResult } from './process-inspect.js'

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function fmtCost(usd: number): string {
  if (usd < 0.001) return '$0.00'
  if (usd < 1) return `$${usd.toFixed(3)}`
  return `$${usd.toFixed(2)}`
}

function fmtBurnRate(ratePerHour: number): string {
  if (ratePerHour < 0.001) return ' $0.00/hr'
  if (ratePerHour < 1) return `$${ratePerHour.toFixed(3)}/hr`
  return `$${ratePerHour.toFixed(2)}/hr`
}

function fmtCtx(pct: number | null): string {
  if (pct === null) return '  n/a  '
  return `${pct.toFixed(0).padStart(3)}%`
}

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) {
    const k = (n / 1_000).toFixed(0)
    if (Number(k) < 1000) return `${k}k`
    return `${(n / 1_000_000).toFixed(1)}M`
  }
  return String(n)
}

function fmtProject(cwd: string): string {
  const parts = cwd.replace(/\\/g, '/').split('/')
  return parts[parts.length - 1] || cwd
}

function statusBadge(status: SessionStatus): { label: string; color: string } {
  switch (status) {
    case 'live':    return { label: '● LIVE', color: 'green' }
    case 'idle':    return { label: '○ idle', color: 'yellow' }
    case 'stopped': return { label: '× stop', color: 'gray' }
  }
}

function ctxColor(pct: number | null): string {
  if (pct === null) return 'gray'
  if (pct / 100 >= CONTEXT_CRITICAL_THRESHOLD) return 'red'
  if (pct / 100 >= CONTEXT_WARN_THRESHOLD) return 'yellow'
  return 'white'
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

function Header() {
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text bold color="#FF8C42">sessiontrace top  —  AI agent session monitor</Text>
      <Text dimColor>Columns: STATUS | PROJECT | MODEL | IN | OUT | COST | BURN/hr | CTX%</Text>
    </Box>
  )
}

function SessionRow({ row }: { row: LiveSessionRow }) {
  const badge = statusBadge(row.status)
  const ctx = fmtCtx(row.contextPct)
  return (
    <Box>
      <Box width={8} marginRight={1}>
        <Text color={badge.color}>{badge.label}</Text>
      </Box>
      <Box width={20} marginRight={1}>
        <Text>{fmtProject(row.cwd).slice(0, 19).padEnd(19)}</Text>
      </Box>
      <Box width={14} marginRight={1}>
        <Text dimColor>{row.modelName.slice(0, 13).padEnd(13)}</Text>
      </Box>
      <Box width={6} marginRight={1}>
        <Text dimColor>{fmtTokens(row.inputTokens).padStart(5)}</Text>
      </Box>
      <Box width={6} marginRight={1}>
        <Text dimColor>{fmtTokens(row.outputTokens).padStart(5)}</Text>
      </Box>
      <Box width={9} marginRight={1}>
        <Text color="#FF8C42">{fmtCost(row.totalCostUsd).padStart(8)}</Text>
      </Box>
      <Box width={10} marginRight={1}>
        <Text color="green">{fmtBurnRate(row.burnRateUsdPerHour).padStart(9)}</Text>
      </Box>
      <Box width={7}>
        <Text color={ctxColor(row.contextPct)}>{ctx}</Text>
      </Box>
    </Box>
  )
}

function EmptyState() {
  return (
    <Box paddingX={2} paddingY={1}>
      <Text dimColor>No active sessions found</Text>
    </Box>
  )
}

const MAX_PORTS_DISPLAY = 10

function PortsPanel({ result }: { result: InspectResult | null }) {
  if (result === null) return null

  const visible = result.listeningPorts.slice(0, MAX_PORTS_DISPLAY)
  const overflow = result.listeningPorts.length - visible.length

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold color="#FF8C42">PORTS — listening dev servers</Text>
      {result.error ? (
        <Box paddingX={2}>
          <Text dimColor>({result.error})</Text>
        </Box>
      ) : visible.length === 0 ? (
        <Box paddingX={2}>
          <Text dimColor>No listening dev-server ports detected</Text>
        </Box>
      ) : (
        <>
          <Text dimColor>{'PORT   PID     COMMAND'}</Text>
          {visible.map(entry => (
            <Box key={`${entry.pid}-${entry.port}`}>
              <Text>{String(entry.port).padEnd(6)} {String(entry.pid).padEnd(7)} {entry.command}</Text>
            </Box>
          ))}
          {overflow > 0 && (
            <Box paddingX={2}>
              <Text dimColor>+{overflow} more — run `tt ports` for full list</Text>
            </Box>
          )}
        </>
      )}
    </Box>
  )
}

export function partialNotice(p: LivenessPartial | null): string | null {
  if (!p) return null
  const parts: string[] = []
  if (p.unreadable > 0) parts.push(`${p.unreadable} unreadable`)
  if (p.oversize > 0) parts.push(`${p.oversize} oversize`)
  return parts.length ? `Liveness partial: ${parts.join(', ')} live-capture file(s) skipped; status may be stale.` : null
}

function Footer({ updatedAt, partial }: { updatedAt: Date; partial: LivenessPartial | null }) {
  const hh = updatedAt.getHours().toString().padStart(2, '0')
  const mm = updatedAt.getMinutes().toString().padStart(2, '0')
  const ss = updatedAt.getSeconds().toString().padStart(2, '0')
  return (
    <Box marginTop={1}>
      <Text dimColor>Press q to quit  |  Last updated: {hh}:{mm}:{ss}</Text>
      {partialNotice(partial) && <Text color="yellow">  |  {partialNotice(partial)}</Text>}
    </Box>
  )
}

// ---------------------------------------------------------------------------
// Main TUI component
// ---------------------------------------------------------------------------

interface TopProps {
  provider: string
  refreshSeconds: number
  once: boolean
  showPorts: boolean
}

function TopView({ provider, refreshSeconds, once, showPorts }: TopProps) {
  const { exit } = useApp()
  const [rows, setRows] = useState<LiveSessionRow[]>([])
  const [updatedAt, setUpdatedAt] = useState(new Date())
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [partial, setPartial] = useState<LivenessPartial | null>(null)
  const [portsResult, setPortsResult] = useState<InspectResult | null>(null)

  // One snapshot; the partial-liveness flag is set (or cleared) with the rows it describes.
  async function snapshot(): Promise<LiveSessionRow[]> {
    let seen: LivenessPartial | null = null
    const data = await buildTopSnapshot(provider, { onPartial: (p) => { seen = p } })
    setPartial(seen)
    return data
  }

  async function loadData() {
    try {
      const data = await snapshot()
      setRows(data)
      setUpdatedAt(new Date())
      setLoadError(null)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load sessions')
    } finally {
      setLoading(false)
    }
    if (showPorts) {
      try {
        const { inspectPorts } = await import('./process-inspect.js')
        const pr = await inspectPorts()
        setPortsResult(pr)
      } catch (portsErr) {
        setPortsResult({
          listeningPorts: [],
          error: portsErr instanceof Error ? portsErr.message : 'ports scan failed',
        })
      }
    }
  }

  useEffect(() => {
    if (once) {
      loadData()
      return
    }

    // Adaptive interval: 3s if any live session, 15s otherwise.
    // We start with `refreshSeconds` if specified (non-zero), otherwise adapt.
    const fixedRefresh = refreshSeconds > 0 ? refreshSeconds : 0
    let intervalId: ReturnType<typeof setInterval> | null = null

    function scheduleNext(currentRows: LiveSessionRow[]) {
      if (intervalId !== null) clearInterval(intervalId)
      const hasLive = currentRows.some(r => r.status === 'live')
      const delay = fixedRefresh > 0 ? fixedRefresh : (hasLive ? 3 : 15)
      intervalId = setInterval(() => {
        void (async () => {
          try {
            const data = await snapshot()
            setRows(data)
            setUpdatedAt(new Date())
            setLoadError(null)
            scheduleNext(data)
          } catch (err) {
            setLoadError(err instanceof Error ? err.message : 'Failed to load sessions')
          }
        })()
      }, delay * 1000)
    }

    const loadAndSchedule = async () => {
      try {
        const data = await snapshot()
        setRows(data)
        setUpdatedAt(new Date())
        setLoadError(null)
        scheduleNext(data)
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : 'Failed to load sessions')
      } finally {
        setLoading(false)
      }
      if (showPorts) {
        try {
          const { inspectPorts } = await import('./process-inspect.js')
          const pr = await inspectPorts()
          setPortsResult(pr)
        } catch (portsErr) {
          setPortsResult({
            listeningPorts: [],
            error: portsErr instanceof Error ? portsErr.message : 'ports scan failed',
          })
        }
      }
    }
    loadAndSchedule()

    return () => {
      if (intervalId !== null) clearInterval(intervalId)
    }
  }, [])

  useEffect(() => {
    if (once && !loading) {
      exit()
    }
  }, [once, loading, rows])

  useInput((input) => {
    if (input === 'q') exit()
  })

  return (
    <Box flexDirection="column">
      <Header />
      {loading
        ? <Box paddingX={2}><Text dimColor>Loading sessions…</Text></Box>
        : loadError
          ? <Box paddingX={2}><Text color="red">Error: {loadError}</Text></Box>
          : rows.length === 0
            ? <EmptyState />
            : rows.map(row => <SessionRow key={row.sessionId} row={row} />)
      }
      {!loading && showPorts && <PortsPanel result={portsResult} />}
      {!loading && <Footer updatedAt={updatedAt} partial={partial} />}
    </Box>
  )
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function renderTop(opts: {
  provider: string
  refreshSeconds: number
  once: boolean
  showPorts: boolean
}): Promise<void> {
  const { waitUntilExit } = render(
    <TopView
      provider={opts.provider}
      refreshSeconds={opts.refreshSeconds}
      once={opts.once}
      showPorts={opts.showPorts}
    />
  )
  await waitUntilExit()
}
