import { createRequire } from 'node:module'

// Raw node:sqlite handle for specs that build a temp database (the package has no node:sqlite type
// declarations, so the module is loaded through createRequire with a minimal structural type).

export type RawDb = {
  exec(sql: string): void
  prepare(sql: string): {
    run(...params: unknown[]): unknown
    get(...params: unknown[]): Record<string, unknown> | undefined
    all(...params: unknown[]): Array<Record<string, unknown>>
  }
  close(): void
}

export function openRawDb(path: string): RawDb {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (p: string) => RawDb }
  return new DatabaseSync(path)
}
