/**
 * Post-window helpers, pure so they test without a DOM.
 *
 * The renderer subscribes to live posts first, then asks main for the history
 * (subscribe-then-seed), so no line can fall between the two. Lines that
 * arrived before the history reply are usually already its tail — merge on
 * the longest seed-suffix / live-prefix overlap so nothing is lost or doubled.
 * (Ambiguous only when identical lines repeat exactly at the seam; at worst one
 * repeat is folded.)
 */
export function mergeSeed(seed: readonly string[], live: readonly string[]): string[] {
  for (let overlap = Math.min(seed.length, live.length); overlap > 0; overlap--) {
    if (sameLines(seed.slice(seed.length - overlap), live.slice(0, overlap))) {
      return [...seed, ...live.slice(overlap)]
    }
  }
  return [...seed, ...live]
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
  return a.every((line, i) => line === b[i])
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
