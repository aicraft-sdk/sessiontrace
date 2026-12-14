import { closeSync, ftruncateSync, openSync, rmSync, statSync } from 'node:fs'

const PROBE_BYTES = 64 * 1024 * 1024

/** True when `st` is a file of `bytes` that really occupies under half of that on disk. */
function isSparse(file: string, bytes: number): boolean {
  const st = statSync(file)
  return st.size === bytes && st.blocks * 512 < bytes / 2
}

/** Creates `file` as a sparse file of `bytes` bytes (no data written) and reports whether it stayed sparse. */
function truncateTo(file: string, bytes: number): boolean {
  const fd = openSync(file, 'w')
  try {
    ftruncateSync(fd, bytes)
  } finally {
    closeSync(fd)
  }
  return isSparse(file, bytes)
}

/**
 * Creates `file` as a sparse file of `bytes` bytes (no data written). Sparse support is verified BEFORE the real file
 * is allocated, with a 64 MiB probe next to it (same filesystem): when the probe is not sparse nothing big is ever
 * created and it returns false, so callers skip with SPARSE_SKIP_MESSAGE. The probe is always removed.
 */
export function makeSparseFile(file: string, bytes: number): boolean {
  const probe = `${file}.probe`
  try {
    if (!truncateTo(probe, PROBE_BYTES)) return false
  } finally {
    rmSync(probe, { force: true })
  }
  return truncateTo(file, bytes)
}

export const SPARSE_SKIP_MESSAGE = 'skipped: this filesystem does not support sparse files (a 513 MiB file would be really allocated)'
