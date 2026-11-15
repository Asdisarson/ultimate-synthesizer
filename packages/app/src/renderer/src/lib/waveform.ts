/**
 * The sample overview: one mirrored, filled outline of the clip's peaks,
 * normalized to its loudest peak (a display-only gain), so a quiet file still
 * fills the box. Silence lies flat on the axis — there is no minimum height.
 */

export interface WaveformBox {
  readonly width: number
  readonly height: number
}

const round = (n: number) => Math.round(n * 100) / 100

/** A closed SVG path: the top edge left to right, then its mirror right to left. */
export function waveformPath(peaks: readonly number[], box: WaveformBox): string {
  const mid = box.height / 2
  const clean = peaks.map((peak) => (Number.isFinite(peak) && peak > 0 ? peak : 0))
  const loudest = Math.max(0, ...clean)
  const levels = clean.length > 0 ? clean : [0]
  const gain = loudest > 0 ? 1 / loudest : 0
  // One slice still spans the box: its level holds from edge to edge.
  const columns = levels.length === 1 ? [levels[0] ?? 0, levels[0] ?? 0] : levels
  const step = box.width / (columns.length - 1)

  const top = columns.map((level, i) => `${round(i * step)} ${round(mid - level * gain * mid)}`)
  const bottom = columns
    .map((level, i) => `${round(i * step)} ${round(mid + level * gain * mid)}`)
    .reverse()
  return `M${top.join(' L')} L${bottom.join(' L')} Z`
}

/**
 * How far across the overview a pointer is, 0 at its left edge to 1 at its
 * right, stopping at the ends: where a press or a drag puts the start /
 * position marker. `left` and `width` are the overview's own, on screen.
 */
export function waveFraction(clientX: number, left: number, width: number): number {
  if (!(width > 0) || !Number.isFinite(clientX)) return 0
  return Math.min(1, Math.max(0, (clientX - left) / width))
}

/**
 * The marker a press at `at` takes (both 0–1 across the overview): the nearest.
 * Of two equally near, the later one only when the press is right of both (two
 * markers on one spot split by side); otherwise the first.
 */
export function nearestMarker(positions: readonly number[], at: number): number {
  let best = 0
  for (let index = 1; index < positions.length; index++) {
    const far = Math.abs(at - (positions[index] ?? 0))
    const bestFar = Math.abs(at - (positions[best] ?? 0))
    const tiedRight = far === bestFar && at > (positions[index] ?? 0)
    if (far < bestFar || tiedRight) best = index
  }
  return best
}

/**
 * Where marker `index` may go when asked for `at`: the markers keep their
 * order, each at least `gap` from its neighbours (the start never reaches the
 * end). A lone marker goes anywhere.
 */
export function boundMarker(
  index: number,
  at: number,
  positions: readonly number[],
  gap: number,
): number {
  const before = positions[index - 1]
  const after = positions[index + 1]
  const low = before === undefined ? 0 : before + gap
  const high = after === undefined ? 1 : after - gap
  return Math.min(Math.max(at, low), Math.max(low, high))
}
