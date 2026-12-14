/**
 * A short, path-free label for whatever a cache write threw: the errno code when there is one (EACCES, ENOTDIR, ...),
 * else the error name (TypeError, ...). Used in the one warning line printed when a cache cannot be saved.
 */
export function describeWriteError(err: unknown): string {
  const code = (err as { code?: unknown } | null | undefined)?.code
  if (typeof code === 'string' && code !== '') return code
  if (err instanceof Error && err.name !== '') return err.name
  return 'unknown error'
}
