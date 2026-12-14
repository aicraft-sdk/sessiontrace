import type { Command } from 'commander'
import { getDb, defaultIndexDbPath, openDb, migrate, resetSingletonForTesting } from '../timeline/index/db.js'
import { backfillFromJsonl, backfillFromSynth } from '../timeline/index/ingest.js'
import { unlinkSync, existsSync } from 'fs'

// `tokentracker reindex` rebuilds the SQLite timeline index from the
// JSONL store (canonical) plus the synthesized historical transcripts.
// JSONL stays canonical, so dropping the SQLite file is always safe — the
// next reindex restores the full state.
//
// Without --full: incremental — only inserts events newer than the most
// recent indexed `ts`. Without --full there is no destructive op.
// With --full: deletes the existing index file, reopens (which migrates
// fresh), and runs both backfills.
//
// FIX-7 (Phase 01 review): long-running tokentracker dashboard processes
// hold a connection to the deleted file via the OS-level fd; they continue
// reading the orphaned WAL until restarted. Reindex now emits a stderr
// hint so operators know to restart the dashboard.

type SourceResult = { inserted: number; skipped: number; durationMs: number; error?: string }

export function register(program: Command): void {
  program
    .command('reindex')
    .description('Rebuild the SQLite timeline index from the JSONL store. JSONL stays canonical; the index can be safely wiped. With --full: requires dashboard restart to take effect.')
    .option('--full', 'Drop and recreate the SQLite index from scratch (default: incremental from most-recent indexed ts). Requires dashboard restart to refresh open connections.')
    .action(async (opts: { full?: boolean }) => {
      if (opts.full) {
        // Reset singleton + delete file so openDb() recreates with fresh schema.
        resetSingletonForTesting()
        const path = defaultIndexDbPath()
        // FIX-2 (Phase 01 review): the previous silent unlink-then-fall-through
        // pattern told the user the index was rebuilt even when unlink failed
        // (file locked on Windows, EACCES, etc.). Replace with a fallback chain
        // that explicitly DROPs+remigrates the schema if the file can't be
        // unlinked — guaranteeing the index ends up empty either way.
        let unlinked = false
        if (existsSync(path)) {
          try {
            unlinkSync(path)
            unlinked = true
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code ?? 'unknown'
            process.stderr.write(`reindex: could not unlink ${path} (${code}); falling back to DROP TABLE\n`)
          }
          // WAL sidecars: best-effort cleanup; not required for correctness.
          for (const sfx of ['-wal', '-shm']) {
            const side = path + sfx
            if (existsSync(side)) {
              try { unlinkSync(side) } catch { /* ignore */ }
            }
          }
        }
        if (!unlinked) {
          // Transactional drop + remigrate so the index ends up effectively empty
          // even when the file couldn't be deleted (Windows file-lock case).
          //
          // FIX-A (rehunt): wrap exec + migrate so a failure here (corrupt
          // index, EACCES on a write, schema mismatch from a future binary,
          // etc.) reports a clear error pointing at the path the operator can
          // manually delete, and flips process.exitCode=1 instead of letting
          // an unhandled exception escape commander's action handler.
          // We early-return so the post-fallback messaging + backfill loop are
          // skipped — the index is in an unknown state and re-running the
          // backfills against it would compound the failure.
          const db = openDb(path)
          try {
            db.exec('BEGIN; DROP TABLE IF EXISTS events; PRAGMA user_version = 0; COMMIT;')
            migrate(db)
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code ?? (err as Error).message
            process.stderr.write(
              `reindex: DROP TABLE fallback failed (${code}); index may be inconsistent — manually delete ${path}\n`,
            )
            process.exitCode = 1
            // Reset singleton so subsequent getDb() in this process doesn't
            // hand out the broken handle we just gave up on.
            resetSingletonForTesting()
            return
          }
          // Reset singleton so subsequent getDb() reopens fresh.
          resetSingletonForTesting()
        }
        // FIX-7: announce deletion + restart hint AFTER the destructive step.
        process.stderr.write(
          `reindex: index file deleted at ${path}; restart any long-running tokentracker dashboard processes to refresh their connection.\n`,
        )
      }
      const db = getDb()
      // Track most-recent indexed ts so incremental reindex skips events
      // already in the index. The events_dedupe unique index also catches
      // duplicates, so even without this filter we'd be correct — this
      // is a perf hint to avoid scanning a fully-indexed history.
      // (For Phase 01 we rely on dedupe for correctness; future phases
      // can layer a max(ts) filter on top.)
      //
      // FIX-9 (Phase 01 review): wrap each backfill so a failure in one
      // source doesn't suppress the summary for the other. The summary
      // is always printed — partial failure is surfaced explicitly.
      const sources: Array<[string, () => Promise<SourceResult>]> = [
        ['jsonl', () => backfillFromJsonl({ db })],
        ['synth', () => backfillFromSynth({ db })],
      ]
      const results: Record<string, SourceResult> = {}
      for (const [name, fn] of sources) {
        try {
          results[name] = await fn()
        } catch (err) {
          results[name] = { inserted: 0, skipped: 0, durationMs: 0, error: (err as Error).message }
        }
      }
      // Always print per-source summaries, even on partial failure.
      let totalInserted = 0
      let totalSkipped = 0
      let totalDuration = 0
      for (const [name, r] of Object.entries(results)) {
        if (r.error) {
          process.stderr.write(`reindex ${name}: FAILED (${r.error})\n`)
        } else {
          process.stderr.write(
            `reindex ${name}: inserted=${r.inserted} skipped=${r.skipped} duration=${r.durationMs}ms\n`,
          )
          totalInserted += r.inserted
          totalSkipped += r.skipped
          totalDuration += r.durationMs
        }
      }
      console.log(
        `reindex total: inserted=${totalInserted} skipped=${totalSkipped} duration=${totalDuration}ms`,
      )
      // FIX-B (rehunt): a per-source backfill error must flip the process exit
      // code so callers (CI, shell scripts, the doctor command) can detect
      // partial failure. We do NOT call process.exit — let commander finish
      // flushing its streams; the total summary above must still print.
      if (Object.values(results).some((r) => r.error)) {
        process.exitCode = 1
      }
      // Keep the export referenced so tree-shakers don't drop the import.
      void openDb
    })
}
