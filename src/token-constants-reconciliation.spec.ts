import { describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { TOKEN_CONSTANTS } from './token-constants.js'
import { TOKEN_CONSTANTS as fromContextUsage } from './context-usage.js'
import { TOKEN_CONSTANTS as fromContextBudget } from './context-budget.js'

const here = path.dirname(fileURLToPath(import.meta.url))

describe('token-constants reconciliation', () => {
  it('context-usage.ts re-exports the identical TOKEN_CONSTANTS object (not a local copy)', () => {
    expect(fromContextUsage).toBe(TOKEN_CONSTANTS)
  })

  it('context-budget.ts re-exports the identical TOKEN_CONSTANTS object (not a local copy)', () => {
    expect(fromContextBudget).toBe(TOKEN_CONSTANTS)
  })

  it('both estimators resolve to the exact same object instance as each other', () => {
    expect(fromContextUsage).toBe(fromContextBudget)
  })

  it('context-usage.ts source no longer declares its own local sizing constants', () => {
    const src = fs.readFileSync(path.join(here, 'context-usage.ts'), 'utf-8')
    expect(src).toMatch(/from ['"]\.\/token-constants\.js['"]/)
    expect(src).not.toMatch(/const CHARS_PER_TOKEN\s*=/)
    expect(src).not.toMatch(/const SYSTEM_BASE_TOKENS\s*=/)
    expect(src).not.toMatch(/const TOOL_TOKENS_OVERHEAD\s*=/)
  })

  it('context-budget.ts source no longer declares its own local sizing constants', () => {
    const src = fs.readFileSync(path.join(here, 'context-budget.ts'), 'utf-8')
    expect(src).toMatch(/from ['"]\.\/token-constants\.js['"]/)
    expect(src).not.toMatch(/const CHARS_PER_TOKEN\s*=/)
    expect(src).not.toMatch(/const SYSTEM_BASE_TOKENS\s*=/)
    expect(src).not.toMatch(/const TOOL_TOKENS_OVERHEAD\s*=/)
    expect(src).not.toMatch(/const SKILL_FRONTMATTER_TOKENS\s*=/)
  })
})
