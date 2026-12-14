// Is a NAME (of an assignment or flag) the name of a secret? Split out of scrub-secrets.ts. Pure functions over strings.
// Policy: when in doubt REDACT (a leak is worse than over-redaction). The ONLY unredacted names are the exact settings
// in SETTING_NAMES: the whole normalized name must match, there is no stem, prefix, suffix or neighbour-word rule.

/** Stems that make a word a secret's name; `pass` and `key` are handled separately (too common as substrings). */
const STEMS = [
  'password', 'passwd', 'passphrase', 'pwd', 'secret', 'token', 'credential', 'apikey', 'apitoken', 'privatekey', 'secretkey',
  'accesskey', 'masterkey', 'signingkey', 'encryptionkey',
]
/** What may follow a stem inside one word (`secretkey`, `passwordhash`, `tokenid`, `apitokens`, `apitokenv2`, `secretjwt`, `PASSWORD_PROD`). */
const STEM_TAIL = new RegExp(
  '^(?:s|keys?|ids?|base|value|hash|digest|string|str|stringified|data|text|sauce|v|jwt|prod|production|dev|staging|test|local|root|primary|secondary|backup|user|personal|project|salt|pepper|admin|master|main|live)*$',
)
/** `key` is a secret when one of these comes right before it (`access_key`, `privateKey`, `signing-key`, `API_KEYS`). */
const KEY_PREFIXES = new Set([
  'access', 'private', 'secret', 'api', 'encryption', 'signing', 'master', 'app', 'license', 'storage', 'account', 'admin', 'anon', 'role', 'service', 'auth',
])
/**
 * The names kept unredacted, matched as a WHOLE normalized name (lowercase, camelCase and - . split to _, `__` folded,
 * leading `--` dropped, ONE trailing digit run dropped when the rest is listed). Each is a count, limit, lifetime or
 * on/off setting that merely mentions a secret word. Documented in SPEC-0028 FR-005 and `tokentracker log --help`;
 * every entry needs a MUST_KEEP corpus entry (__fixtures__/worklog/redaction-corpus.ts ALLOWED_SETTINGS) and a reason.
 */
export const SETTING_NAMES: ReadonlySet<string> = new Set([
  // model token counts and limits
  'max_tokens', 'max_tokens_to_sample', 'max_completion_tokens', 'max_output_tokens', 'max_input_tokens', 'input_tokens', 'output_tokens',
  'prompt_tokens', 'completion_tokens', 'total_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'tokens_used',
  'tokens_per_minute', 'tokens_per_request', 'token_count', 'token_limit', 'token_limit_per_min', 'token_limit_per_minute', 'token_budget',
  // token lifetime and type
  'token_expiry', 'token_expires_in', 'token_ttl', 'token_type', 'token_refresh_enabled', 'token_enabled', 'tokenenabled',
  'access_token_ttl', 'refresh_token_ttl',
  // tokenizers, scanning, password policy, providers
  'tokenizer', 'tokenizer_name', 'tokenizers', 'secret_scanning', 'secret_count', 'password_min_length', 'password_max_length',
  'password_policy', 'password_length', 'credentials_provider',
  // a pass/fail rate (`pass_rate=98%`)
  'pass_rate',
])
/** Words that may trail the secret word in a bare "name: value" (secret_key_base, password_hash, DB_PASSWORD_PROD), unlike "TokenTracker: ...". */
const TRAILING_OK = new Set(['key', 'keys', 'base', 'value', 'hash', 'digest', 'string', 'data', 'text', 'id', 'prod', 'production', 'dev', 'staging', 'test',
  'local', 'v', 'encrypted', 'encoded', 'plain', 'plaintext', 'raw', 'old', 'new', 'root', 'primary', 'secondary', 'backup', 'user', 'personal', 'project',
  'jwt', 'salt', 'pepper', 'admin', 'master', 'main', 'live'])

/** `strong` redacts; `weak` (exactly `pwd` or `pass`) is skipped when the value is plainly not a secret (a path, a boolean, a percentage). */
export type NameKind = 'strong' | 'weak' | null

/** lowercase, camelCase split, `-` `.` `__` to `_`, leading dashes (`--flag`) dropped. */
function normalize(name: string): string {
  return name.replace(/^-+/, '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[-._]+/g, '_')
}

/** True when the WHOLE name is one of SETTING_NAMES (a trailing digit run is dropped only when what remains is listed). */
export function isSettingName(name: string): boolean {
  const n = normalize(name)
  return SETTING_NAMES.has(n) || SETTING_NAMES.has(n.replace(/\d+$/, ''))
}

function stemsIn(word: string): string[] {
  const found: string[] = word === 'pass' ? ['pass'] : []
  for (const stem of STEMS) {
    for (let at = word.indexOf(stem); at !== -1; at = word.indexOf(stem, at + 1)) {
      if (STEM_TAIL.test(word.slice(at + stem.length))) found.push(stem)
    }
  }
  return found
}

/**
 * An exact SETTING_NAMES hit is not a secret. Otherwise the name is split into words (trailing digits dropped:
 * `password2`); a word is a secret word when it is `pass` or contains a stem followed only by tail words (`dbpassword`,
 * `secretkey`, `API_TOKENS`, `oauthtoken2`), or it is `key(s)` after access/private/secret/api/encryption/signing/master.
 * There are no setting-word exceptions: `password_timeout`, `INPUT_TOKEN` and `CI_JOB_TOKEN` are secrets. A name that is
 * exactly `pwd` or `pass` is `weak`; `DB_PASS` and `MYSQL_PWD` are not.
 * `atEnd`: only TRAILING_OK words may follow the secret word (an unquoted "name: value" may be prose: "TokenTracker: Version2").
 */
export function secretNameKind(name: string, atEnd = false): NameKind {
  if (isSettingName(name)) return null
  const words = normalize(name).split('_').map((w) => w.replace(/\d+$/, '')).filter(Boolean)
  let strong = false
  let weak = false
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!
    if (atEnd && !words.slice(i + 1).every((x) => TRAILING_OK.has(x))) continue
    const stems = stemsIn(w)
    if ((w === 'key' || w === 'keys') && i > 0 && KEY_PREFIXES.has(words[i - 1]!)) stems.push('key')
    for (const stem of stems) {
      if ((stem === 'pass' || stem === 'pwd') && words.length === 1) weak = true
      else strong = true
    }
  }
  return strong ? 'strong' : weak ? 'weak' : null
}
