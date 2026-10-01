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
