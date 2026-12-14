import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'fs'
import { tmpdir, hostname } from 'os'
import { join } from 'path'

import { mergeSettingsPatch, writeSettingsPatch, readSettingsFile } from './settings-writer.js'

const roots: string[] = []

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tokentracker-settings-writer-'))
  roots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// ============================================================================
// mergeSettingsPatch (pure deep-merge)
// ============================================================================

describe('mergeSettingsPatch', () => {
  it('preserves unrelated top-level keys', () => {
    const current = { hooks: { PreToolUse: [{ matcher: '*', hooks: [] }] }, otherTopLevel: 'preserved' }
    const merged = mergeSettingsPatch(current, { skillOverrides: { 'ghost-a': 'off' } })
    expect(merged.otherTopLevel).toBe('preserved')
    expect(merged.hooks).toEqual(current.hooks)
    expect(merged.skillOverrides).toEqual({ 'ghost-a': 'off' })
  })

  it('unions permissions.deny arrays without duplicating entries', () => {
    const current = { permissions: { deny: ['Bash'] } }
    const merged = mergeSettingsPatch(current, { permissions: { deny: ['Bash', 'mcp__ghost__*'] } })
    expect((merged.permissions as { deny: string[] }).deny.sort()).toEqual(['Bash', 'mcp__ghost__*'])
  })

  it('deep-merges nested objects instead of clobbering the whole key', () => {
    const current = { permissions: { allow: ['Read'], deny: ['Bash'] } }
    const merged = mergeSettingsPatch(current, { permissions: { deny: ['mcp__ghost__*'] } })
    expect((merged.permissions as { allow: string[] }).allow).toEqual(['Read'])
    expect((merged.permissions as { deny: string[] }).deny.sort()).toEqual(['Bash', 'mcp__ghost__*'])
  })

  it('merges skillOverrides keys additively', () => {
    const current = { skillOverrides: { 'skill-x': 'user-invocable-only' } }
    const merged = mergeSettingsPatch(current, { skillOverrides: { 'ghost-a': 'off' } })
    expect(merged.skillOverrides).toEqual({ 'skill-x': 'user-invocable-only', 'ghost-a': 'off' })
  })

  // HIGH #7: same-key-overwrite path was previously untested — a patch value
  // for a key that ALREADY exists (same leaf key, different value) replaces
  // it rather than merging. This is the exact semantics the settings-advisor
  // skillOverrides guard (CRITICAL #1) exists to prevent from firing
  // unintentionally on a deliberate pre-existing override.
  it('overwrites an existing scalar value when the patch specifies the same leaf key', () => {
    const current = { skillOverrides: { 'my-skill': 'user-invocable-only' } }
    const merged = mergeSettingsPatch(current, { skillOverrides: { 'my-skill': 'off' } })
    expect(merged.skillOverrides).toEqual({ 'my-skill': 'off' })
  })
})

// ============================================================================
// writeSettingsPatch (safe read-merge-write with backup)
// ============================================================================

describe('writeSettingsPatch', () => {
  it('writes a merged file and backs up the original to settings.json.bak', async () => {
    const root = makeRoot()
    const settingsPath = join(root, 'settings.json')
    const original = { hooks: { PreToolUse: [] }, otherTopLevel: 'preserved' }
    mkdirSync(root, { recursive: true })
    writeFileSync(settingsPath, JSON.stringify(original, null, 2))

    const result = await writeSettingsPatch({ skillOverrides: { 'ghost-a': 'off' } }, settingsPath)

    expect(result.backupPath).toBe(`${settingsPath}.bak`)
    expect(existsSync(result.backupPath!)).toBe(true)
    expect(JSON.parse(readFileSync(result.backupPath!, 'utf8'))).toEqual(original)

    const written = JSON.parse(readFileSync(settingsPath, 'utf8'))
    expect(written.otherTopLevel).toBe('preserved')
    expect(written.hooks).toEqual(original.hooks)
    expect(written.skillOverrides).toEqual({ 'ghost-a': 'off' })
  })

  it('HIGH #3: never overwrites an existing .bak — preserves the pristine original across repeated applies', async () => {
    const root = makeRoot()
    const settingsPath = join(root, 'settings.json')
    const pristine = { hooks: { PreToolUse: [] }, marker: 'pristine' }
    writeFileSync(settingsPath, JSON.stringify(pristine, null, 2))

    await writeSettingsPatch({ skillOverrides: { a: 'off' } }, settingsPath)
    const afterFirstApply = JSON.parse(readFileSync(settingsPath, 'utf8'))
    expect(afterFirstApply.skillOverrides).toEqual({ a: 'off' })

    // Second apply must NOT clobber the .bak with the already-patched file.
    await writeSettingsPatch({ permissions: { deny: ['Bash'] } }, settingsPath)

    const backupContent = JSON.parse(readFileSync(`${settingsPath}.bak`, 'utf8'))
    expect(backupContent).toEqual(pristine)
    expect(backupContent).not.toEqual(afterFirstApply)
  })

  it('HIGH #4 / MEDIUM #8: leaves no leftover temp files after a successful apply (atomic temp-file+rename)', async () => {
    const root = makeRoot()
    const settingsPath = join(root, 'settings.json')
    writeFileSync(settingsPath, JSON.stringify({ existing: true }))

    await writeSettingsPatch({ skillOverrides: { a: 'off' } }, settingsPath)

    const entries = readdirSync(root)
    expect(entries.every(e => !e.includes('.tmp-'))).toBe(true)
    expect(entries.sort()).toEqual(['settings.json', 'settings.json.bak'])
  })

  it('creates the file (and parent dirs) with no backup when none existed', async () => {
    const root = makeRoot()
    const settingsPath = join(root, 'nested', '.claude', 'settings.json')

    const result = await writeSettingsPatch({ skillOverrides: { 'ghost-a': 'off' } }, settingsPath)

    expect(result.backupPath).toBeNull()
    expect(existsSync(settingsPath)).toBe(true)
    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({ skillOverrides: { 'ghost-a': 'off' } })
  })

  it('never clobbers unrelated keys already present in the file', async () => {
    const root = makeRoot()
    const settingsPath = join(root, 'settings.json')
    writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: 'command', command: 'echo hi' } }))

    await writeSettingsPatch({ permissions: { deny: ['mcp__ghost__*'] } }, settingsPath)

    const written = JSON.parse(readFileSync(settingsPath, 'utf8'))
    expect(written.statusLine).toEqual({ type: 'command', command: 'echo hi' })
  })

  // CRITICAL #2 regression: malformed settings.json must THROW (not silently
  // mask to {}), and must never be overwritten by an unvalidated write.
  it('rejects with a parse error on a malformed existing settings.json, and leaves the file untouched', async () => {
    const root = makeRoot()
    const settingsPath = join(root, 'settings.json')
    const malformed = '{ "permissions": { "deny": [ '
    writeFileSync(settingsPath, malformed)

    await expect(writeSettingsPatch({ skillOverrides: { 'ghost-a': 'off' } }, settingsPath)).rejects.toThrow()
    await expect(readSettingsFile(settingsPath)).rejects.toThrow()

    expect(readFileSync(settingsPath, 'utf8')).toBe(malformed)
    expect(existsSync(`${settingsPath}.bak`)).toBe(false)
  })

  // REM-FIX round 2, HIGH: the read->merge->write critical section itself was
  // not locked across processes/callers — two overlapping calls could each
  // read the same "current" snapshot and the later rename() would silently
  // discard the earlier patch. Real locking now serializes the section: the
  // caller that loses the race fails closed with a clear, actionable error
  // instead of silently losing its write. Race the two outcomes with
  // allSettled rather than assuming which one wins the lock.
  it('REM-FIX HIGH: two overlapping writeSettingsPatch calls — the loser fails closed with a clear error instead of silently losing its write', async () => {
    const root = makeRoot()
    const settingsPath = join(root, 'settings.json')
    writeFileSync(settingsPath, JSON.stringify({ existing: true }))

    // Which of the two concurrent callers actually wins the OS-level mkdir
    // lock race is intentionally NOT asserted — that outcome is inherently
    // racy and both outcomes are equally correct. What must hold regardless
    // of who wins: exactly one settles fulfilled, exactly one settles
    // rejected with a clear/actionable message, and the winner's own patch
    // (not the loser's, not a merge of both) is the one actually written.
    const patches = [{ skillOverrides: { a: 'off' } }, { skillOverrides: { b: 'off' } }]
    const settled = await Promise.allSettled(patches.map((p) => writeSettingsPatch(p, settingsPath)))

    const fulfilledIdx = settled.findIndex((r) => r.status === 'fulfilled')
    const rejectedIdx = settled.findIndex((r) => r.status === 'rejected')

    expect(fulfilledIdx).not.toBe(-1)
    expect(rejectedIdx).not.toBe(-1)
    expect(fulfilledIdx).not.toBe(rejectedIdx)

    const rejectedReason = (settled[rejectedIdx] as PromiseRejectedResult).reason as Error
    expect(rejectedReason.message).toMatch(/already running/i)
    // Not a raw stack trace / generic filesystem error — an actionable message.
    expect(rejectedReason.message).toMatch(/apply-settings/i)

    const winnerResult = (settled[fulfilledIdx] as PromiseFulfilledResult<Awaited<ReturnType<typeof writeSettingsPatch>>>).value
    const winnerKey = fulfilledIdx === 0 ? 'a' : 'b'
    expect(winnerResult.merged.skillOverrides).toEqual({ [winnerKey]: 'off' })

    // Lock is released once the winner completes — a later call still works
    // and merges onto whichever patch actually won, proving nothing is stuck.
    const result3 = await writeSettingsPatch({ skillOverrides: { c: 'off' } }, settingsPath)
    expect(result3.merged.skillOverrides).toEqual({ [winnerKey]: 'off', c: 'off' })
  })

  // REM-FIX round 2, MEDIUM: a process killed between writeFile(tmp,...) and
  // rename(tmp,targetPath) leaves a `<path>.tmp-<pid>-<hex>` sibling behind
  // forever (debris, not data loss — the real target file is always intact).
  // Best-effort sweep at the start of the next writeSettingsPatch call.
  it('REM-FIX MEDIUM: sweeps orphaned <path>.tmp-* files left behind by a prior crash', async () => {
    const root = makeRoot()
    const settingsPath = join(root, 'settings.json')
    writeFileSync(settingsPath, JSON.stringify({ existing: true }))
    const orphan = `${settingsPath}.tmp-99999-deadbeef`
    writeFileSync(orphan, 'stale partial content from a crashed run')

    await writeSettingsPatch({ skillOverrides: { a: 'off' } }, settingsPath)

    expect(existsSync(orphan)).toBe(false)
  })

  // REM-FIX round 3, MEDIUM: `atomicCopyFile` (used for the `.bak` backup)
  // produces a `<settings>.bak.tmp-<pid>-<hex>` sibling, a DIFFERENT prefix
  // than `<settings>.tmp-*`. The original single-prefix sweep never matched
  // it, so a crash during backup creation left these orphans behind forever.
  it('REM-FIX round 3 MEDIUM: sweeps orphaned <path>.bak.tmp-* files left behind by a crash during backup creation', async () => {
    const root = makeRoot()
    const settingsPath = join(root, 'settings.json')
    writeFileSync(settingsPath, JSON.stringify({ existing: true }))
    const orphan = `${settingsPath}.bak.tmp-12345-cafebabe`
    writeFileSync(orphan, 'stale partial backup content from a crashed run')

    await writeSettingsPatch({ skillOverrides: { a: 'off' } }, settingsPath)

    expect(existsSync(orphan)).toBe(false)
  })

  // REM-FIX round 3, CRITICAL: a process killed (SIGKILL/OOM/crash) between
  // acquireLock() and its `finally { releaseLock }` used to leave `.lock`
  // behind forever — every future run hit EEXIST and failed closed against a
  // run that will never finish. Pre-create a lock directory carrying a dead
  // (never-allocatable) pid and assert writeSettingsPatch auto-recovers
  // instead of being permanently blocked.
  it('REM-FIX round 3 CRITICAL: auto-recovers from a stale lock left behind by a crashed process (dead pid)', async () => {
    const root = makeRoot()
    const settingsPath = join(root, 'settings.json')
    writeFileSync(settingsPath, JSON.stringify({ existing: true }))

    const lockPath = `${settingsPath}.lock`
    mkdirSync(lockPath)
    writeFileSync(
      join(lockPath, 'info.json'),
      JSON.stringify({ pid: 999999, hostname: 'dead-host', createdAt: new Date(0).toISOString() }),
    )

    const result = await writeSettingsPatch({ skillOverrides: { a: 'off' } }, settingsPath)

    expect(result.merged.skillOverrides).toEqual({ a: 'off' })
    // Lock is released again after the recovered acquisition completes —
    // not left behind a second time.
    expect(existsSync(lockPath)).toBe(false)
  })

  // Companion negative case: a lock whose recorded pid IS still alive (this
  // test process itself) must keep failing closed, with the new
  // manual-recovery hint in the message — staleness recovery must never
  // misfire on a genuinely live holder.
  it('REM-FIX round 3 CRITICAL: still fails closed with manual-recovery guidance when the lock holder pid is alive', async () => {
    const root = makeRoot()
    const settingsPath = join(root, 'settings.json')
    writeFileSync(settingsPath, JSON.stringify({ existing: true }))

    const lockPath = `${settingsPath}.lock`
    mkdirSync(lockPath)
    writeFileSync(
      join(lockPath, 'info.json'),
      JSON.stringify({ pid: process.pid, hostname: hostname(), createdAt: new Date().toISOString() }),
    )

    await expect(writeSettingsPatch({ skillOverrides: { a: 'off' } }, settingsPath)).rejects.toThrow(/already running/i)
    await expect(writeSettingsPatch({ skillOverrides: { a: 'off' } }, settingsPath)).rejects.toThrow(/delete/i)

    rmSync(lockPath, { recursive: true, force: true })
  })
})
