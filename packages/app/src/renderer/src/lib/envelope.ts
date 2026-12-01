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

/** Past this weight a stage is hours long: far beyond any param, and `expm1` stays finite. */
const MAX_WEIGHT = 20

/** The stage time a weight stands for: `stageWeight` backwards. */
function stageSeconds(weight: number): number {
  return TIME_KNEE_S * Math.expm1(Math.min(MAX_WEIGHT, Math.max(0, weight - EPSILON)))
}

/** The box's inner frame and what the envelope's stages share of it. */
function frame(env: Adsr, box: EnvelopeBox) {
  const left = box.inset
  const top = box.inset
  const innerWidth = box.width - 2 * box.inset
  const innerHeight = box.height - 2 * box.inset
  const [attack = 0, decay = 0, release = 0] = [env.attack, env.decay, env.release].map(stageWeight)
  return {
    left,
    top,
    bottom: top + innerHeight,
    innerWidth,
    innerHeight,
    /** The width the three timed stages share; the sustain plateau has the rest. */
    timed: innerWidth * (1 - SUSTAIN_SHARE),
    plateau: innerWidth * SUSTAIN_SHARE,
    weights: { attack, decay, release },
  }
}

/** Start, peak, decay end, sustain end, release end — x monotonic, all inside the inset box. */
export function adsrPoints(env: Adsr, box: EnvelopeBox): Point[] {
  const { left, top, bottom, innerWidth, innerHeight, timed, plateau, weights } = frame(env, box)
  const sustain = Math.min(1, Math.max(0, Number.isFinite(env.sustain) ? env.sustain : 0))
  const sustainY = bottom - sustain * innerHeight

  const total = weights.attack + weights.decay + weights.release
  // The release width is what's left, so the stages always span the box exactly.
  const xA = left + (weights.attack / total) * timed
  const xD = xA + (weights.decay / total) * timed
  const xS = xD + plateau
  const xR = left + innerWidth
  return [
    { x: left, y: bottom },
    { x: xA, y: top },
    { x: xD, y: sustainY },
    { x: xS, y: sustainY },
    { x: xR, y: bottom },
  ]
}

/** How long the live dot takes to cross the sustain plateau before it waits at its end. */
export const PLATEAU_CROSS_MS = 1000

/**
 * Where a held note is on the drawing (#216): along the attack and the decay
 * by the time held, across the plateau, then waiting at its end; once let go,
 * down the release by the time since. Null when the release is over. The
 * release is drawn from the sustain level, as the drawing has it: a note let
 * go mid-attack is shown there too, not at the level it really fell from.
 */
export function adsrLivePoint(
  env: Adsr,
  box: EnvelopeBox,
  heldMs: number,
  releasedMs: number | null,
): Point | null {
  const [start, peak, decayEnd, sustainEnd, end] = adsrPoints(env, box) as [
    Point,
    Point,
    Point,
    Point,
    Point,
  ]
  const along = (from: Point, to: Point, share: number): Point => {
    const t = Math.min(1, Math.max(0, share))
    return { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t }
  }
  const ms = (seconds: number) => Math.max(1, (Number.isFinite(seconds) ? seconds : 0) * 1000)
  if (releasedMs !== null) {
    const release = ms(env.release)
    return releasedMs >= release ? null : along(sustainEnd, end, releasedMs / release)
  }
  const attack = ms(env.attack)
  const decay = ms(env.decay)
  if (heldMs < attack) return along(start, peak, heldMs / attack)
  if (heldMs < attack + decay) return along(peak, decayEnd, (heldMs - attack) / decay)
  return along(decayEnd, sustainEnd, (heldMs - attack - decay) / PLATEAU_CROSS_MS)
}

/** The three dots of the drawing, in the order `adsrPoints` returns them after the start. */
export const ADSR_NODES = ['peak', 'decayEnd', 'sustainEnd'] as const
export type AdsrNode = (typeof ADSR_NODES)[number]

/** Two dots this close (box units) count as one spot: the pointer's side picks between them. */
const SAME_SPOT = 1

/**
 * The dot a press at `pointer` takes: the nearest one, so a dot whose touch
 * area lies under a neighbour's can still be grabbed. Of two dots on one spot
 * (a full sustain with a short decay), a press left of them takes the earlier
 * and a press right of them the later.
 */
export function nearestNode(points: readonly Point[], pointer: Point): AdsrNode {
  const dots = ADSR_NODES.map((node, index) => {
    const at = points[index + 1] ?? { x: 0, y: 0 }
    return { node, at, far: Math.hypot(pointer.x - at.x, pointer.y - at.y) }
  }).sort((a, b) => a.far - b.far)
  const [first, second] = dots
  if (!first) return 'peak'
  if (!second || Math.hypot(first.at.x - second.at.x, first.at.y - second.at.y) > SAME_SPOT) {
    return first.node
  }
  const [earlier, later] =
    ADSR_NODES.indexOf(first.node) < ADSR_NODES.indexOf(second.node)
      ? [first, second]
      : [second, first]
  return pointer.x < (earlier.at.x + later.at.x) / 2 ? earlier.node : later.node
}

/**
 * A dragged stage never takes the whole timed width, nor none of it: at either
 * end its time would be infinite or the others' would have no share left.
 */
const MIN_SHARE = 0.002

const share = (fraction: number) => Math.min(1 - MIN_SHARE, Math.max(MIN_SHARE, fraction))

/**
 * The envelope values that put `node` under `target` (a point in the box's
 * units), `adsrPoints` backwards: the peak moves sideways for attack, the decay
 * end sideways for decay, the sustain end sideways for release, and the last two
 * up and down for sustain. Times are unclamped seconds, never negative; the
 * caller clamps them to the params' ranges, so a dot at a range's end stops
 * following the pointer. Only the dragged stage's values are returned: the
 * other stages keep their times and take what share of the width is left.
 */
export function dragAdsr(
  node: AdsrNode,
  env: Adsr,
  target: Point,
  box: EnvelopeBox,
): Partial<Adsr> {
  const { left, bottom, innerHeight, timed, plateau, weights } = frame(env, box)
  const { attack, decay, release } = weights
  if (node === 'peak') {
    // attack / (attack + decay + release) = at
    const at = share((target.x - left) / timed)
    return { attack: stageSeconds((at / (1 - at)) * (decay + release)) }
  }
  const sustain = Math.min(1, Math.max(0, (bottom - target.y) / innerHeight))
  if (node === 'decayEnd') {
    // (attack + decay) / (attack + decay + release) = at
    const at = share((target.x - left) / timed)
    return { decay: stageSeconds((at * (attack + release) - attack) / (1 - at)), sustain }
  }
  // The sustain end sits one plateau right of the decay end.
  const at = share((target.x - left - plateau) / timed)
  return { release: stageSeconds(((attack + decay) * (1 - at)) / at), sustain }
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
