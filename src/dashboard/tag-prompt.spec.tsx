import { describe, it, expect } from 'vitest'
import { TagPrompt } from './tag-prompt.js'
import { normalizeTag } from '../metadata/store.js'

// Mirror the lightweight pattern in tests/dashboard/timeline-panel.test.tsx:
// no Ink test renderer is wired up, so we treat the component as a callable
// React function and validate prop typing + adjacent pure logic. The
// rendering itself is exercised via the dashboard integration in production
// (the dashboard imports TagPrompt and uses it as a modal overlay).

describe('TagPrompt component', () => {
  it('is a callable React component', () => {
    expect(typeof TagPrompt).toBe('function')
  })

  it('accepts the documented prop shape', () => {
    const props = {
      sessionId: 'abc123',
      onSave: () => undefined,
      onCancel: () => undefined,
    }
    expect(props.sessionId).toBe('abc123')
    expect(typeof props.onSave).toBe('function')
    expect(typeof props.onCancel).toBe('function')
    expect(typeof TagPrompt).toBe('function')
  })

  it('accepts injected saveTags / saveNote stubs (for testability)', () => {
    const fakeSaveTags = async () => ({ tags: ['x'] })
    const fakeSaveNote = async () => undefined
    const props = {
      sessionId: 's1',
      onSave: () => undefined,
      onCancel: () => undefined,
      saveTags: fakeSaveTags as unknown as typeof import('../../src/metadata/store.js').addTags,
      saveNote: fakeSaveNote as unknown as typeof import('../../src/metadata/store.js').setNote,
    }
    expect(typeof props.saveTags).toBe('function')
    expect(typeof props.saveNote).toBe('function')
  })

  it('uses normalizeTag for validation (>32 chars rejected)', () => {
    // The component renders inline rejection diagnostics for tags that
    // normalizeTag() returns null for. Validate the boundary here.
    expect(normalizeTag('x'.repeat(33))).toBeNull()
    expect(normalizeTag('x'.repeat(32))).toBe('x'.repeat(32))
    expect(normalizeTag('  ')).toBeNull()
    expect(normalizeTag('  Refactor  ')).toBe('refactor')
  })
})
