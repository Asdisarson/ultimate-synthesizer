/**
 * The scale-stepped wheel (#170, #146 point 10): with the Scale pill's switch
 * on and scale lock on, the wheel moves each sounding note by whole degrees of
 * its own scale, so a bent chord stays in the key. The rack turns the target
 * into that voice's own `bend` (the bodies read `bend × bendRange` semitones
 * and never clip it, so a value past ±1 reaches a wide step). Browser-safe.
 */
import { degreeNote, isChromatic, noteDegree, type Scale, scaleMask, snapDown } from './scale.js'

/** The scale the wheel steps in: the block's, with the switch on and scale lock on; else null (the smooth wheel). */
export function steppingScale(settings: {
  readonly scale: Scale
  readonly stepWheel: boolean
}): Scale | null {
  return settings.stepWheel && !isChromatic(scaleMask(settings.scale)) ? settings.scale : null
}

/** The wheel (−1..1) in scale degrees: 0 under a quarter either way, 1 to under three quarters, then 2. */
export function wheelSteps(bend: number): number {
  const size = Math.abs(bend)
  const steps = size < 0.25 ? 0 : size < 0.75 ? 1 : 2
  return steps === 0 ? 0 : Math.sign(bend) * steps
}

/**
 * The scale note `steps` degrees from `note`. A note outside the scale (a
 * phrase plays as written) lies between two degrees: up one is the next scale
 * note above it, down one the next below.
 */
export function steppedNote(note: number, steps: number, mask: number, root: number): number {
  if (steps === 0) return note
  const below = snapDown(note, mask, root)
  const degree = noteDegree(below, mask, root) as number
  const between = below !== note
  return degreeNote(degree + steps + (between && steps < 0 ? 1 : 0), mask, root)
}

/** The bend that sounds `note` at its stepped pitch, for an engine whose wheel spans `bendRange` semitones. */
export function steppedBend(note: number, bend: number, scale: Scale, bendRange: number): number {
  const target = steppedNote(note, wheelSteps(bend), scaleMask(scale), scale.root)
  return (target - note) / bendRange
}
