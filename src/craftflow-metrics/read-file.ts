// Reading one workflow file safely. The directory listing says "regular file", but the file can be swapped for a
// FIFO or a link between that listing and the open, and opening a FIFO for reading blocks forever. So the file is
// opened with O_NONBLOCK (a FIFO opens at once) and O_NOFOLLOW (a link fails with ELOOP), then fstat'ed on the
// SAME handle: only a regular file within the size cap is read, and exactly as many bytes as fstat reported.
import { constants } from 'node:fs'
import { open as fsOpen } from 'node:fs/promises'

export interface FileHandleLike {
  stat(): Promise<{ isFile(): boolean; size: number }>
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
  close(): Promise<void>
}

export interface ReadFs {
  open(path: string, flags: number): Promise<FileHandleLike>
}

export type ReadResult =
  | { kind: 'ok'; text: string; bytes: number }
  | { kind: 'too-large' }
  | { kind: 'over-budget' }
  | { kind: 'not-regular' }
  | { kind: 'unreadable' }

/** O_NOFOLLOW is undefined on Windows; there the open simply has no such flag. */
export const READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)

const defaultFs: ReadFs = { open: (path, flags) => fsOpen(path, flags) }

const errorCode = (err: unknown): string | undefined => {
  const c = (err as NodeJS.ErrnoException | undefined)?.code
  return typeof c === 'string' ? c : undefined
}

/**
 * @param cap       largest file read at all (bigger = 'too-large')
 * @param remaining bytes still allowed by the collection's total budget (bigger = 'over-budget')
 */
export async function readRegularFile(path: string, cap: number, remaining: number, fs: ReadFs = defaultFs): Promise<ReadResult> {
  let fh: FileHandleLike
  try {
    fh = await fs.open(path, READ_FLAGS)
  } catch (err) {
    const code = errorCode(err)
    if (code === 'ELOOP') return { kind: 'not-regular' }
    // Gone, no permission, ... is an answer; an error without a system code is a bug and must not be swallowed.
    if (code !== undefined) return { kind: 'unreadable' }
    throw err
  }
  try {
    const st = await fh.stat()
    if (!st.isFile()) return { kind: 'not-regular' }
    if (st.size > cap) return { kind: 'too-large' }
    if (st.size > remaining) return { kind: 'over-budget' }
    const buf = new Uint8Array(st.size)
    const { bytesRead } = await fh.read(buf, 0, st.size, 0)
    return { kind: 'ok', text: Buffer.from(buf.buffer, buf.byteOffset, bytesRead).toString('utf8'), bytes: bytesRead }
  } catch (err) {
    if (errorCode(err) !== undefined) return { kind: 'unreadable' }
    throw err
  } finally {
    // A close failure after the bytes were read (or after the file was refused) must never fail the collection: it is
    // only counted (no path is logged).
    try {
      await fh.close()
    } catch {
      closeFailureCount += 1
    }
  }
}

let closeFailureCount = 0

/** How many times closing a workflow file failed in this process (such failures are swallowed, never fatal). */
export const closeFailures = (): number => closeFailureCount
