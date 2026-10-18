/**
 * Post-window helpers, pure so they test without a DOM. (The lines themselves
 * come from the log store: main's snapshot, then each newer post event by seq —
 * see state/sync.ts — so nothing is lost or doubled at the seam.)
 */

/**
 * sclang's error lines (`ERROR: …`, `*** ERROR: …`, `FAILURE IN SERVER …`)
 * and the app's own reports of a failure (`[usyn] boot failed: …`).
 */
const ERROR_LINE =
  /^(?:(?:\*\*\* )?ERROR:|FAILURE IN SERVER\b|\[usyn\] (?:(?:auto-)?boot failed:|SynthDef \S+ failed\b|scsynth died\b|OSC error:|could not\b|cannot\b))/

/**
 * Whether a post line reports an error — for the Code button's unread-error
 * badge only. Display, never correctness: the post stream is a display-only
 * stream (CLAUDE.md), and every protocol reply travels over OSC.
 */
export function isErrorLine(line: string): boolean {
  return ERROR_LINE.test(line)
}

export function countErrorLines(lines: readonly string[]): number {
  return lines.reduce((count, line) => count + (isErrorLine(line) ? 1 : 0), 0)
}

/** Slack for fractional scroll offsets and sub-line rounding. */
const PIN_SLACK_PX = 24

/** True when the log is scrolled to (or near) its end — new lines should keep it there. */
export function isPinnedToBottom(el: {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= PIN_SLACK_PX
}
