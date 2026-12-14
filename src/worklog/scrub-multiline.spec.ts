import { describe, it, expect } from 'vitest'
import { cleanText, scrubText } from './scrub.js'

// A secret-named key with NO value (`credentials:`, `PRIVATE_KEY=`) is followed by a line break, which cleanText turns into a
// space; the next line's key must not be read as that parent's value, or parent and child become one placeholder and the
// child's real value is never examined.
const VALUE = 'Zq7hunter2xyz'
const STRONG = [
  'credentials', 'secrets', 'api_key', 'signing_key', 'access_key', 'PRIVATE_KEY', 'SECRET_KEY', 'DB_PASS', 'DB_PASSWORD', 'GITHUB_TOKEN',
  'client_secret', 'passphrase', 'token', 'password',
]
const CONNECTORS = ['\n', '\n  ', '\r\n', '\n\t', '\r\n    ']
const SEPARATORS = [':', '=']

describe('a value-less parent key never hides the secret key after it', () => {
  for (const connector of CONNECTORS) {
    for (const sep of SEPARATORS) {
      const label = `${JSON.stringify(connector)} with ${sep}`
      it(`${label}: every parent/child pair`, () => {
        const survivors: string[] = []
        for (const parent of STRONG) {
          for (const child of STRONG) {
            const out = cleanText(`${parent}${sep}${connector}${child}${sep} ${VALUE}`)
            if (out.includes(VALUE)) survivors.push(`${parent}>${child}`)
          }
        }
        expect(survivors).toEqual([])
      })
    }
  }

  it('keeps the parent key and the placeholder count equal to the placeholders', () => {
    const r = scrubText('deploy config:\ncredentials:\n  password: Tr0ub4dorX93q\n  username: admin')
    expect(r.text).toBe('deploy config: credentials: [redacted] username: admin')
    expect(r.redacted).toBe(1)
  })

  it('keeps a non-secret key that follows a value-less parent', () => {
    expect(cleanText('credentials:\n  username: admin')).toBe('credentials: username: admin')
  })

  it('still redacts a real value that is not a key', () => {
    expect(cleanText('credentials: hunter2xyz99')).toBe('[redacted]')
  })

  it('quoted values are consumed whole, even when they look like a head', () => {
    expect(cleanText('{"password":"password: x"}')).toBe('{[redacted]}')
  })
})
