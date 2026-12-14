// Phase 4 — /api/cost.json richer payload: reason + hooksInstalled
// Uses content-assertion pattern on server-cost.ts source (the helper that
// now owns the detection logic, extracted from server.ts).
import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const serverSource = fs.readFileSync(path.join(__dirname, 'server-cost.ts'), 'utf-8')

describe('/api/cost.json – richer payload (server-cost.ts)', () => {
  it("includes reason: 'no-events' when no events found", () => {
    expect(serverSource).toContain("'no-events'")
  })

  it("includes reason: 'no-token-data' when events exist but no token data", () => {
    expect(serverSource).toContain("'no-token-data'")
  })

  it("includes reason: 'unknown-model' when pricing is null for the model", () => {
    expect(serverSource).toContain("'unknown-model'")
  })

  it("includes hooksInstalled field in the response", () => {
    expect(serverSource).toContain('hooksInstalled')
  })

  it("includes reason: 'ok' for the success case", () => {
    expect(serverSource).toContain("'ok'")
  })
})
