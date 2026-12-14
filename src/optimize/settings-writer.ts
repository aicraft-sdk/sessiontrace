import { readFile, writeFile, copyFile, mkdir, rename, rm, readdir, unlink } from 'fs/promises'
import { existsSync } from 'fs'
import { hostname } from 'os'
import { basename, dirname, join } from 'path'
import { randomBytes } from 'crypto'
import { homeDir } from '../paths.js'

// Mirrors commands/init-hooks.ts's safe read-merge-write pattern for
// ~/.claude/settings.json, extended with a pre-write .bak backup so an
// applied optimize --apply-settings patch can always be undone.

export function defaultSettingsPath(): string {
  return join(homeDir('the Claude settings file'), '.claude', 'settings.json')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Deep-merge `patch` into `current`. Arrays are unioned (deduped) rather
 * than replaced; plain objects are merged key-by-key; every other value is
 * overwritten. Never touches keys not present in `patch`.
 */
export function mergeSettingsPatch(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...current }
  for (const [key, value] of Object.entries(patch)) {
    if (Array.isArray(value)) {
      // Known limitation (MEDIUM, disclosed not fixed): Set-based dedup only
      // works correctly for arrays of primitives (strings/numbers) — that's
      // every array this module currently merges (permissions.allow/deny).
      // If a future detector ever emits an array-of-objects patch, Set
      // dedup will treat distinct-but-deep-equal objects as unique and the
      // union will accumulate duplicates. No current detector does this, so
      // no functional fix is implemented now.
      const existing = Array.isArray(result[key]) ? (result[key] as unknown[]) : []
      result[key] = Array.from(new Set([...existing, ...value]))
    } else if (isPlainObject(value)) {
      const existing = isPlainObject(result[key]) ? (result[key] as Record<string, unknown>) : {}
      result[key] = mergeSettingsPatch(existing, value)
    } else {
      result[key] = value
    }
  }
  return result
}

/**
 * Read and parse a settings.json-shaped file. Missing file (ENOENT) degrades
 * to `{}`; a malformed-JSON file THROWS (does not mask to `{}`) so that every
 * call site — advisor-guard reads and write-time reads alike — sees the same
 * "this file is broken" signal instead of silently disagreeing on what the
 * current settings look like.
 */
export async function readSettingsFile(path: string): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(path, 'utf8')
    if (!raw.trim()) return {}
    return JSON.parse(raw) as Record<string, unknown>
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw err
  }
}

export interface SettingsWriteResult {
  path: string
  backupPath: string | null
  merged: Record<string, unknown>
}

function tempPathFor(targetPath: string): string {
  return `${targetPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
}

// Atomic write: write to a sibling temp file, then rename over the target.
// rename() is atomic on POSIX filesystems, so a crash or kill mid-write can
// never leave `targetPath` truncated/corrupted (MEDIUM #8) — readers always
// see either the old complete content or the new complete content, never a
// partial write.
async function atomicWriteFile(targetPath: string, content: string): Promise<void> {
  const tmp = tempPathFor(targetPath)
  await writeFile(tmp, content, 'utf8')
  await rename(tmp, targetPath)
}

async function atomicCopyFile(srcPath: string, destPath: string): Promise<void> {
  const tmp = tempPathFor(destPath)
  await copyFile(srcPath, tmp)
  await rename(tmp, destPath)
}

function lockPathFor(targetPath: string): string {
  return `${targetPath}.lock`
}

interface LockInfo {
  pid: number
  hostname: string
  createdAt: string
}

function lockInfoPathFor(lockPath: string): string {
  return join(lockPath, 'info.json')
}

// Best-effort read of the {pid, hostname, createdAt} marker a live lock
// holder writes just after winning the mkdir race. `null` covers every
// "can't tell" case (file missing — e.g. a holder that crashed between
// mkdir and the info-file write — malformed JSON, or a read error): callers
// must treat `null` as "assume alive" (fail closed), never as "assume dead".
async function readLockInfo(lockPath: string): Promise<LockInfo | null> {
  try {
    const raw = await readFile(lockInfoPathFor(lockPath), 'utf8')
    const parsed = JSON.parse(raw) as Partial<LockInfo>
    if (typeof parsed.pid !== 'number') return null
    return { pid: parsed.pid, hostname: String(parsed.hostname ?? ''), createdAt: String(parsed.createdAt ?? '') }
  } catch {
    return null
  }
}

// `process.kill(pid, 0)` sends no signal; it only probes whether the pid is
// reachable. ESRCH = no such process = dead. Any other outcome (no throw, or
// EPERM for a live process owned by another user) means we cannot prove the
// process is dead, so we must treat it as alive — staleness recovery must
// never misfire on a merely-inaccessible-but-live holder.
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

// REM-FIX round 2, HIGH: real cross-process locking around the full
// read -> merge -> write critical section. `mkdir` (non-recursive) is
// atomic at the OS level — exactly one concurrent caller can create a given
// directory, so it doubles as a zero-dependency mutex (no proper-lockfile or
// similar package exists anywhere in this monorepo's dependency tree —
// verified via `pnpm why proper-lockfile` before choosing this approach).
// The loser fails closed immediately with an actionable message rather than
// blocking/retrying: fail-fast is both simpler to reason about and the more
// testable behavior (a caller can react to the error instead of silently
// waiting), and matches this module's existing fail-closed style (see the
// malformed-JSON path in readSettingsFile).
//
// REM-FIX round 3, CRITICAL: a process killed (SIGKILL/OOM/crash) between
// acquiring the lock and its `finally { releaseLock }` used to leave the
// lock directory behind forever — every future run would hit EEXIST and
// fail closed against a run that will never finish. The winner now writes a
// {pid, hostname, createdAt} marker into the lock dir right after mkdir
// succeeds; a loser hitting EEXIST reads that marker back and checks
// liveness. A dead holder's lock is stale: reclaim it (remove the directory)
// and retry acquisition exactly once (`allowStaleRetry` guards against
// looping forever if the retry immediately loses to a genuinely live
// holder). A live holder (or an unreadable/missing marker, which we cannot
// prove is dead) keeps the existing fail-closed behavior, now with an
// actionable manual-recovery hint in the error message.
async function acquireLock(targetPath: string, allowStaleRetry = true): Promise<string> {
  const lockPath = lockPathFor(targetPath)
  try {
    await mkdir(lockPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      const info = await readLockInfo(lockPath)
      if (info && !isProcessAlive(info.pid) && allowStaleRetry) {
        await rm(lockPath, { recursive: true, force: true }).catch(() => {})
        return acquireLock(targetPath, false)
      }
      const holderNote = info ? ` by pid ${info.pid} on ${info.hostname} (started ${info.createdAt})` : ''
      throw new Error(
        `another tokentracker optimize --apply-settings is already running (lock held at ${lockPath}${holderNote})`
        + ` — wait for it to finish and retry, or if you're sure no other run is in progress, delete ${lockPath}`,
      )
    }
    throw err
  }
  // Best-effort: failing to write the marker must not fail lock acquisition
  // (the mkdir mutex still holds); it only degrades this lock instance's own
  // future staleness recovery to the safe "assume alive" fail-closed default.
  const info: LockInfo = { pid: process.pid, hostname: hostname(), createdAt: new Date().toISOString() }
  await writeFile(lockInfoPathFor(lockPath), JSON.stringify(info), 'utf8').catch(() => {})
  return lockPath
}

async function releaseLock(lockPath: string): Promise<void> {
  // Best-effort: releasing must never throw and mask the real result/error
  // of the critical section it guarded.
  await rm(lockPath, { recursive: true, force: true }).catch(() => {})
}

// Exported so other in-repo writers to the same settings.json (e.g.
// commands/init-hooks.ts) can serialize their own read-mutate-write
// sequences against this module's lock, keyed on the same settings path.
export { acquireLock, releaseLock }

// REM-FIX round 2, MEDIUM: a process killed between writeFile(tmp,...) and
// rename(tmp,targetPath) leaves a `<path>.tmp-<pid>-<hex>` sibling behind
// forever — debris, not data loss (targetPath itself is always left intact
// by atomicWriteFile/atomicCopyFile). Best-effort sweep of matching orphans
// at the start of each locked write so they don't accumulate indefinitely.
//
// REM-FIX round 3, MEDIUM: the sweep only matched `<settings>.tmp-*`, but
// `atomicCopyFile` (used for the `.bak` backup) produces
// `<settings>.bak.tmp-<pid>-<hex>` via `tempPathFor(backupPath)` — a
// different prefix that the original single-prefix filter never matched, so
// a crash during backup creation left those orphans behind forever. Sweep
// both prefixes explicitly rather than one shared pattern, since the two are
// the only orphan shapes this module's own atomic writes can ever produce.
async function cleanupOrphanTempFiles(targetPath: string): Promise<void> {
  const dir = dirname(targetPath)
  const base = basename(targetPath)
  const prefixes = [`${base}.tmp-`, `${base}.bak.tmp-`]
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return // parent dir doesn't exist yet (first-ever write) — nothing to sweep
  }
  await Promise.all(
    entries
      .filter((name) => prefixes.some((prefix) => name.startsWith(prefix)))
      .map((name) => unlink(join(dir, name)).catch(() => {})), // best-effort; ignore races with another cleanup
  )
}

/**
 * Read the settings file at `settingsPath` (defaulting to
 * ~/.claude/settings.json), back it up to `<path>.bak` if it exists,
 * deep-merge `patch` in, and write the result back.
 *
 * Concurrency: the full read -> merge -> write sequence below runs inside a
 * real cross-process lock (see `acquireLock`/`releaseLock`, both exported so
 * other in-repo writers to the same settings.json can share it). Two
 * overlapping --apply-settings runs can no longer silently discard each
 * other's patch, and neither can `tokentracker init-hooks`, which now wraps
 * its own read-mutate-write around this same lock keyed on the same
 * settings path (see `commands/init-hooks.ts`). This does NOT protect
 * against a settings.json mutation made outside tokentracker entirely (e.g.
 * a live Claude Code process editing the file directly) — nothing outside
 * this codebase participates in the lock. The caller that loses the lock
 * race fails closed with a clear error instead of proceeding; a lock left
 * behind by a crashed holder is detected as stale (dead pid) and
 * auto-reclaimed rather than blocking every future run forever. The write
 * step itself remains atomic (temp-file + rename) as defense in depth, so
 * even a crash mid-write can never leave settingsPath truncated or
 * corrupted.
 */
export async function writeSettingsPatch(
  patch: Record<string, unknown>,
  settingsPath: string = defaultSettingsPath(),
): Promise<SettingsWriteResult> {
  // Must exist before the lock directory can be created under it.
  await mkdir(dirname(settingsPath), { recursive: true })

  const lockPath = await acquireLock(settingsPath)
  try {
    await cleanupOrphanTempFiles(settingsPath)

    const fileExisted = existsSync(settingsPath)
    const current = fileExisted ? await readSettingsFile(settingsPath) : {}

    let backupPath: string | null = null
    if (fileExisted) {
      backupPath = `${settingsPath}.bak`
      // HIGH #3: refuse to overwrite an existing .bak. It must stay the
      // untouched, pristine pre-any-apply original so a user can always fully
      // restore with one `mv settings.json.bak settings.json` — even after
      // multiple --apply-settings runs. If a .bak is already present, skip
      // re-copying; backupPath is still reported so caller messaging stays
      // accurate ("a backup exists at X").
      if (!existsSync(backupPath)) {
        await atomicCopyFile(settingsPath, backupPath)
      }
    }

    const merged = mergeSettingsPatch(current, patch)
    await atomicWriteFile(settingsPath, JSON.stringify(merged, null, 2) + '\n')

    return { path: settingsPath, backupPath, merged }
  } finally {
    await releaseLock(lockPath)
  }
}
