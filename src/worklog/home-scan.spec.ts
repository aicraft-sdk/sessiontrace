import { describe, it, expect } from 'vitest'
import { scanHome, stripComments, type HomeScan } from '../__fixtures__/home-scan.js'

// The guard in env-isolation.spec.ts is only as good as its scan: these are the ways around a literal
// `homedir()` / `process.env.HOME` check, each of which must be flagged.
describe('home scan flags every way to the home directory', () => {
  const flagged: Array<[string, string, keyof HomeScan]> = [
    ['aliased import', "import { homedir as h } from 'node:os'\nconst x = h()", 'homedir'],
    ['bracket access', "import os from 'os'\nconst x = os['homedir']()", 'homedir'],
    ['.call', "import { homedir } from 'os'\nconst x = homedir.call(null)", 'homedir'],
    ['namespace call', "import * as os from 'os'\nconst x = os.homedir()", 'homedir'],
    ['userInfo', "import { userInfo } from 'os'\nconst x = userInfo().homedir", 'userInfo'],
    ['destructured HOME', 'const { HOME } = process.env', 'envHome'],
    ['template-literal key', 'const h = process.env[`HOME`]', 'envHome'],
    ['alias of process.env', 'const e = process.env\nconst h = e.HOME', 'envHome'],
    ['alias with bracket key', "const e = process.env\nconst h = e['USERPROFILE']", 'envHome'],
    ['an env object that is not process.env', 'const h = deps.env.USERPROFILE', 'envHome'],
    ['XDG variable', "const d = process.env['XDG_DATA_HOME']", 'envHome'],
    ['path pieces split across join arguments', "const p = join(h, '.cache', " + "'tokentracker')", 'pathPieces'],
    ['path pieces with the app name in a constant', "const APP = 'tokentracker'\nconst p = join(h, '.config', APP)", 'pathPieces'],
    ['a glob string before a call on one line', "const g = '**/*.ts'; const d = homedir() /* later */", 'homedir'],
    ['a block-comment opener inside a string before a call', "const g = 'src/**/*'; const d = os.homedir() /* later */", 'homedir'],
    ['a block-comment opener inside a regex before a call', "const r = /\\/\\*x/; const d = os.homedir() /* later */", 'homedir'],
  ]

  it.each(flagged)('%s', (_name, source, key) => {
    const found = scanHome(source)[key]
    expect(typeof found === 'number' ? found > 0 : found).toBe(true)
  })

  it('ignores mentions in comments', () => {
    const quiet = ['// homedir() would be read here', '/* process.env.HOME, os.userInfo() and join(h, ".cache", ' + '"tokentracker") */', 'const a = 1 // process.env.HOME'].join('\n')
    expect(scanHome(quiet)).toEqual({ homedir: 0, userInfo: 0, envHome: false, pathPieces: false })
  })

  it('keeps URLs and string contents when stripping comments', () => {
    expect(stripComments("const u = 'https://example.com/a'\nconst a = 1 // note\n/* x */const b = 2")).toBe("const u = 'https://example.com/a'\nconst a = 1 \n const b = 2")
  })
})
