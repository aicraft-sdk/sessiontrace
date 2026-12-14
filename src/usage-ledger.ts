import { readFileSync } from 'fs'
import { homedir } from 'os'
import * as path from 'path'

/** Matches optional `phase` on `@ai-craft/agent-loop` JSONL rows (`planner` | `execute`). */
export type AiCraftUsageLedgerPhase = 'planner' | 'execute'

/** Read model of `packages/agent-loop` `UsageLedgerRecord` — duplicated to avoid a package dependency. */
export interface AiCraftUsageLedgerRecord {
  ts: string
  runId: string
  provider: string
  auth: string
  model: string
  tier: string
  phase?: AiCraftUsageLedgerPhase
  inputTokens: number
  outputTokens: number
  cacheCreationTokens?: number
  cacheReadTokens?: number
  cacheTtlAsked?: string
  estimatedUsdNoCache: number
  estimatedUsdActual: number
  savingsUsd: number
}

/** Resolve path for reads: CLI `--file`, then `AICRAFT_USAGE_LOG`, then ~/.ai-craft default. */
export function resolveAiCraftUsageLedgerPath(cliFile?: string): string {
  if (cliFile !== undefined && cliFile.length > 0) return cliFile
  const raw = process.env['AICRAFT_USAGE_LOG']
  if (raw !== undefined && raw !== '' && raw.length > 0) return raw
  return path.join(homedir(), '.ai-craft', 'usage.jsonl')
}

function numOk(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

export function parseUsageLedgerLine(line: string): AiCraftUsageLedgerRecord | null {
  const t = line.trim()
  if (!t) return null
  let o: unknown
  try {
    o = JSON.parse(t) as unknown
  } catch {
    return null
  }
  if (!o || typeof o !== 'object') return null
  const r = o as Record<string, unknown>
  const phaseRaw = r['phase']
  if (phaseRaw !== undefined && phaseRaw !== 'planner' && phaseRaw !== 'execute') return null

  const stringKeys = ['ts', 'runId', 'provider', 'auth', 'model', 'tier'] as const
  for (const k of stringKeys) {
    if (typeof r[k] !== 'string' || (r[k] as string).length === 0) return null
  }
  if (!numOk(r['inputTokens']) || !numOk(r['outputTokens'])) return null
  if (!numOk(r['estimatedUsdNoCache']) || !numOk(r['estimatedUsdActual']) || !numOk(r['savingsUsd'])) return null

  const rec: AiCraftUsageLedgerRecord = {
    ts: r['ts'] as string,
    runId: r['runId'] as string,
    provider: r['provider'] as string,
    auth: r['auth'] as string,
    model: r['model'] as string,
    tier: r['tier'] as string,
    inputTokens: r['inputTokens'] as number,
    outputTokens: r['outputTokens'] as number,
    estimatedUsdNoCache: r['estimatedUsdNoCache'] as number,
    estimatedUsdActual: r['estimatedUsdActual'] as number,
    savingsUsd: r['savingsUsd'] as number,
  }
  if (phaseRaw === 'planner' || phaseRaw === 'execute') rec.phase = phaseRaw
  if (numOk(r['cacheCreationTokens'])) rec.cacheCreationTokens = r['cacheCreationTokens']
  if (numOk(r['cacheReadTokens'])) rec.cacheReadTokens = r['cacheReadTokens']
  if (typeof r['cacheTtlAsked'] === 'string') rec.cacheTtlAsked = r['cacheTtlAsked']
  return rec
}

export function loadUsageLedgerFromString(body: string): {
  records: AiCraftUsageLedgerRecord[]
  skippedLines: number
} {
  const lines = body.split(/\r?\n/)
  const records: AiCraftUsageLedgerRecord[] = []
  let skippedLines = 0
  for (const line of lines) {
    if (!line.trim()) continue
    const rec = parseUsageLedgerLine(line)
    if (!rec) {
      skippedLines += 1
      continue
    }
    records.push(rec)
  }
  return { records, skippedLines }
}

export function loadUsageLedgerFromFile(filePath: string): {
  records: AiCraftUsageLedgerRecord[]
  skippedLines: number
} {
  const body = readFileSync(filePath, 'utf8')
  return loadUsageLedgerFromString(body)
}

export interface UsageLedgerRollup {
  distinctRunIds: number
  totalUsdActual: number
  totalUsdNoCache: number
  totalSavingsUsd: number
  byPhase: Record<string, { rows: number; usdActual: number; savingsUsd: number }>
  byModel: Record<string, { rows: number; usdActual: number }>
}

export function summarizeUsageLedger(records: AiCraftUsageLedgerRecord[]): UsageLedgerRollup {
  const runIds = new Set<string>()
  let totalUsdActual = 0
  let totalUsdNoCache = 0
  let totalSavingsUsd = 0
  const byPhase: UsageLedgerRollup['byPhase'] = {}
  const byModel: UsageLedgerRollup['byModel'] = {}

  for (const row of records) {
    runIds.add(row.runId)
    totalUsdActual += row.estimatedUsdActual
    totalUsdNoCache += row.estimatedUsdNoCache
    totalSavingsUsd += row.savingsUsd

    const phaseKey = row.phase ?? '(unspecified)'
    const p = byPhase[phaseKey] ?? { rows: 0, usdActual: 0, savingsUsd: 0 }
    p.rows += 1
    p.usdActual += row.estimatedUsdActual
    p.savingsUsd += row.savingsUsd
    byPhase[phaseKey] = p

    const m = byModel[row.model] ?? { rows: 0, usdActual: 0 }
    m.rows += 1
    m.usdActual += row.estimatedUsdActual
    byModel[row.model] = m
  }

  return {
    distinctRunIds: runIds.size,
    totalUsdActual,
    totalUsdNoCache,
    totalSavingsUsd,
    byPhase,
    byModel,
  }
}
