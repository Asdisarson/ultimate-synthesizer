/**
 * The clock's grid (#46, 46.5): 18 divisions — 1/1 to 1/32, each straight,
 * triplet (`t`) and dotted (`d`) — and swing, which delays every second step
 * of the chosen division. Tempo-relative only: a step is measured in beats (a
 * beat is a quarter note), never in Hz. Pure and browser-safe.
 */

const BASES = ['1/1', '1/2', '1/4', '1/8', '1/16', '1/32'] as const
type Base = (typeof BASES)[number]

/** A step length: a base note value, straight, triplet (`t`) or dotted (`d`). */
export type Division = Base | `${Base}t` | `${Base}d`

/** All 18 divisions, slowest first, each base straight, triplet, dotted. */
export const DIVISIONS: readonly Division[] = BASES.flatMap(
  (base) => [base, `${base}t`, `${base}d`] as const,
)

const BASE_BEATS: Readonly<Record<Base, number>> = {
  '1/1': 4,
  '1/2': 2,
  '1/4': 1,
  '1/8': 0.5,
  '1/16': 0.25,
  '1/32': 0.125,
}

const DIVISION_SET: ReadonlySet<string> = new Set(DIVISIONS)

export function isDivision(value: unknown): value is Division {
  return typeof value === 'string' && DIVISION_SET.has(value)
}

/** One step of `division`, in beats: a triplet is 2/3 of its base, a dotted 3/2. */
export function divisionBeats(division: Division): number {
  if (division.endsWith('t')) return (BASE_BEATS[division.slice(0, -1) as Base] * 2) / 3
  if (division.endsWith('d')) return BASE_BEATS[division.slice(0, -1) as Base] * 1.5
  return BASE_BEATS[division as Base]
}

/** Swing: where the second step of each pair falls, as a fraction of the pair (50 % = straight). */
export const SWING_MIN = 0.5
export const SWING_MAX = 0.75

/** Swing clamped into 50-75 %; anything not a number is straight. */
export function clampSwing(swing: number): number {
  if (!Number.isFinite(swing)) return SWING_MIN
  return Math.min(SWING_MAX, Math.max(SWING_MIN, swing))
}

/**
 * The beat step `index` falls on, counted from beat 0 of the clock. Steps pair
 * up from step 0: the first of a pair sits on the straight grid, the second at
 * `swing` of the pair's length (at 50 % that is the straight grid too).
 */
export function stepBeat(index: number, division: Division, swing: number): number {
  const step = divisionBeats(division)
  const pair = Math.floor(index / 2)
  const second = index - pair * 2
  return pair * 2 * step + second * 2 * clampSwing(swing) * step
}

/** How close (in beats) a step must be to count as on a beat, not after it: float slack. */
const ON_BEAT = 1e-9

/** The index of the first step strictly after `beat` (a step on the beat is not after it). */
export function stepIndexAfter(beat: number, division: Division, swing: number): number {
  const pair = Math.floor(beat / (2 * divisionBeats(division)))
  let index = pair * 2
  while (stepBeat(index, division, swing) <= beat + ON_BEAT) index += 1
  return index
}
