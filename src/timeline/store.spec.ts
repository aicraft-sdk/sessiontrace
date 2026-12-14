import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, symlinkSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { appendEvent, readEvents, eventFilePath } from './store.js'
import type { TimelineEvent } from './types.js'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'timeline-test-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const sample = (overrides: Partial<TimelineEvent> = {}): TimelineEvent => ({
  ts: '2026-04-27T12:00:00.000Z',
  sessionId: 'sess-1',
  projectId: '-Users-david-foo',
  cwd: '/Users/david/foo',
  hookType: 'PreToolUse',
  toolName: 'Read',
  toolInput: '{"file_path":"/etc/hosts"}',
  ...overrides,
})

describe('eventFilePath', () => {
  it('puts <project>__<session>.jsonl under root', () => {
    const path = eventFilePath({ projectId: '-Users-foo', sessionId: 'sess-9' }, root)
    expect(path).toBe(join(root, '-Users-foo__sess-9.jsonl'))
  })

  it('substitutes path separators in projectId/sessionId for safety', () => {
    const path = eventFilePath({ projectId: 'a/b', sessionId: 'c\\d' }, root)
    expect(path).toBe(join(root, 'a_b__c_d.jsonl'))
  })

  it('falls back to placeholder when projectId or sessionId is empty', () => {
    const path = eventFilePath({ projectId: '', sessionId: '' }, root)
    expect(path).toBe(join(root, 'unknown-project__unknown-session.jsonl'))
  })
})

describe('appendEvent', () => {
  it('writes one JSONL line and creates the directory', async () => {
    const event = sample()
    await appendEvent(event, root)
    const file = readFileSync(eventFilePath(event, root), 'utf8')
    const lines = file.split('\n').filter(Boolean)
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!)).toEqual(event)
  })

  it('appends additional events to the same session file', async () => {
    await appendEvent(sample({ ts: '2026-04-27T12:00:00.000Z' }), root)
    await appendEvent(sample({ ts: '2026-04-27T12:00:01.000Z', hookType: 'PostToolUse' }), root)
    const file = readFileSync(eventFilePath(sample(), root), 'utf8')
    expect(file.split('\n').filter(Boolean)).toHaveLength(2)
  })

  it('writes different sessions to different files', async () => {
    await appendEvent(sample({ sessionId: 'a' }), root)
    await appendEvent(sample({ sessionId: 'b' }), root)
    const events = await readEvents(root)
    expect(events.map(e => e.sessionId).sort()).toEqual(['a', 'b'])
  })
})

describe('readEvents', () => {
  it('returns [] when the directory does not exist', async () => {
    const events = await readEvents(join(root, 'does-not-exist'))
    expect(events).toEqual([])
  })

  it('returns [] when the directory is empty', async () => {
    const events = await readEvents(root)
    expect(events).toEqual([])
  })

  it('skips files that are not .jsonl', async () => {
    writeFileSync(join(root, 'README.md'), 'noise')
    const events = await readEvents(root)
    expect(events).toEqual([])
  })

  it('returns events sorted by timestamp', async () => {
    await appendEvent(sample({ ts: '2026-04-27T12:00:02.000Z', sessionId: 'a' }), root)
    await appendEvent(sample({ ts: '2026-04-27T12:00:00.000Z', sessionId: 'a' }), root)
    await appendEvent(sample({ ts: '2026-04-27T12:00:01.000Z', sessionId: 'a' }), root)
    const events = await readEvents(root)
    expect(events.map(e => e.ts)).toEqual([
      '2026-04-27T12:00:00.000Z',
      '2026-04-27T12:00:01.000Z',
      '2026-04-27T12:00:02.000Z',
    ])
  })

  it('refuses symlinked event files (phase-2 hardening)', async () => {
    const realFile = join(root, 'real.jsonl')
    writeFileSync(realFile, JSON.stringify(sample({ sessionId: 'real' })) + '\n')
    const linkFile = join(root, 'link.jsonl')
    symlinkSync(realFile, linkFile)
    const events = await readEvents(root)
    // Only the real file is read; the symlink's content is skipped, so
    // we should see exactly 1 occurrence of sessionId='real', not 2.
    expect(events.filter(e => e.sessionId === 'real')).toHaveLength(1)
  })

  it('skips malformed JSONL lines without crashing', async () => {
    mkdirSync(root, { recursive: true })
    const file = join(root, 'mixed.jsonl')
    writeFileSync(
      file,
      [
        JSON.stringify(sample({ ts: '2026-04-27T12:00:00.000Z' })),
        '{ broken json',
        '',
        JSON.stringify(sample({ ts: '2026-04-27T12:00:01.000Z' })),
      ].join('\n') + '\n',
    )
    const events = await readEvents(root)
    expect(events).toHaveLength(2)
  })
})
