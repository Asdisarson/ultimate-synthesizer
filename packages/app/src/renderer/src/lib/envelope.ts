/**
 * ADSR geometry for the envelope view. Stage widths follow log(1 + t / 20 ms)
 * so a 2 ms attack and a 4 s release both stay readable in one small drawing;
 * the sustain plateau gets a fixed share of the width (it has no duration).
 */

export interface Adsr {
  readonly attack: number
  readonly decay: number
  readonly sustain: number
  readonly release: number
}

export interface EnvelopeBox {
  readonly width: number
  readonly height: number
  /** Padding inside the box, so the stroke and its nodes aren't clipped. */
  readonly inset: number
}

export interface Point {
  readonly x: number
  readonly y: number
}

const TIME_KNEE_S = 0.02
const SUSTAIN_SHARE = 0.22
/** Keeps an all-zero envelope finite (equal tiny stages instead of 0 / 0). */
const EPSILON = 1e-6

/** A non-finite time reads as zero: NaN or ∞ in one stage would otherwise blank every point. */
function stageWeight(seconds: number): number {
  const time = Number.isFinite(seconds) ? Math.max(0, seconds) : 0
  return Math.log1p(time / TIME_KNEE_S) + EPSILON
}

/** Start, peak, decay end, sustain end, release end — x monotonic, all inside the inset box. */
export function adsrPoints(env: Adsr, box: EnvelopeBox): Point[] {
  const left = box.inset
  const top = box.inset
  const innerWidth = box.width - 2 * box.inset
  const innerHeight = box.height - 2 * box.inset
  const bottom = top + innerHeight
  const sustain = Math.min(1, Math.max(0, Number.isFinite(env.sustain) ? env.sustain : 0))
  const sustainY = bottom - sustain * innerHeight

  const weights = [env.attack, env.decay, env.release].map(stageWeight)
  const total = weights.reduce((sum, w) => sum + w, 0)
  const timed = innerWidth * (1 - SUSTAIN_SHARE)
  // The release width is what's left, so the stages always span the box exactly.
  const [a = 0, d = 0] = weights.map((w) => (w / total) * timed)

  const xA = left + a
  const xD = xA + d
  const xS = xD + innerWidth * SUSTAIN_SHARE
  const xR = left + innerWidth
  return [
    { x: left, y: bottom },
    { x: xA, y: top },
    { x: xD, y: sustainY },
    { x: xS, y: sustainY },
    { x: xR, y: bottom },
  ]
}

const round = (n: number) => Math.round(n * 100) / 100

export function adsrLinePath(points: readonly Point[]): string {
  return points.map((p, i) => `${i === 0 ? 'M' : 'L'}${round(p.x)} ${round(p.y)}`).join(' ')
}

/** The line, closed back along the baseline — the filled area under the envelope. */
export function adsrAreaPath(points: readonly Point[]): string {
  const first = points[0]
  const last = points.at(-1)
  if (!first || !last) return ''
  return `${adsrLinePath(points)} L${round(last.x)} ${round(first.y)} Z`
}
