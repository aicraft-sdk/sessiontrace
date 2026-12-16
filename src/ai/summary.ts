/**
 * AI summary module — shells out to the user's existing AI CLI
 * (cursor or claude) via child_process.execFile. No ANTHROPIC_API_KEY required.
 *
 * Detection order (when summaryCli = "auto"):
 *   1. which cursor  → call `cursor chat --message <prompt>` (10s timeout, fallback on failure)
 *   2. which claude  → call `claude -p <prompt>` (Claude Code CLI non-interactive print mode)
 *
 * Cache: ~/.cache/sessiontrace/summaries/<sessionId>.md (atomic tmp+rename)
 */

import { execFile as _execFile } from 'child_process'
import { readFile, writeFile, mkdir, rename } from 'fs/promises'
import { join } from 'path'
import { cacheDirOrNull } from '../paths.js'
import type { TimelineEvent } from '../timeline/types.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export type SummaryCli = 'cursor' | 'claude' | 'auto'

export interface PatternResult {
  pattern: string
  count: number
  sessions: number
}

// ---------------------------------------------------------------------------
// Cache helpers
// ---------------------------------------------------------------------------
/** `<cache dir>/summaries`, or null when no cache directory resolves (empty HOME and no override): no cache then. */
function getCacheDir(): string | null {
  const dir = cacheDirOrNull()
  return dir === null ? null : join(dir, 'summaries')
}

function getCachePath(sessionId: string): string | null {
  const dir = getCacheDir()
  return dir === null ? null : join(dir, `${sessionId}.md`)
}

// C1 — session id validation: only alphanumeric, hyphens, underscores, 1-128 chars
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/

export async function getCachedSummary(sessionId: string): Promise<string | null> {
  // C1 defense-in-depth: reject traversal attempts before touching fs
  if (!SESSION_ID_RE.test(sessionId)) {
    process.stderr.write('sessiontrace: invalid session id; cache access denied\n')
    return null
  }
  const cachePath = getCachePath(sessionId)
  if (cachePath === null) return null
  try {
    const content = await readFile(cachePath, 'utf-8')
    return content
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException
    if (e.code === 'ENOENT') return null
    // H2 — non-ENOENT errors (EACCES, EIO, etc.) should be visible
    process.stderr.write(`sessiontrace: cache read failed (${e.code}); will regenerate\n`)
    return null
  }
}

async function writeCachedSummary(sessionId: string, content: string): Promise<void> {
  if (!SESSION_ID_RE.test(sessionId)) throw new Error('invalid session id: ' + sessionId)
  const dir = getCacheDir()
  if (dir === null) return
  await mkdir(dir, { recursive: true })
  const cachePath = join(dir, `${sessionId}.md`)
  const tmpPath = `${cachePath}.tmp`
  await writeFile(tmpPath, content, 'utf-8')
  await rename(tmpPath, cachePath)
}

// ---------------------------------------------------------------------------
// Prompt builder — kept compact (< 800 tokens)
// ---------------------------------------------------------------------------
export function buildSummaryPrompt(sessionId: string, events: Pick<TimelineEvent, 'toolName' | 'hookType' | 'ts'>[]): string {
  const toolEvents = events.filter(e => e.toolName)
  const totalCalls = toolEvents.length

  // Top-5 tools by count
  const counts = new Map<string, number>()
  for (const e of toolEvents) {
    const name = e.toolName!
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const topTools = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, cnt]) => `  ${name}: ${cnt}`)
    .join('\n')

  // Duration
  let duration = 'unknown'
  if (events.length >= 2) {
    const first = Date.parse(events[0].ts)
    const last = Date.parse(events[events.length - 1].ts)
    if (!Number.isNaN(first) && !Number.isNaN(last)) {
      const ms = last - first
      if (ms < 60_000) duration = `${Math.round(ms / 1000)}s`
      else if (ms < 3_600_000) duration = `${Math.round(ms / 60_000)}m`
      else duration = `${(ms / 3_600_000).toFixed(1)}h`
    }
  }

  return [
    `Summarize this Claude Code session (id: ${sessionId}).`,
    `Total tool calls: ${totalCalls}`,
    `Session duration: ${duration}`,
    topTools ? `Top tools by count:\n${topTools}` : 'No tool calls recorded.',
    '',
    'Provide a brief summary (3-5 sentences): what was accomplished, any inefficiencies noticed, and one actionable suggestion.',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// CLI detection
// ---------------------------------------------------------------------------
function execFilePromise(bin: string, args: string[], opts: { timeout?: number }): Promise<string> {
  return new Promise((resolve, reject) => {
    _execFile(bin, args, opts, (err, stdout, _stderr) => {
      if (err) reject(err)
      else resolve(stdout)
    })
  })
}

export async function detectSummaryCli(summaryCli: SummaryCli, _customCliPath: string | undefined): Promise<'cursor' | 'claude' | null> {
  if (summaryCli === 'cursor') return 'cursor'
  if (summaryCli === 'claude') return 'claude'

  // auto: try which cursor, then which claude
  const whichBin = process.platform === 'win32' ? 'where' : 'which'

  try {
    await execFilePromise(whichBin, ['cursor'], { timeout: 5000 })
    return 'cursor'
  } catch {
    // cursor not found
  }

  try {
    await execFilePromise(whichBin, ['claude'], { timeout: 5000 })
    return 'claude'
  } catch {
    // claude not found
  }

  return null
}

// ---------------------------------------------------------------------------
// generateSummary — shells out to cursor or claude CLI
// ---------------------------------------------------------------------------
export async function generateSummary(
  cli: 'cursor' | 'claude',
  sessionId: string,
  events: Pick<TimelineEvent, 'toolName' | 'hookType' | 'ts'>[],
): Promise<string> {
  const prompt = buildSummaryPrompt(sessionId, events)

  let stdout: string
  if (cli === 'claude') {
    stdout = await execFilePromise('claude', ['-p', prompt], { timeout: 60_000 })
  } else {
    // cursor: try chat --message; if it fails or times out, fall back to claude
    try {
      stdout = await execFilePromise('cursor', ['chat', '--message', prompt], { timeout: 10_000 })
    } catch (e) {
      process.stderr.write('sessiontrace: cursor failed (' + (e instanceof Error ? e.message : String(e)) + '); falling back to claude\n')
      // Fallback: try claude
      stdout = await execFilePromise('claude', ['-p', prompt], { timeout: 60_000 })
    }
  }

  const result = stdout.trim()
  // H1 — empty stdout guard: do NOT cache an empty result (cache poisoning)
  if (!result) throw new Error('CLI returned empty output; not caching')
  // Cache result atomically
  await writeCachedSummary(sessionId, result)
  return result
}

// ---------------------------------------------------------------------------
// Browser IIFE — injects a loadSummaryForNode function into the inspector
// Called from web-js-timeline-controls.ts showDetails() via typeof guard.
// ---------------------------------------------------------------------------
export const TIMELINE_SUMMARY_JS = String.raw`
(function(){
function clearSummaryOverlay(){document.querySelectorAll('.summary-panel').forEach(function(el){el.remove();});}
window.clearSummaryOverlay=clearSummaryOverlay;
function loadSummaryForNode(sessionId, inspectorEl) {
  if (!sessionId || !inspectorEl) return;
  fetch('/api/summary.json?session=' + encodeURIComponent(sessionId))
    .then(function(r){ return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); })
    .then(function(d){
      if (!d || !d.found || !d.summary) return;
      var existing = inspectorEl.querySelector('.summary-panel');
      if (existing) return;
      var panel = document.createElement('div');
      panel.className = 'summary-panel';
      panel.innerHTML = '<div class="d-section"><div class="d-h">AI Summary</div><pre class="d-pre">' + escapeHtml(d.summary) + '</pre></div>';
      var body = inspectorEl.querySelector('.body');
      if (body) body.appendChild(panel);
    })
    .catch(function(e){ console.error('sessiontrace: loadSummaryForNode fetch failed', e); });
}
window.loadSummaryForNode = loadSummaryForNode;
})();
`
