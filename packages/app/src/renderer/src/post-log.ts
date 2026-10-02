/**
 * Post-window helpers, pure so they test without a DOM. (The lines themselves
 * come from the log store: main's snapshot, then each newer post event by seq —
 * see state/sync.ts — so nothing is lost or doubled at the seam.)
 */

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
