import { describe, it, expect } from 'vitest'
import { actionLines } from './optimize-view.js'
import type { WasteAction } from '../optimize.js'

// HIGH #6: adding the 'settings-json' branch to FindingAction's line-split
// ternary must be purely additive — 'paste' must keep rendering as a single
// block (not split by embedded newlines), exactly as before the change.
describe('actionLines (FindingAction line-splitting logic)', () => {
  it('keeps a paste action as one line even when its text contains embedded newlines', () => {
    const action: WasteAction = { type: 'paste', label: 'x', text: 'line one\nline two' }
    expect(actionLines(action)).toEqual(['line one\nline two'])
  })

  it('splits a command action by newline', () => {
    const action: WasteAction = { type: 'command', label: 'x', text: 'line1\nline2' }
    expect(actionLines(action)).toEqual(['line1', 'line2'])
  })

  it('renders a settings-json action as a single JSON-stringified line', () => {
    const patch = { skillOverrides: { a: 'off' } }
    const action: WasteAction = { type: 'settings-json', label: 'x', patch, savingsTokens: 80 }
    expect(actionLines(action)).toEqual([JSON.stringify(patch)])
  })

  it('splits a file-content action by newline', () => {
    const action: WasteAction = { type: 'file-content', label: 'x', path: '/x', content: 'a\nb\nc' }
    expect(actionLines(action)).toEqual(['a', 'b', 'c'])
  })
})
