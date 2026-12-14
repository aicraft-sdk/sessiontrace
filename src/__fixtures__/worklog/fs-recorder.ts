import { resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

// Test seam for path-level fs access. Wrap a real fs module so every call whose
// first argument (and, for rename/copyFile/link/symlink/cp-style calls, second
// argument) is a path records that path, then assert the recorded paths stay
// inside an allowlist. Use it from a vi.mock factory. It only sees modules the
// test runner transforms: symlink targets, native addons (sqlite) and child
// processes are out of scope, so this detects path-level access, not all I/O.

/** fs functions whose second argument is also a filesystem path. */
const TWO_PATH_FNS = /^(rename|copyFile|link|symlink|cp)(Sync)?$/

type AnyFn = (...args: unknown[]) => unknown

function pathOf(arg: unknown): string | null {
  if (typeof arg === 'string') return resolve(arg)
  if (arg instanceof URL) return arg.protocol === 'file:' ? resolve(fileURLToPath(arg)) : null
  if (Buffer.isBuffer(arg)) return resolve(arg.toString('utf8'))
  return null
}

function wrapObject<T extends object>(actual: T, sink: string[]): T {
  const out: Record<string, unknown> = {}
  for (const key of Reflect.ownKeys(actual)) {
    if (typeof key !== 'string') continue
    const value = (actual as Record<string, unknown>)[key]
    if (key === 'promises' && value && typeof value === 'object') {
      out[key] = wrapObject(value, sink)
    } else if (typeof value === 'function' && /^[a-z]/.test(key) && !key.startsWith('mkdtemp')) {
      const fn = value as AnyFn
      const wrapped: AnyFn = (...args) => {
        const p = pathOf(args[0])
        if (p) sink.push(p)
        if (TWO_PATH_FNS.test(key)) {
          const p2 = pathOf(args[1])
          if (p2) sink.push(p2)
        }
        return fn(...args)
      }
      out[key] = Object.assign(wrapped, fn)
    } else {
      out[key] = value
    }
  }
  return out as T
}

/** Wrap an fs or fs/promises module namespace; `default` is wrapped too. */
export function recordFs<T extends object>(actual: T, sink: string[]): T {
  const wrapped = wrapObject(actual, sink) as Record<string, unknown>
  const dflt = (actual as Record<string, unknown>)['default']
  if (dflt && typeof dflt === 'object') wrapped['default'] = wrapObject(dflt, sink)
  return wrapped as T
}

export function isInside(path: string, root: string): boolean {
  const r = resolve(root)
  return path === r || path.startsWith(r.endsWith(sep) ? r : r + sep)
}

/** Recorded paths that are not inside any allowed root. */
export function outsideRoots(paths: readonly string[], roots: readonly string[]): string[] {
  return [...new Set(paths.filter((p) => !roots.some((r) => isInside(p, r))))]
}
