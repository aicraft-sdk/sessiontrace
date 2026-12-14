import { describe, it, expect } from 'vitest'
import { cleanText } from './scrub.js'

// A secret VALUE may itself start with a secret word and a colon (`DB_PASSWORD=Password:2024`). A bare `name:` only starts
// a new key when whitespace (or the end of the text) follows the colon, as YAML requires, so such a value stays one value.
const WORDS = [
  'monkey', 'Monkey1', 'keyboard', 'turkey', 'donkey', 'whiskey', 'hockey', 'Hockey', 'passport', 'compass', 'passion', 'bypass',
  'secretary', 'keystone', 'Passw0rd', 'password1', 'Password', 'P@ssword', 'MyPass', 'mypass', 'Secret', 'secret1', 'Token',
  'apikey', 'Pwd', 'Key', 'key', 'KEY2', 'Credential', 'tokens', 'passwd',
]
const PARENTS = ['DB_PASSWORD=', 'password: ', 'export API_TOKEN=', '"password": ', 'password=']
const TAILS = ['2024', 'summer', 'abc', 'x9', 'Summer2024!']

describe('a secret value that starts with a secret word and a colon is redacted whole', () => {
  for (const parent of PARENTS) {
    it(`under ${JSON.stringify(parent)}: every word x tail`, () => {
      const survivors: string[] = []
      for (const word of WORDS) {
        for (const tail of TAILS) {
          // a bare `password: value` needs a secret-shaped value (8+ characters), so shorter ones are kept by design there
          if (parent === 'password: ' && word.length + 1 + tail.length < 8) continue
          const out = cleanText(`${parent}${word}:${tail}`)
          if (out.includes(tail)) survivors.push(`${word}:${tail}`)
        }
      }
      expect(survivors).toEqual([])
    })
  }

  it('still treats `name: ` with whitespace after the colon as the next key', () => {
    expect(cleanText('credentials:\n  password: Tr0ub4dorX93q')).toBe('credentials: [redacted]')
    expect(cleanText('credentials:\n  username: admin')).toBe('credentials: username: admin')
  })
})

describe('a password word holding only digits is a secret, other names keep the number exemption', () => {
  it.each(['password', 'passwd', 'pwd', 'passphrase', 'pass', 'secret', 'token', 'PASSWORD', 'Secret'])('%s: 123456', (name) => {
    expect(cleanText(`${name}: 123456`)).toBe('[redacted]')
  })
  it.each(['Tokens: 12,345,678', 'token_count: 5', 'pass_rate: 98%', 'Tokens: 12345678', 'password: 12345'])('keeps %j', (raw) => {
    expect(cleanText(raw)).toBe(raw)
  })
})
