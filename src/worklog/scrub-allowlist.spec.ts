import { describe, it, expect } from 'vitest'
import { cleanText } from './scrub.js'
import { SETTING_NAMES } from './scrub-names.js'
import { ALLOWED_SETTINGS } from '../__fixtures__/worklog/redaction-corpus.js'

// The kept settings are an EXACT whole-name allowlist. (1) a kept setting never hides a secret that follows it;
// (2) adding one unrelated word before or after a kept setting makes it a secret name again.
const VALUE = 'Zq7hunter2xyz'
const SECRETS = ['api_key', 'password', 'INPUT_TOKEN', 'DB_PASS']
const AFTER: Array<[string, (setting: string, name: string) => string]> = [
  ['query', (s, n) => `${s}=5&${n}=${VALUE}`],
  ['compact JSON', (s, n) => `{"${s}":5,"${n}":"${VALUE}"}`],
  ['comma list', (s, n) => `${s}=5,${n}=${VALUE}`],
  ['env block', (s, n) => `A=1 ${s}=5 ${n}=${VALUE} cmd`],
  ['yaml flow', (s, n) => `{${s}: 5, ${n}: ${VALUE}}`],
]

describe('a kept setting never hides the secret after it', () => {
  for (const [label, build] of AFTER) {
    it.each(ALLOWED_SETTINGS)(`${label}: %s`, (setting) => {
      for (const name of SECRETS) {
        const out = cleanText(build(setting, name))
        expect(out, name).not.toContain(VALUE)
        expect(out, name).toContain('[redacted]')
        expect(out, name).toContain(`${setting}`)
      }
    })
  }
})

// `tokenizer*` and `tokenenabled` hold no secret word of their own (the stem is glued to a non-tail word), so adding a word is no secret name.
const HAS_SECRET_WORD = ALLOWED_SETTINGS.filter((n) => !n.startsWith('tokenizer') && n !== 'tokenenabled')

// SPEC guard: SETTING_NAMES may only hold names that read as a count, limit, lifetime, type, size, policy, on/off switch, provider
// or rate. A name that could be a real secret (`session_token`, `token_id`, `api_token`) cannot be added without failing here.
const SETTING_SHAPE = new RegExp(
  '(?:^|_)(?:count|limit|ttl|expiry|expires_in|type|size|policy|provider|rate|length|budget|used|per_minute|per_min|per_request)(?:_|$)|enabled$' +
    '|^(?:max_(?:completion_|output_|input_)?|input_|output_|prompt_|completion_|total_|cache_creation_input_|cache_read_input_)tokens',
)
const SHAPE_EXCEPTIONS = new Set(['tokenizer', 'tokenizer_name', 'tokenizers', 'secret_scanning', 'credentials_provider', 'password_policy', 'pass_rate'])
const settingShapeOk = (name: string): boolean => SHAPE_EXCEPTIONS.has(name) || SETTING_SHAPE.test(name)

describe('SETTING_NAMES holds only settings', () => {
  it.each([...SETTING_NAMES])('%s reads as a setting', (name) => {
    expect(settingShapeOk(name)).toBe(true)
  })

  it.each(['token_id', 'session_token', 'access_token', 'refresh_token', 'id_token', 'csrf_token', 'auth_token', 'bearer_token', 'api_token',
    'password', 'secret', 'token', 'tokens', 'secret_key', 'password_hash'])('the guard rejects the secret name %s', (name) => {
    expect(settingShapeOk(name)).toBe(false)
  })

  it('every secret name above is redacted as a value', () => {
    for (const name of ['token_id', 'session_token', 'access_token', 'refresh_token', 'id_token', 'csrf_token', 'auth_token', 'bearer_token']) {
      expect(cleanText(`${name}=${VALUE}`), name).not.toContain(VALUE)
    }
  })
})

describe('a kept setting with one more word is a secret name again', () => {
  const allowed = new Set<string>(ALLOWED_SETTINGS)
  const wrap = (e: string): string[] => [`INPUT_${e}`, `${e}_PROD`, `CACHE_${e}`, `MY_${e}`, `${e}_secret`]
  it.each(HAS_SECRET_WORD)('%s', (entry) => {
    for (const name of wrap(entry.toUpperCase())) {
      if (allowed.has(name.toLowerCase())) continue
      const out = cleanText(`${name}=${VALUE}`)
      expect(out, name).not.toContain(VALUE)
    }
  })
})
