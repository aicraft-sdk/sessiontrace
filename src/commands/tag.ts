import type { Command } from 'commander'
import {
  addTags as storeAddTags,
  removeTags as storeRemoveTags,
  setNote as storeSetNote,
  getMetadata,
  normalizeTag,
} from '../metadata/store.js'
import { clearSessionCache } from '../parser/providers.js'
import { warn } from '../fs-utils.js'

// Best-effort SQLite mirror. The JSON store is canonical; SQLite is a
// denormalized snapshot for fast filter (Phase 04). Capture-never-fails
// analogue: any SQLite error here MUST be absorbed (warn + continue) so
// the JSON write still succeeds visibly.
import { getDb } from '../timeline/index/db.js'

// `sessiontrace tag <sessionId> [--add x,y] [--remove z] [--note "..."] [--list]`
//
// Tags are user-defined freeform strings. Each tag is normalized via
// `normalizeTag()`: lowercased + trimmed, max 32 chars after trim.
// Empty / oversized tags are reported on stderr and skipped. If ALL
// requested tags are rejected, exit 1; otherwise warn and continue with
// the surviving subset.

function parseCsv(value: string | undefined): string[] {
  if (!value) return []
  return value.split(',').map((s) => s).filter((s) => s.length > 0)
}

type NormalizeOutcome = {
  accepted: string[]
  rejected: string[]
}

function normalizeBatch(input: string[]): NormalizeOutcome {
  const accepted: string[] = []
  const rejected: string[] = []
  for (const raw of input) {
    const norm = normalizeTag(raw)
    if (norm === null) rejected.push(raw)
    else accepted.push(norm)
  }
  return { accepted, rejected }
}

function reportRejections(rejected: string[]): void {
  for (const r of rejected) {
    process.stderr.write(
      `tag must be 1-32 chars after trim+lowercase: "${r}"\n`,
    )
  }
}

// Best-effort SQLite mirror. The JSON write is canonical; if SQLite
// is unavailable (Node 20, EACCES, schema drift, etc.) we silently skip
// the mirror — the next reindex/migration pass will pick the JSON state
// back up. Wrapping is critical: an SQLite open failure here must NOT
// fail a tag command.
function mirrorToSqlite(
  sessionId: string,
  tags: string[],
  note: string | undefined,
  taggedAt: string,
): void {
  try {
    const db = getDb()
    const stmt = db.prepare(`
      INSERT INTO sessions (session_id, tags, note, tagged_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        tags = excluded.tags,
        note = excluded.note,
        tagged_at = excluded.tagged_at,
        updated_at = excluded.updated_at
    `)
    stmt.run(
      sessionId,
      JSON.stringify(tags),
      note ?? null,
      taggedAt,
      new Date().toISOString(),
    )
  } catch (e) {
    warn(`tag: SQLite mirror failed (${(e as Error).message}); JSON is canonical`)
  }
}

export function register(program: Command): void {
  program
    .command('tag <sessionId>')
    .description('Tag a session (lowercased + trimmed, max 32 chars per tag). Tags persist to sessions.json in ~/.config/sessiontrace, or in TOKENTRACKER_CONFIG_DIR when that is set. Use --add / --remove / --note / --list.')
    .option('--add <tags>', 'Comma-separated list of tags to add')
    .option('--remove <tags>', 'Comma-separated list of tags to remove')
    .option('--note <text>', 'Free-form note for this session')
    .option('--list', 'Show current tags + note for this session')
    .action(async (sessionId: string, opts: { add?: string; remove?: string; note?: string; list?: boolean }) => {
      if (!sessionId || sessionId.trim().length === 0) {
        process.stderr.write('tag: sessionId is required\n')
        process.exitCode = 1
        return
      }

      // --list takes precedence: print and return.
      if (opts.list) {
        const meta = await getMetadata(sessionId)
        if (!meta || (meta.tags.length === 0 && !meta.note)) {
          console.log(`Session ${sessionId}: no tags or note set`)
          return
        }
        const sorted = [...meta.tags].sort()
        console.log(`Session ${sessionId}: tags = [${sorted.join(', ')}]`)
        if (meta.note) console.log(`Note: ${meta.note}`)
        return
      }

      let didMutate = false
      let finalTags: string[] | undefined
      let finalNote: string | undefined

      // --add
      if (opts.add !== undefined) {
        const raw = parseCsv(opts.add)
        const { accepted, rejected } = normalizeBatch(raw)
        reportRejections(rejected)
        if (raw.length > 0 && accepted.length === 0) {
          // All rejected: exit non-zero.
          process.exitCode = 1
          return
        }
        if (accepted.length > 0) {
          try {
            const result = await storeAddTags(sessionId, accepted, opts.note)
            finalTags = result.tags
            finalNote = result.note
            didMutate = true
          } catch (err) {
            process.stderr.write(`tag: write failed — ${(err as Error).message}\n`)
            process.exitCode = 1
            return
          }
        }
      }

      // --remove
      if (opts.remove !== undefined) {
        const raw = parseCsv(opts.remove)
        const { accepted, rejected } = normalizeBatch(raw)
        reportRejections(rejected)
        if (raw.length > 0 && accepted.length === 0) {
          process.exitCode = 1
          return
        }
        if (accepted.length > 0) {
          try {
            const result = await storeRemoveTags(sessionId, accepted)
            finalTags = result.tags
            finalNote = result.note
            didMutate = true
          } catch (err) {
            process.stderr.write(`tag: write failed — ${(err as Error).message}\n`)
            process.exitCode = 1
            return
          }
        }
      }

      // --note alone (no --add to bind it to)
      if (opts.note !== undefined && opts.add === undefined) {
        try {
          await storeSetNote(sessionId, opts.note)
          const meta = await getMetadata(sessionId)
          if (meta) {
            finalTags = [...meta.tags].sort()
            finalNote = meta.note
          }
          didMutate = true
        } catch (err) {
          process.stderr.write(`tag: write failed — ${(err as Error).message}\n`)
          process.exitCode = 1
          return
        }
      }

      if (!didMutate) {
        // No flags supplied: behave like --list for convenience.
        const meta = await getMetadata(sessionId)
        if (!meta || (meta.tags.length === 0 && !meta.note)) {
          console.log(`Session ${sessionId}: no tags or note set`)
          return
        }
        const sorted = [...meta.tags].sort()
        console.log(`Session ${sessionId}: tags = [${sorted.join(', ')}]`)
        if (meta.note) console.log(`Note: ${meta.note}`)
        return
      }

      // CRITICAL-A: Invalidate parseAllSessions cache so the next report/dashboard
      // call sees the freshly-written tags (not stale 60s-TTL data).
      clearSessionCache()

      // Best-effort SQLite mirror after the JSON write succeeded.
      if (finalTags !== undefined) {
        mirrorToSqlite(sessionId, finalTags, finalNote, new Date().toISOString())
      }

      // Print summary.
      const sorted = [...(finalTags ?? [])].sort()
      console.log(`Session ${sessionId}: tags = [${sorted.join(', ')}]`)
      if (finalNote) console.log(`Note: ${finalNote}`)
    })
}
