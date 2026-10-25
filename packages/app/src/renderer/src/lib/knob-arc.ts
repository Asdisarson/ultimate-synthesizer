/**
 * Knob geometry: a 270° sweep from 7:30 through 12 o'clock to 4:30. Angles are
 * degrees clockwise from 12 o'clock, so 0 is straight up.
 */

export const KNOB_SWEEP_DEG = 270
const START_DEG = -KNOB_SWEEP_DEG / 2

export function angleFor(norm: number): number {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(norm) ? norm : 0))
  return START_DEG + KNOB_SWEEP_DEG * clamped
}

export function polar(cx: number, cy: number, r: number, deg: number): { x: number; y: number } {
  const rad = (deg * Math.PI) / 180
  return { x: cx + r * Math.sin(rad), y: cy - r * Math.cos(rad) }
}

const round = (n: number) => Math.round(n * 1000) / 1000

/** A clockwise SVG arc between two angles (in either order); '' when they meet. */
export function arcPath(cx: number, cy: number, r: number, fromDeg: number, toDeg: number): string {
  const from = Math.min(fromDeg, toDeg)
  const to = Math.max(fromDeg, toDeg)
  if (to - from < 0.01) return ''
  const start = polar(cx, cy, r, from)
  const end = polar(cx, cy, r, to)
  const largeArc = to - from > 180 ? 1 : 0
  return `M${round(start.x)} ${round(start.y)} A${r} ${r} 0 ${largeArc} 1 ${round(end.x)} ${round(end.y)}`
}
