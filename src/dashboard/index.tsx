import { homedir } from 'os'
import { join } from 'path'

import React, { useState, useCallback, useEffect, useRef } from 'react'
import { render, Box, Text, useInput, useApp, useWindowSize } from 'ink'
import { type DateRange, type ProjectSummary } from '../types.js'
import { parseAllSessions, filterProjectsByName } from '../parser.js'
import { loadPricing } from '../models.js'
import { getAllProviders } from '../providers/index.js'
import { scanAndDetect, type OptimizeResult } from '../optimize.js'
import { estimateContextBudget, discoverProjectCwd, type ContextBudget } from '../context-budget.js'
import { CompareView } from '../compare.js'
import { ProjectDrilldown } from '../project-drilldown.js'
import { getPlanUsageOrNull, type PlanUsage } from '../plan-usage.js'
import { shortProject } from '../project-path.js'
import {
  DIM,
  ORANGE,
  PERIODS,
  PERIOD_LABELS,
  Panel,
  Row,
  getDateRange,
  getLayout,
  type Period,
  type View,
} from './_shared.js'
import { Overview, PeriodTabs, StatusBar } from './header.js'
import { ProjectBreakdown, TopSessions } from './projects-panel.js'
import { ModelBreakdown, ToolBreakdown, McpBreakdown, BashBreakdown, computeMcpBreakdown } from './models-panel.js'
import { DailyActivity, ActivityBreakdown } from './categories-panel.js'
import { OptimizeView } from './optimize-view.js'
import { TimelinePanel } from './timeline-panel.js'
import { TagPrompt } from './tag-prompt.js'
import { CachePanel } from './cache-panel.js'
import { computeCacheReport, type CacheReport } from '../optimize/cache-report.js'
import { AttributionPanel, buildTagAttribution, type AttributionRow } from './attribution-panel.js'
import { loadDashboardTimeline, TIMELINE_LOADING_NOTICE, timelineFailureNotice } from './timeline-loader.js'
import { TimelineAbortedError } from '../timeline/session-scan.js'
// FIX-1 (Phase 01 review): keep JSONL+synth as timeline source for parity.
// Wave-2 search/filter endpoints will adopt the indexed query helpers.
import type { TimelineEvent } from '../timeline/types.js'

export { shortProject } from '../project-path.js'
export { computeMcpBreakdown } from './models-panel.js'

function DashboardContent({ projects, period, columns, activeProvider, budgets, planUsage, projectCursor }: { projects: ProjectSummary[]; period: Period; columns?: number; activeProvider?: string; budgets?: Map<string, ContextBudget>; planUsage?: PlanUsage; projectCursor?: number }) {
  const { dashWidth, wide, halfWidth, barWidth } = getLayout(columns)
  const isCursor = activeProvider === 'cursor'
  if (projects.length === 0) return <Panel title="TokenTracker" color={ORANGE} width={dashWidth}><Text dimColor>No usage data found for {PERIOD_LABELS[period]}.</Text></Panel>
  const pw = wide ? halfWidth : dashWidth
  const days = period === 'all' ? undefined : (period === 'month' || period === '30days' ? 31 : 14)
  return (
    <Box flexDirection="column" width={dashWidth}>
      <Overview projects={projects} label={PERIOD_LABELS[period]} width={dashWidth} planUsage={planUsage} />
      <Row wide={wide} width={dashWidth}><DailyActivity projects={projects} days={days} pw={pw} bw={barWidth} /><ProjectBreakdown projects={projects} pw={pw} bw={barWidth} budgets={budgets} cursorIndex={projectCursor} /></Row>
      <TopSessions projects={projects} pw={dashWidth} bw={barWidth} />
      <Row wide={wide} width={dashWidth}><ActivityBreakdown projects={projects} pw={pw} bw={barWidth} /><ModelBreakdown projects={projects} pw={pw} bw={barWidth} /></Row>
      {isCursor ? (
        <ToolBreakdown projects={projects} pw={dashWidth} bw={barWidth} title="Languages" filterPrefix="lang:" />
      ) : (
        <><Row wide={wide} width={dashWidth}><ToolBreakdown projects={projects} pw={pw} bw={barWidth} /><BashBreakdown projects={projects} pw={pw} bw={barWidth} /></Row><McpBreakdown projects={projects} pw={dashWidth} bw={barWidth} /></>
      )}
    </Box>
  )
}

function InteractiveDashboard({ initialProjects, initialPeriod, initialProvider, initialPlanUsage, refreshSeconds, projectFilter, excludeFilter, customRange }: {
  initialProjects: ProjectSummary[]
  initialPeriod: Period
  initialProvider: string
  initialPlanUsage?: PlanUsage
  refreshSeconds?: number
  projectFilter?: string[]
  excludeFilter?: string[]
  customRange?: DateRange | null
}) {
  const { exit } = useApp()
  const [period, setPeriod] = useState<Period>(initialPeriod)
  const [projects, setProjects] = useState<ProjectSummary[]>(initialProjects)
  const [loading, setLoading] = useState(false)
  const [activeProvider, setActiveProvider] = useState(initialProvider)
  const [detectedProviders, setDetectedProviders] = useState<string[]>([])
  const [view, setView] = useState<View>('dashboard')
  const [optimizeResult, setOptimizeResult] = useState<OptimizeResult | null>(null)
  const [projectBudgets, setProjectBudgets] = useState<Map<string, ContextBudget>>(new Map())
  const [planUsage, setPlanUsage] = useState<PlanUsage | undefined>(initialPlanUsage)
  // Per-project drilldown state (#93). projectCursor selects which row in the
  // ProjectBreakdown panel is focused; selectedProject is the project name once
  // the user presses Enter to drill in. Esc clears selectedProject.
  const [projectCursor, setProjectCursor] = useState(0)
  const [selectedProject, setSelectedProject] = useState<string | null>(null)
  const [timelineEvents, setTimelineEvents] = useState<TimelineEvent[]>([])
  const [timelineNotice, setTimelineNotice] = useState<string | null>(null)
  // Phase 02: tag prompt overlay state. NOT a new view — it's a modal that
  // sits on top of whatever view is active. Keys are absorbed by the prompt
  // while open. On save, we trigger a reload so the new tag shows up in
  // the dashboard. The selected session id is captured at open time.
  const [tagPromptOpen, setTagPromptOpen] = useState(false)
  const [tagPromptSession, setTagPromptSession] = useState<string | null>(null)
  const [cacheReport, setCacheReport] = useState<CacheReport | null>(null)
  const [cacheLoading, setCacheLoading] = useState(false)
  const [cacheError, setCacheError] = useState<string | null>(null)
  const [attributionRows, setAttributionRows] = useState<AttributionRow[] | null>(null)
  const [attributionLoading, setAttributionLoading] = useState(false)
  const [attributionError, setAttributionError] = useState<string | null>(null)
  const { columns } = useWindowSize()
  const { dashWidth } = getLayout(columns)
  const multipleProviders = detectedProviders.length > 1
  const optimizeAvailable = activeProvider === 'all' || activeProvider === 'claude'
  const modelCount = new Set(
    projects.flatMap(p => p.sessions.flatMap(s => Object.keys(s.modelBreakdown)))
  ).size
  const compareAvailable = modelCount >= 2
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const reloadGenerationRef = useRef(0)
  const findingCount = optimizeResult?.findings.length ?? 0

  useEffect(() => {
    let cancelled = false
    async function detect() {
      const found: string[] = []
      for (const p of await getAllProviders()) { const s = await p.discoverSessions(); if (s.length > 0) found.push(p.name) }
      if (!cancelled) setDetectedProviders(found)
    }
    detect()
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    let cancelled = false
    async function loadBudgets() {
      const claudeDir = join(homedir(), '.claude', 'projects')
      const budgets = new Map<string, ContextBudget>()
      for (const project of projects.slice(0, 8)) {
        if (cancelled) return
        const cwd = await discoverProjectCwd(join(claudeDir, project.project))
        if (!cwd) continue
        budgets.set(project.project, await estimateContextBudget(cwd))
      }
      if (!cancelled) setProjectBudgets(budgets)
    }
    loadBudgets()
    return () => { cancelled = true }
  }, [projects])

  useEffect(() => {
    if (!optimizeAvailable) { setOptimizeResult(null); return }
    let cancelled = false
    async function scan() {
      if (projects.length === 0) { setOptimizeResult(null); return }
      const result = await scanAndDetect(projects, getDateRange(period))
      if (!cancelled) setOptimizeResult(result)
    }
    scan()
    return () => { cancelled = true }
  }, [projects, period, optimizeAvailable])

  const reloadData = useCallback(async (p: Period, prov: string) => {
    const generation = ++reloadGenerationRef.current
    setLoading(true)
    setOptimizeResult(null)
    try {
      // When a customRange is pinned (e.g. `tokentracker billing`), reuse it on
      // every reload so auto-refresh and re-renders don't silently swap to the
      // calendar period.
      const range = customRange ?? getDateRange(p)
      const data = await parseAllSessions(range, prov)
      if (reloadGenerationRef.current !== generation) return

      const filteredProjects = filterProjectsByName(data, projectFilter, excludeFilter)
      if (reloadGenerationRef.current !== generation) return

      setProjects(filteredProjects)
      const usage = await getPlanUsageOrNull()
      if (reloadGenerationRef.current !== generation) return
      setPlanUsage(usage ?? undefined)
    } catch (error) {
      console.error(error)
    } finally {
      if (reloadGenerationRef.current === generation) {
        setLoading(false)
      }
    }
  }, [projectFilter, excludeFilter, customRange])

  useEffect(() => {
    if (!refreshSeconds || refreshSeconds <= 0) return
    const id = setInterval(() => { reloadData(period, activeProvider) }, refreshSeconds * 1000)
    return () => clearInterval(id)
  }, [refreshSeconds, period, activeProvider, reloadData])

  const switchPeriod = useCallback((np: Period) => {
    if (np === period) return
    setPeriod(np)
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => { reloadData(np, activeProvider) }, 600)
  }, [period, activeProvider, reloadData])

  const switchPeriodImmediate = useCallback(async (np: Period) => {
    if (np === period) return
    setPeriod(np)
    if (debounceRef.current) clearTimeout(debounceRef.current)
    await reloadData(np, activeProvider)
  }, [period, activeProvider, reloadData])

  // Up to 8 projects render in ProjectBreakdown; cursor is bounded to that.
  const visibleProjectCount = Math.min(projects.length, 8)

  // Invalidate drilldown selection when the focused project disappears from the
  // dataset (e.g. after auto-refresh) so the user is not silently stuck in a
  // phantom drilldown state where all keys are absorbed.
  useEffect(() => {
    if (selectedProject !== null && !projects.some(p => p.project === selectedProject)) {
      setSelectedProject(null)
    }
  }, [projects, selectedProject])

  // Clamp the project cursor when the project list shrinks (period switch,
  // refresh) so enter does not silently no-op on an off-screen row.
  useEffect(() => {
    if (visibleProjectCount === 0 && projectCursor !== 0) {
      setProjectCursor(0)
    } else if (projectCursor >= visibleProjectCount && visibleProjectCount > 0) {
      setProjectCursor(visibleProjectCount - 1)
    }
  }, [visibleProjectCount, projectCursor])

  // Lazy-load timeline events when the user enters the timeline view. Re-read each time the view is
  // opened so refresh shows new events. The read is bounded (see timeline-loader.ts): the scanner
  // merges live captures with synthesized transcript events for the last 24 h only, and a too-large
  // or partial answer becomes a short in-view notice, never a crash. The SQLite index is still not
  // used as the source (a fresh install would lose synthesized events until `tokentracker reindex`).
  useEffect(() => {
    if (view !== 'timeline') return
    const ac = new AbortController()
    // Re-entry must not flash the previous open's rows or notice while the new read runs.
    setTimelineEvents([])
    setTimelineNotice(TIMELINE_LOADING_NOTICE)
    loadDashboardTimeline({ signal: ac.signal })
      .then(({ events, notice }) => {
        if (ac.signal.aborted) return
        setTimelineEvents(events)
        setTimelineNotice(notice)
      })
      .catch((err: unknown) => {
        if (ac.signal.aborted || err instanceof TimelineAbortedError) return
        setTimelineEvents([])
        setTimelineNotice(timelineFailureNotice(err))
      })
    return () => { ac.abort() }
  }, [view])

  // Lazy-load cache report when the user enters the cache view.
  // MEDIUM-1: setCacheLoading gates the render so DashboardContent is not shown
  //   during the fetch (avoids a brief flash of the main dashboard).
  // HIGH-1: on error, setCacheError provides a user-visible message.
  // MEDIUM-2: cleanup resets all three states so re-entry always fetches fresh.
  useEffect(() => {
    if (view !== 'cache') return
    let cancelled = false
    setCacheLoading(true)
    computeCacheReport()
      .then((report) => {
        if (!cancelled) {
          setCacheReport(report)
          setCacheLoading(false)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCacheReport(null)
          setCacheError('Cache report unavailable. Is the index populated? Run: tokentracker reindex')
          setCacheLoading(false)
        }
      })
    return () => {
      cancelled = true
      setCacheReport(null)
      setCacheError(null)
      setCacheLoading(false)
    }
  }, [view])

  // Phase 09: compute attribution rows when the user enters the attribution view.
  // buildTagAttribution is pure/sync; three-state pattern matches Phase 08 cache view.
  useEffect(() => {
    if (view !== 'attribution') return
    let cancelled = false
    setAttributionLoading(true)
    Promise.resolve().then(() => {
      if (!cancelled) { setAttributionRows(buildTagAttribution(projects)); setAttributionLoading(false) }
    }).catch((err: unknown) => {
      if (!cancelled) { setAttributionRows(null); setAttributionError('Attribution unavailable. Is the index populated? Run: tokentracker reindex'); setAttributionLoading(false) }
    })
    return () => { cancelled = true; setAttributionRows(null); setAttributionError(null); setAttributionLoading(false) }
  }, [view, projects])

  useInput((input, key) => {
    // Tag prompt is the highest-precedence modal: all keys go to it
    // (TagPrompt's own useInput handles save/cancel/typing).
    if (tagPromptOpen) return
    if (input === 'q') { exit(); return }
    // Drilldown takes precedence over other navigation: esc returns to dashboard.
    if (selectedProject !== null) {
      if (key.escape) { setSelectedProject(null); return }
      // T (uppercase) opens the tag prompt for the focused project's first
      // session. Phase 02: per-session tagging. We pick the first session
      // since drilldown lists them; future enhancement is to scope the
      // prompt to the selected row.
      if (input === 'T') {
        const focused = projects.find(p => p.project === selectedProject)
        const firstSess = focused?.sessions[0]
        if (firstSess) {
          setTagPromptSession(firstSess.sessionId)
          setTagPromptOpen(true)
        }
        return
      }
      // While drilled-in, ignore other dashboard keybinds to avoid surprises.
      return
    }
    // Timeline view is modal too: esc returns; t toggles it off.
    if (view === 'timeline') {
      if (key.escape || input === 't' || input === 'b') { setView('dashboard'); return }
      return
    }
    // Phase 02 hotkey: uppercase T opens the tag prompt for the cursor-focused
    // session. We use the first session of the cursor-focused project as the
    // target so the prompt has a non-empty sessionId. (The drilldown variant
    // above handles the per-project case once the user has drilled in.)
    if (input === 'T' && view === 'dashboard') {
      const focused = projects[projectCursor]
      const firstSess = focused?.sessions[0]
      if (firstSess) {
        setTagPromptSession(firstSess.sessionId)
        setTagPromptOpen(true)
      }
      return
    }
    if (input === 't' && view === 'dashboard') { setView('timeline'); return }
    if (input === 'o' && findingCount > 0 && view === 'dashboard' && optimizeAvailable) { setView('optimize'); return }
    if ((input === 'b' || key.escape) && view === 'optimize') { setView('dashboard'); return }
    if (input === 'c' && compareAvailable && view === 'dashboard') { setView('compare'); return }
    if (input === 'C' && view === 'dashboard') { setView('cache'); return }
    if ((input === 'b' || key.escape) && view === 'cache') { setView('dashboard'); return }
    if (input === 'A' && view === 'dashboard') { setView('attribution'); return }
    if ((input === 'b' || key.escape) && view === 'attribution') { setView('dashboard'); return }
    // Phase 12: D (uppercase) opens diff info view; b/esc returns.
    if (input === 'D' && view === 'dashboard') { setView('diff'); return }
    if ((input === 'b' || key.escape) && view === 'diff') { setView('dashboard'); return }
    if (input === 'p' && multipleProviders && view !== 'compare') {
      const opts = ['all', ...detectedProviders]; const next = opts[(opts.indexOf(activeProvider) + 1) % opts.length]
      setActiveProvider(next); setView('dashboard')
      if (debounceRef.current) clearTimeout(debounceRef.current)
      reloadData(period, next); return
    }
    // Project cursor + drilldown (#93): up/down on dashboard moves the cursor;
    // enter drills into the focused project.
    if (view === 'dashboard' && visibleProjectCount > 0) {
      if (key.upArrow) { setProjectCursor(c => (c - 1 + visibleProjectCount) % visibleProjectCount); return }
      if (key.downArrow) { setProjectCursor(c => (c + 1) % visibleProjectCount); return }
      if (key.return) {
        const focused = projects[projectCursor]
        if (focused) { setSelectedProject(focused.project); return }
      }
    }
    // Period switching is disabled when a customRange is pinned (e.g. billing).
    // The user picked a specific window via the CLI; switching periods would
    // silently discard that intent.
    if (customRange) return
    const idx = PERIODS.indexOf(period)
    if (key.leftArrow) switchPeriod(PERIODS[(idx - 1 + PERIODS.length) % PERIODS.length]!)
    else if (key.rightArrow || key.tab) switchPeriod(PERIODS[(idx + 1) % PERIODS.length]!)
    else if (input === '1') switchPeriodImmediate('today')
    else if (input === '2') switchPeriodImmediate('week')
    else if (input === '3') switchPeriodImmediate('30days')
    else if (input === '4') switchPeriodImmediate('month')
    else if (input === '5') switchPeriodImmediate('all')
  })

  if (loading) {
    return (
      <Box flexDirection="column" width={dashWidth}>
        <PeriodTabs active={period} providerName={activeProvider} showProvider={view !== 'compare' && multipleProviders} />
        {view === 'compare'
          ? <Box flexDirection="column" paddingX={2} paddingY={1}>
              <Box flexDirection="column" borderStyle="round" borderColor={ORANGE} paddingX={1}>
                <Text bold color={ORANGE}>Model Comparison</Text>
                <Text> </Text>
                <Text dimColor>Loading {PERIOD_LABELS[period]} model data...</Text>
              </Box>
            </Box>
          : <Panel title="TokenTracker" color={ORANGE} width={dashWidth}><Text dimColor>Loading {PERIOD_LABELS[period]}...</Text></Panel>}
        {view !== 'compare' && <StatusBar width={dashWidth} showProvider={multipleProviders} view={view} findingCount={0} optimizeAvailable={false} compareAvailable={false} />}
      </Box>
    )
  }

  // When the user has drilled into a project (#93), render only that view.
  // The dashboard returns when esc is pressed (handled in useInput above).
  const drilldownProject = selectedProject !== null
    ? projects.find(p => p.project === selectedProject) ?? null
    : null

  // Phase 02: tag prompt is a modal overlay. When open it replaces the
  // primary content. Save triggers a reload so newly-tagged sessions
  // surface immediately; cancel just closes the prompt.
  if (tagPromptOpen && tagPromptSession) {
    return (
      <Box flexDirection="column" width={dashWidth}>
        <PeriodTabs active={period} providerName={activeProvider} showProvider={multipleProviders && view !== 'compare'} />
        <TagPrompt
          sessionId={tagPromptSession}
          onSave={() => {
            setTagPromptOpen(false)
            setTagPromptSession(null)
            // Trigger a refresh so the new tag appears in the dashboard.
            reloadData(period, activeProvider)
          }}
          onCancel={() => {
            setTagPromptOpen(false)
            setTagPromptSession(null)
          }}
        />
      </Box>
    )
  }

  return (
    <Box flexDirection="column" width={dashWidth}>
      <PeriodTabs active={period} providerName={activeProvider} showProvider={multipleProviders && view !== 'compare'} />
      {drilldownProject
        ? <ProjectDrilldown project={drilldownProject} width={dashWidth} />
        : view === 'timeline'
          ? <TimelinePanel events={timelineEvents} width={dashWidth} {...(timelineNotice ? { notice: timelineNotice } : {})} />
          : view === 'compare'
            ? <CompareView projects={projects} onBack={() => setView('dashboard')} />
            : view === 'optimize' && optimizeResult
              ? <OptimizeView findings={optimizeResult.findings} costRate={optimizeResult.costRate} projects={projects} label={PERIOD_LABELS[period]} width={dashWidth} healthScore={optimizeResult.healthScore} healthGrade={optimizeResult.healthGrade} />
              : view === 'cache'
                ? (cacheLoading
                    ? <Box paddingX={1}><Text dimColor>Loading cache report…</Text></Box>
                    : cacheReport
                      ? <CachePanel report={cacheReport} width={dashWidth} />
                      : <Box paddingX={1}><Text color="red">{cacheError ?? 'Cache report unavailable.'}</Text></Box>)
                : view === 'attribution'
                  ? (attributionLoading ? <Box paddingX={1}><Text dimColor>Loading attribution…</Text></Box> : attributionRows ? <AttributionPanel rows={attributionRows} width={dashWidth} /> : <Box paddingX={1}><Text color="red">{attributionError ?? 'Attribution unavailable.'}</Text></Box>)
                  : view === 'diff'
                    ? <Box paddingX={1} flexDirection="column"><Text bold color="#FF8C42">Session Diff</Text><Text dimColor>Open in browser: tokentracker serve, then use timeline diff {'<sessionA>'} {'<sessionB>'}</Text></Box>
                    : <DashboardContent projects={projects} period={period} columns={columns} activeProvider={activeProvider} budgets={projectBudgets} planUsage={planUsage} projectCursor={projectCursor} />}
      {view !== 'compare' && view !== 'timeline' && view !== 'cache' && view !== 'attribution' && view !== 'diff' && !drilldownProject && <StatusBar width={dashWidth} showProvider={multipleProviders} view={view} findingCount={findingCount} optimizeAvailable={optimizeAvailable} compareAvailable={compareAvailable} />}
    </Box>
  )
}

function StaticDashboard({ projects, period, activeProvider, planUsage }: { projects: ProjectSummary[]; period: Period; activeProvider?: string; planUsage?: PlanUsage }) {
  const { columns } = useWindowSize()
  const { dashWidth } = getLayout(columns)
  return (
    <Box flexDirection="column" width={dashWidth}>
      <PeriodTabs active={period} />
      <DashboardContent projects={projects} period={period} columns={columns} activeProvider={activeProvider} planUsage={planUsage} />
    </Box>
  )
}

export async function renderDashboard(period: Period = 'week', provider: string = 'all', refreshSeconds?: number, projectFilter?: string[], excludeFilter?: string[], customRange?: DateRange | null): Promise<void> {
  await loadPricing()
  const range = customRange ?? getDateRange(period)
  const filteredProjects = filterProjectsByName(await parseAllSessions(range, provider), projectFilter, excludeFilter)
  const planUsage = await getPlanUsageOrNull()
  const isTTY = process.stdin.isTTY && process.stdout.isTTY
  if (isTTY) {
    const { waitUntilExit } = render(
      <InteractiveDashboard initialProjects={filteredProjects} initialPeriod={period} initialProvider={provider} initialPlanUsage={planUsage ?? undefined} refreshSeconds={refreshSeconds} projectFilter={projectFilter} excludeFilter={excludeFilter} customRange={customRange ?? null} />
    )
    await waitUntilExit()
  } else {
    const { unmount } = render(<StaticDashboard projects={filteredProjects} period={period} activeProvider={provider} planUsage={planUsage ?? undefined} />, { patchConsole: false })
    unmount()
  }
}
