import { describe, it, expect, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  TaskStateError, ValidationError, appendEvent, appendEventIf, newTaskId, parseLog, readLog, type NewEvent,
} from './store.js'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

function storeFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tt-store-'))
  made.push(dir)
  return join(dir, 'worklog', 'events.jsonl')
}

function ev(over: Partial<NewEvent> = {}): NewEvent {
  return {
    taskID: 'task_a_1', timestamp: '2026-10-01T09:00:00.000Z', kind: 'task.started',
    project: { name: 'proj-a', path: '/fx/proj-a' }, taskTitle: 'Plan', source: { tool: 'claude' }, ...over,
  }
}

const fileLines = (f: string) => readFileSync(f, 'utf8').split('\n').filter(Boolean)

describe('store: write', () => {
  it('writes exactly the Decision 4 key set, no more', async () => {
    const f = storeFile()
    await appendEvent(f, { ...ev(), summary: 's', source: { tool: 'claude', sessionID: 'abc' } })
    const obj = JSON.parse(fileLines(f)[0]!) as Record<string, unknown>
    expect(Object.keys(obj).sort()).toEqual(['id', 'kind', 'project', 'schemaVersion', 'source', 'summary', 'taskID', 'taskTitle', 'timestamp'])
    expect(Object.keys(obj['project'] as object).sort()).toEqual(['name', 'path'])
    expect(Object.keys(obj['source'] as object).sort()).toEqual(['sessionID', 'tool'])
    expect(obj['schemaVersion']).toBe(1)
    expect(obj['id']).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('drops unknown keys passed by a caller', async () => {
    const f = storeFile()
    await appendEvent(f, { ...ev(), env: { SECRET: 'x' } } as unknown as NewEvent)
    expect(fileLines(f)[0]).not.toContain('SECRET')
  })

  it('rejects 121-char title and 501-char summary', async () => {
    const f = storeFile()
    await expect(appendEvent(f, ev({ taskTitle: 'a'.repeat(121) }))).rejects.toMatchObject({ name: 'ValidationError', code: 'title-too-long' })
    await expect(appendEvent(f, ev({ summary: 'a'.repeat(501) }))).rejects.toMatchObject({ code: 'summary-too-long' })
    await expect(appendEvent(f, ev({ taskTitle: 'a'.repeat(120), summary: 'b'.repeat(500) }))).resolves.toEqual({ written: true })
  })

  it('newline collapsed', async () => {
    const f = storeFile()
    await appendEvent(f, ev({ taskTitle: 'one\ntwo\r\nthree', summary: 'a\n\n b' }))
    const obj = JSON.parse(fileLines(f)[0]!) as { taskTitle: string; summary: string }
    expect(obj.taskTitle).toBe('one two three')
    expect(obj.summary).toBe('a b')
  })

  it('strips ANSI escapes, control characters and bidi overrides', async () => {
    const f = storeFile()
    await appendEvent(f, ev({ taskTitle: '\u001b[31mred\u001b[0m\u0007 \u202Eevil\u0000 \u001b]0;title\u0007ok' }))
    expect((JSON.parse(fileLines(f)[0]!) as { taskTitle: string }).taskTitle).toBe('red evil ok')
  })

  it('redacts obvious secret shapes', async () => {
    const f = storeFile()
    await appendEvent(f, ev({ summary: 'used sk-ant-api03-abcdefghijklmnopqrstuv and ghp_abcdefghijklmnopqrstuvwxyz0123456789 and AKIAABCDEFGHIJKLMNOP' }))
    const s = (JSON.parse(fileLines(f)[0]!) as { summary: string }).summary
    expect(s).toBe('used [redacted] and [redacted] and [redacted]')
  })

  describe('redaction of further secret shapes (best effort)', () => {
    const cases: Array<[string, string, string]> = [
      ['fine-grained GitHub token', `pushed with github_pat_${'A1b2C3d4E5'.repeat(4)} today`, 'pushed with [redacted] today'],
      ['Stripe live key', `key ${'sk'}_live_${'abcdef0123456789'}XYZ ok`, 'key [redacted] ok'],
      ['Stripe restricted test key', `key ${'rk'}_test_${'abcdef0123456789'}XYZ ok`, 'key [redacted] ok'],
      ['Google API key', `maps AIza${'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p'} ok`, 'maps [redacted] ok'],
      ['npm token', `publish npm_${'a1B2c3D4e5'.repeat(3)}x ok`, 'publish [redacted] ok'],
      ['URL userinfo', 'cloned https://alice:s3cret@example.com/repo.git ok', 'cloned https://[redacted]@example.com/repo.git ok'],
      ['password assignment', 'set password=hunter2 now', 'set [redacted] now'],
      ['token colon', 'env TOKEN: abc123xyz here', 'env [redacted] here'],
      ['api key assignment', 'config api_key = zzz999 end', 'config [redacted] end'],
    ]
    it.each(cases)('%s', async (_name, input, expected) => {
      const f = storeFile()
      await appendEvent(f, ev({ summary: input }))
      expect((JSON.parse(fileLines(f)[0]!) as { summary: string }).summary).toBe(expected)
    })

    it('leaves ordinary prose alone', async () => {
      const prose = 'Fixed the token refresh bug, rotated the password policy doc, kept sk-learn notes, see https://example.com/a/b?x=1 and user@example.com'
      const f = storeFile()
      await appendEvent(f, ev({ summary: prose }))
      expect((JSON.parse(fileLines(f)[0]!) as { summary: string }).summary).toBe(prose)
    })
  })

  describe('invisible and hidden characters', () => {
    const chr = (...cps: number[]): string => String.fromCodePoint(...cps)
    const hidden: Array<[string, string]> = [
      ['Arabic letter mark U+061C', chr(0x61c)],
      ['Unicode tag characters U+E0041', chr(0xe0041, 0xe007f)],
      ['soft hyphen U+00AD', chr(0xad)],
      ['invisible operators U+2061-2064', chr(0x2061, 0x2062, 0x2063, 0x2064)],
      ['variation selectors U+FE00-FE0F', chr(0xfe00, 0xfe0f)],
      ['Mongolian vowel separator U+180E', chr(0x180e)],
      ['Hangul fillers U+3164 U+115F', chr(0x3164, 0x115f)],
      ['zero-width and direction marks U+200B-200F', chr(0x200b, 0x200c, 0x200d, 0x200e, 0x200f)],
      ['bidi embeddings and overrides U+202A-202E', chr(0x202a, 0x202b, 0x202c, 0x202d, 0x202e)],
      ['bidi isolates U+2066-2069', chr(0x2066, 0x2067, 0x2068, 0x2069)],
    ]
    it.each(hidden)('%s is removed from title and summary', async (_name, h) => {
      const f = storeFile()
      await appendEvent(f, ev({ taskTitle: `ab${h}cd`, summary: `x${h}y${h}z` }))
      const obj = JSON.parse(fileLines(f)[0]!) as { taskTitle: string; summary: string }
      expect(obj.taskTitle).toBe('abcd')
      expect(obj.summary).toBe('xyz')
    })
    it.each(hidden)('%s makes a project path invalid (rejected, not stripped)', async (_name, h) => {
      const f = storeFile()
      await expect(appendEvent(f, ev({ project: { name: 'p', path: `/fx/pro${h}j` } }))).rejects.toMatchObject({ code: 'bad-project' })
    })
    it('normalizes text to NFC but leaves a decomposed path as the filesystem gave it', async () => {
      const f = storeFile()
      const decomposed = `cafe${chr(0x301)}`
      await appendEvent(f, ev({ taskTitle: decomposed, project: { name: 'p', path: `/fx/${decomposed}` } }))
      const obj = JSON.parse(fileLines(f)[0]!) as { taskTitle: string; project: { path: string } }
      expect(obj.taskTitle).toBe(`caf${chr(0xe9)}`)
      expect(obj.project.path).toBe(`/fx/${decomposed}`)
    })
  })

  it('unicode and quotes round-trip', async () => {
    const f = storeFile()
    await appendEvent(f, ev({ taskTitle: 'Za\u017c\u00f3\u0142\u0107 "g\u0119\u015bl\u0105" ja\u017a\u0144 \u65e5\u672c\u8a9e \ud83d\ude80' }))
    expect((await readLog(f)).events[0]?.taskTitle).toBe('Za\u017c\u00f3\u0142\u0107 "g\u0119\u015bl\u0105" ja\u017a\u0144 \u65e5\u672c\u8a9e \ud83d\ude80')
  })

  it('rejects an empty or non-ISO timestamp, an unknown kind, and absurd project paths', async () => {
    const f = storeFile()
    await expect(appendEvent(f, ev({ timestamp: 'yesterday' }))).rejects.toMatchObject({ code: 'bad-timestamp' })
    await expect(appendEvent(f, ev({ timestamp: '2026-02-30T00:00:00.000Z' }))).rejects.toMatchObject({ code: 'bad-timestamp' })
    await expect(appendEvent(f, ev({ kind: 'task.deleted' as NewEvent['kind'] }))).rejects.toMatchObject({ code: 'bad-kind' })
    await expect(appendEvent(f, ev({ project: { name: 'p', path: 'relative/path' } }))).rejects.toMatchObject({ code: 'bad-project' })
    await expect(appendEvent(f, ev({ project: { name: 'p', path: `/${'a'.repeat(2000)}` } }))).rejects.toMatchObject({ code: 'bad-project' })
    await expect(appendEvent(f, ev({ project: { name: 'p', path: '/a/\u0000b' } }))).rejects.toMatchObject({ code: 'bad-project' })
    await expect(appendEvent(f, ev({ taskID: '' }))).rejects.toMatchObject({ code: 'bad-task-id' })
    await expect(appendEvent(f, ev({ taskID: 'x\ny' }))).rejects.toMatchObject({ code: 'bad-task-id' })
  })

  it('ValidationError exposes a code', () => {
    const e = new ValidationError('x-code', 'msg')
    expect([e.code, e.message, e.name]).toEqual(['x-code', 'msg', 'ValidationError'])
  })

  it('newTaskId matches the Decision 4 shape and is unique', () => {
    const a = newTaskId()
    expect(a).toMatch(/^task_[0-9a-z]+_[0-9a-f]{8}$/)
    expect(newTaskId()).not.toBe(a)
  })
})

describe('store: read', () => {
  it('missing file is an empty log', async () => {
    expect(await readLog(join(storeFile(), 'nope'))).toEqual({ events: [], problems: [], truncatedTail: false })
  })

  it('truncated tail skipped silently', async () => {
    const f = storeFile()
    await appendEvent(f, ev())
    writeFileSync(f, `${readFileSync(f, 'utf8')}{"schemaVersion":1,"id":"x","taskI`, { flag: 'w' })
    const r = await readLog(f)
    expect(r.events).toHaveLength(1)
    expect(r.problems).toEqual([])
    expect(r.truncatedTail).toBe(true)
  })

  it('malformed middle line reported as line 2', async () => {
    const f = storeFile()
    await appendEvent(f, ev())
    writeFileSync(f, `${readFileSync(f, 'utf8')}not json\n`)
    await appendEvent(f, ev({ kind: 'task.reported', summary: 'x' }))
    const r = await readLog(f)
    expect(r.events.map((e) => e.kind)).toEqual(['task.started', 'task.reported'])
    expect(r.problems).toEqual([{ line: 2, reason: 'malformed' }])
  })

  it('schemaVersion 2 reported as future-version', () => {
    const good = JSON.stringify({ schemaVersion: 1, id: 'i', taskID: 't', timestamp: '2026-10-01T09:00:00.000Z', kind: 'task.started', project: { name: 'p', path: '/p' }, source: { tool: 'c' } })
    const future = JSON.stringify({ schemaVersion: 2, id: 'j', taskID: 't', timestamp: '2026-10-01T09:00:00.000Z', kind: 'task.started', project: { name: 'p', path: '/p' }, source: { tool: 'c' } })
    const r = parseLog(`${good}\n${future}\n`)
    expect(r.events).toHaveLength(1)
    expect(r.problems).toEqual([{ line: 2, reason: 'future-version' }])
  })

  it('structurally wrong lines and over-long lines are malformed, blank lines skipped', () => {
    const r = parseLog(`\n[]\n{"schemaVersion":1}\n${'x'.repeat(70_000)}\n\n`)
    expect(r.events).toEqual([])
    expect(r.problems).toEqual([{ line: 2, reason: 'malformed' }, { line: 3, reason: 'malformed' }, { line: 4, reason: 'malformed' }])
    expect(r.truncatedTail).toBe(false)
  })

  it('a line whose timestamp is not UTC ISO (offset, no zone, rolled-over date) is malformed, like the writer would refuse it', () => {
    const base = { schemaVersion: 1, id: 'e1', taskID: 't', kind: 'task.started', project: { name: 'p', path: '/fx/p' }, source: { tool: 'x' } }
    const line = (timestamp: string) => JSON.stringify({ ...base, timestamp })
    const text = [
      line('2026-10-01T09:00:00Z'),
      line('2026-10-01T09:00:00+02:00'),
      line('2026-10-01T09:00:00'),
      line('2026-02-30T00:00:00Z'),
      line('yesterday'),
      '',
    ].join('\n')
    const { events, problems } = parseLog(text)
    expect(events.map((e) => e.timestamp)).toEqual(['2026-10-01T09:00:00.000Z'])
    expect(problems).toEqual([{ line: 2, reason: 'malformed' }, { line: 3, reason: 'malformed' }, { line: 4, reason: 'malformed' }, { line: 5, reason: 'malformed' }])
  })

  it('PP-6 readLog never throws on 100 random buffers', async () => {
    const f = storeFile()
    mkdirSync(join(f, '..'), { recursive: true })
    let seed = 12345
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed }
    for (let i = 0; i < 100; i++) {
      const len = rnd() % 600
      const buf = new Uint8Array(len)
      for (let j = 0; j < len; j++) buf[j] = rnd() % 4 === 0 ? 10 : rnd() % 256
      writeFileSync(f, buf)
      const r = await readLog(f)
      expect(Array.isArray(r.events), `seed run ${i}`).toBe(true)
    }
  })
})

describe('store: appendEventIf', () => {
  const askArchived = (id: string) => (events: Array<{ taskID: string; kind: string }>) =>
    events.some((e) => e.taskID === id && e.kind === 'task.archived') ? ({ ok: 'skip' } as const) : ({ ok: true } as const)

  it('appendEventIf runs check against lines written by the previous holder', async () => {
    const f = storeFile()
    await appendEvent(f, ev({ taskID: 't1' }))
    const seen: string[] = []
    await appendEventIf(f, ev({ taskID: 't1', kind: 'task.reported', summary: 's' }), (events) => {
      seen.push(...events.map((e) => e.kind))
      return { ok: true }
    })
    expect(seen).toEqual(['task.started'])
    expect(fileLines(f)).toHaveLength(2)
  })

  it('two concurrent appendEventIf archives write one line', async () => {
    const f = storeFile()
    await appendEvent(f, ev({ taskID: 't1' }))
    const archive = () => appendEventIf(f, ev({ taskID: 't1', kind: 'task.archived' }), askArchived('t1'))
    const results = await Promise.all([archive(), archive()])
    expect(results.map((r) => r.written).sort()).toEqual([false, true])
    expect(fileLines(f)).toHaveLength(2)
  })

  it('a failing check throws TaskStateError with its code and writes nothing', async () => {
    const f = storeFile()
    await appendEvent(f, ev({ taskID: 't1' }))
    const err = await appendEventIf(f, ev({ taskID: 't2', kind: 'task.reported' }), () => ({ ok: false, code: 2, message: 'unknown task t2' })).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TaskStateError)
    expect(err).toMatchObject({ code: 2, message: 'unknown task t2' })
    expect(fileLines(f)).toHaveLength(1)
  })

  it('validation happens before the lock: an invalid event never creates the file', async () => {
    const f = storeFile()
    await expect(appendEventIf(f, ev({ taskTitle: 'a'.repeat(500) }), () => ({ ok: true }))).rejects.toBeInstanceOf(ValidationError)
    await expect(readLog(f)).resolves.toEqual({ events: [], problems: [], truncatedTail: false })
  })
})
