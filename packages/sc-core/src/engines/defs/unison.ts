/**
 * Unison (#140): a voice of the subtractive or wavetable engine is a stack of
 * one to seven copies of its oscillator, spread evenly over ±detune/2 cents
 * and, by `spread`, across the stereo field. The count is fixed per SynthDef
 * — the catalog's `unison` param picks the def per note — so a voice only
 * ever runs the copies it sounds.
 */

export const MAX_UNISON = 7
/** Two copies: what both engines were before the count had a knob. */
export const DEFAULT_UNISON = 2

/** Each copy's place in the stack, −1..1; a single copy sits in the middle. */
export function unisonPositions(voices: number): number[] {
  if (!Number.isInteger(voices) || voices < 1 || voices > MAX_UNISON) {
    throw new RangeError(`unison must be 1..${MAX_UNISON}, got ${voices}`)
  }
  if (voices === 1) return [0]
  return Array.from({ length: voices }, (_, k) => (2 * k) / (voices - 1) - 1)
}

/**
 * The stack as an sclang expression, a stereo pair. `copy` is the oscillator
 * at `ratio` times the pitch. A copy at place t is detuned t × detune/2 cents
 * and panned to t × spread, equal power, scaled so the centre is 1 on both
 * sides: at `spread` 0 the pair is the mono sum twice. The gain 1/√(2n) is
 * 0.5 for two copies, as it always was, and keeps the power level for any
 * other count (detuned copies add in power).
 */
export function unisonStack(voices: number, copy: string): string {
  const places = unisonPositions(voices).join(', ')
  const gain = 1 / Math.sqrt(2 * voices)
  return `([${places}].collect { |place|
  var ratio = (place * detune / 200).midiratio;
  var angle = ((place * spread) + 1) * 0.25pi;
  ${copy} * [angle.cos, angle.sin] * 2.sqrt
}.sum * ${gain})`
}
