import React, { useState } from 'react'
import { Box, Text, useInput } from 'ink'
import { addTags, setNote, normalizeTag } from '../metadata/store.js'
import { clearSessionCache } from '../parser/providers.js'

const ORANGE = '#FF8C42'
const RED = '#F55B5B'

// Modal overlay opened from the dashboard with hotkey `T` (uppercase) to
// disambiguate from `t` (timeline). Two text inputs:
//   1. tags (comma-separated)
//   2. note (free text, optional)
// Tab cycles between them. Enter saves. Esc cancels (no changes).
//
// Validation:
//   - Each comma-separated tag is normalized via normalizeTag(): trim +
//     lowercase, max 32 chars. Tags that fail validation render inline as
//     red diagnostics; the user can fix them or save with the surviving
//     subset (matching the CLI's "warn + continue" behavior).
//
// Dependencies: zero new runtime deps. We build a minimal useInput-based
// text input rather than pulling in ink-text-input.

type Field = 'tags' | 'note'

export type TagPromptProps = {
  sessionId: string
  onSave: () => void
  onCancel: () => void
  // For tests: inject the persistence functions to avoid touching disk.
  // Production callers omit these and the real store is used.
  saveTags?: typeof addTags
  saveNote?: typeof setNote
}

// HIGH-2: testable helper that encapsulates the "should we cancel instead of
// save?" decision. Returns true when the user pressed Enter with nothing
// typed (empty tags + empty note). A non-empty note OR non-empty tags string
// means the user has intent to write — do NOT cancel.
export function _shouldCancelOnEmptySubmit(rawTagsInput: string, noteInput: string): boolean {
  return rawTagsInput.trim().length === 0 && noteInput.trim().length === 0
}

export function TagPrompt({ sessionId, onSave, onCancel, saveTags, saveNote }: TagPromptProps) {
  const [field, setField] = useState<Field>('tags')
  const [tags, setTags] = useState('')
  const [note, setNoteVal] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const addTagsImpl = saveTags ?? addTags
  const setNoteImpl = saveNote ?? setNote

  // Compute live normalization status so the user can see rejections
  // before submitting.
  const rawTagList = tags.split(',').map((s) => s).filter((s) => s.length > 0)
  const tagOutcome = rawTagList.map((raw) => ({ raw, normalized: normalizeTag(raw) }))
  const rejected = tagOutcome.filter((t) => t.normalized === null)

  useInput((input, key) => {
    if (saving) return
    if (key.escape) { onCancel(); return }
    if (key.tab) {
      setField((f) => (f === 'tags' ? 'note' : 'tags'))
      return
    }
    if (key.return) {
      void handleSave()
      return
    }
    if (key.backspace || key.delete) {
      if (field === 'tags') setTags((t) => t.slice(0, -1))
      else setNoteVal((n) => n.slice(0, -1))
      return
    }
    // Filter to printable characters; ignore control keys we haven't
    // mapped (arrow keys, function keys, etc.).
    if (input && input.length > 0 && !key.ctrl && !key.meta) {
      if (field === 'tags') setTags((t) => t + input)
      else setNoteVal((n) => n + input)
    }
  })

  async function handleSave() {
    if (saving) return
    // HIGH-2: if the user pressed Enter with nothing typed (empty tags AND
    // empty note), treat as cancel — do not write an empty metadata entry.
    if (_shouldCancelOnEmptySubmit(tags, note)) {
      onCancel()
      return
    }
    const accepted = tagOutcome
      .filter((t) => t.normalized !== null)
      .map((t) => t.normalized as string)
    if (rawTagList.length > 0 && accepted.length === 0) {
      setError('All tags rejected (each must be 1-32 chars after trim+lowercase).')
      return
    }
    setSaving(true)
    try {
      if (accepted.length > 0) {
        await addTagsImpl(sessionId, accepted, note.trim() ? note.trim() : undefined)
      } else if (note.trim()) {
        await setNoteImpl(sessionId, note.trim())
      }
      clearSessionCache()
      onSave()
    } catch (err) {
      setError(`save failed: ${(err as Error).message}`)
      setSaving(false)
    }
  }

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={ORANGE}
      paddingX={1}
      width={60}
    >
      <Text bold color={ORANGE}>Tag session: {sessionId}</Text>
      <Text dimColor>Enter to save  ·  Tab to switch field  ·  Esc to cancel</Text>
      <Text> </Text>
      <Box>
        <Text color={field === 'tags' ? ORANGE : undefined}>{field === 'tags' ? '▸ ' : '  '}</Text>
        <Text>tags: </Text>
        <Text>{tags}</Text>
        {field === 'tags' ? <Text color={ORANGE}>_</Text> : null}
      </Box>
      <Text dimColor>(comma-separated; lowercased + trimmed; max 32 chars each)</Text>
      <Box>
        <Text color={field === 'note' ? ORANGE : undefined}>{field === 'note' ? '▸ ' : '  '}</Text>
        <Text>note: </Text>
        <Text>{note}</Text>
        {field === 'note' ? <Text color={ORANGE}>_</Text> : null}
      </Box>
      {rejected.length > 0 && (
        <>
          <Text> </Text>
          {rejected.map((r, i) => (
            <Text key={i} color={RED}>tag too long or empty: "{r.raw}"</Text>
          ))}
        </>
      )}
      {error && (
        <>
          <Text> </Text>
          <Text color={RED}>{error}</Text>
        </>
      )}
      {saving && <Text dimColor>saving…</Text>}
    </Box>
  )
}
