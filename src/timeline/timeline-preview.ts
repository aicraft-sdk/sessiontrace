// `/api/timeline.json?outputs=preview`: the Context Timeline's first load. Tool outputs are most of a session's events
// by size (each up to MAX_FIELD_BYTES) and the diagram only needs their start; the page fetches the full events when a
// node's details are opened. Other callers keep getting full events.
import type { TimelineEvent } from './types.js'

export const OUTPUT_PREVIEW_CHARS = 300

export type PreviewEvent = TimelineEvent & { toolOutputTrimmed?: true }

// The diagram also reads an error flag out of the output text when isError is not set; past the cut it could not.
const IS_ERROR_TEXT = /"?is_error"?\s*:\s*true/i

/**
 * Copies of `events` whose tool outputs longer than OUTPUT_PREVIEW_CHARS are cut to it and marked `toolOutputTrimmed`.
 * An output that says is_error: true anywhere gets isError set, so the cut does not turn a failed call green.
 */
export function withOutputPreviews(events: TimelineEvent[], chars: number = OUTPUT_PREVIEW_CHARS): PreviewEvent[] {
  return events.map((e) => {
    if (typeof e.toolOutput !== 'string' || e.toolOutput.length <= chars) return e
    const cut: PreviewEvent = { ...e, toolOutput: e.toolOutput.slice(0, chars), toolOutputTrimmed: true }
    if (!e.isError && IS_ERROR_TEXT.test(e.toolOutput)) cut.isError = true
    return cut
  })
}
