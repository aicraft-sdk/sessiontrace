import { describe, it, expect } from 'vitest'
import { cleanText } from './scrub.js'

// A secret must not survive just because something that is NOT a secret sits in front of it: a setting
// (`max_tokens=5`, `token_expiry=3600`), a prose word (`SSH key:`) or a rejected name earlier in the same span.
const SECRET_NAMES = [
  'DB_PASSWORD', 'DB_PASS', 'PGPASSWORD', 'dbpassword', 'password', 'pwd', 'pass', 'passphrase', 'secret', 'token', 'credentials',
  'api_key', 'apiKey', 'x-api-key', 'access_token', 'refresh_token', 'client_secret', 'private_key', 'access_key', 'AWS_SECRET_ACCESS_KEY',
  'secret_key_base', 'password_hash', 'GITHUB_TOKEN', 'JWT_SECRET', 'STRIPE_SECRET_KEY',
  'DB_PASSWORD2', 'password1', 'TOKEN2', 'SECRET1', 'oauthtoken2', 'SECRETKEY', 'secretkey', 'PASSWORDHASH', 'tokenid', 'secretsauce',
  'mysecrets', 'INPUT_TOKEN', 'INPUT_GITHUB_TOKEN', 'INPUT_API_TOKEN', 'INPUT_NPM_TOKEN', 'CACHE_TOKEN', 'CONTEXT7_API_TOKEN', 'CI_JOB_TOKEN',
  'prompt_token', 'DB_PASSWORD_ROOT', 'API_KEY_PRODUCTION', 'SECRET_JWT', 'PASSWORD_PEPPER', 'GITHUB_TOKEN_PERSONAL', 'apitokenv2', 'secretjwt', 'tokenstr',
  'API_KEY_NAME', 'SECRET_KEY_NAME', 'pass_through', 'API_KEYS', 'API_TOKENS', 'apitokens', 'tokens', 'x_secret_ttl', 'password_timeout', 'token_lifetime_secret',
]
// A bare "name: value" may be prose, so a word other than key/base/hash/env-style tails after the secret word keeps it unredacted there (documented).
const BARE_COLON_SKIPS = new Set(['x_secret_ttl', 'password_timeout', 'token_lifetime_secret', 'API_KEY_NAME', 'SECRET_KEY_NAME', 'pass_through'])
const VALUE = 'Zq7hunter2xyz'

type Context = { label: string; build: (name: string, value: string) => string; bareColon: boolean }
const CONTEXTS: Context[] = [
  { label: 'bare', build: (n, v) => `${n}=${v}`, bareColon: false },
  { label: 'compact JSON after max_tokens', build: (n, v) => `{"model":"gpt-4","max_tokens":5,"${n}":"${v}"}`, bareColon: false },
  { label: 'compact JSON after a bare number', build: (n, v) => `{"key":1,"${n}":${v}}`, bareColon: false },
  { label: 'query after sort_key', build: (n, v) => `https://h/x?sort_key=a&${n}=${v}`, bareColon: false },
  { label: 'query after tokenizer', build: (n, v) => `https://h/x?tokenizer=x&${n}=${v}`, bareColon: false },
  { label: 'after "SSH key:"', build: (n, v) => `SSH key: ${n}=${v}`, bareColon: false },
  { label: 'after token_expiry', build: (n, v) => `token_expiry=3600&${n}=${v}`, bareColon: false },
  { label: 'env block', build: (n, v) => `LOG_LEVEL=debug MAX_TOKENS=5 ${n}=${v}`, bareColon: false },
  { label: 'yaml', build: (n, v) => `max_tokens: 5, ${n}: ${v}`, bareColon: true },
  { label: 'curl -d', build: (n, v) => `curl -d "max_tokens=10&${n}=${v}" https://h`, bareColon: false },
  { label: 'ini', build: (n, v) => `[a]\nmax_tokens = 5\n${n} = '${v}'`, bareColon: false },
]

describe('a secret survives no context', () => {
  for (const { label, build, bareColon } of CONTEXTS) {
    it.each(SECRET_NAMES.filter((n) => !(bareColon && BARE_COLON_SKIPS.has(n))))(`${label}: %s`, (name) => {
      const out = cleanText(build(name, VALUE))
      expect(out).not.toContain(VALUE)
      expect(out).toContain('[redacted]')
    })
  }

  it('keeps the setting that precedes a secret', () => {
    expect(cleanText('{"model":"gpt-4","max_tokens":5,"api_key":"abc123def456"}')).toBe('{"model":"gpt-4","max_tokens":5,[redacted]}')
  })
})
