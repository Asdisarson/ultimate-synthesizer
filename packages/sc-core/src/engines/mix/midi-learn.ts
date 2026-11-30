import { z } from 'zod'
import { MACRO_COUNT, type ModTarget, modTargetSchema, targetKey } from './modulation.js'

/**
 * MIDI learn (#93), the browser-safe part: a **MIDI learn mapping** links one
 * controller on one MIDI channel to one knob — an engine param, an insert
 * param, a strip control or a macro knob. Mappings are the hardware setup's,
 * never a preset's: a preset load changes nothing here. One mapping per
 * (channel, controller) and one per knob; a new one replaces either.
 *
 * Pickup (`pickup`): a learned controller never jumps the knob. Its position
 * is taken up only once it reaches or crosses the knob's value; after the
 * knob moves by any other hand (the mouse, a preset, the MCP) the controller
 * must cross it again.
 */

export const MIDI_CHANNEL_MIN = 1
export const MIDI_CHANNEL_MAX = 16
export const MIDI_CC_MAX = 127

/** The mod wheel and the three pedals are the instrument's own, never learned. */
export const CC_MOD_WHEEL = 1
export const CC_SUSTAIN = 64
/** Sostenuto and soft (#169): pedals since, so a mapping a file still holds on either is dropped. */
export const CC_SOSTENUTO = 66
export const CC_SOFT = 67
/** CC120 and up are channel-mode messages (all notes off, reset…): not knobs. */
export const CC_CHANNEL_MODE_FIRST = 120

export type LearnTarget = ModTarget | { readonly kind: 'macro'; readonly index: number }

export const learnTargetSchema = z.union([
  modTargetSchema,
  z.strictObject({
    kind: z.literal('macro'),
    index: z
      .number()
      .int()
      .min(0)
      .max(MACRO_COUNT - 1),
  }),
])

export interface MidiMapping {
  /** 1–16, as a controller labels it. */
  readonly channel: number
  /** 0–127. */
  readonly controller: number
  readonly target: LearnTarget
}

export const midiMappingSchema = z.strictObject({
  channel: z.number().int().min(MIDI_CHANNEL_MIN).max(MIDI_CHANNEL_MAX),
  controller: z.number().int().min(0).max(MIDI_CC_MAX).refine(isLearnable, {
    message:
      'the mod wheel, the sustain, sostenuto and soft pedals and channel-mode controllers can’t be learned',
  }),
  target: learnTargetSchema,
})

export interface MidiLearnState {
  readonly mappings: readonly MidiMapping[]
  /** The knob waiting for its controller (Learn was picked), or null. */
  readonly learning: LearnTarget | null
}

export const DEFAULT_MIDI_LEARN: MidiLearnState = { mappings: [], learning: null }

/** A controller a knob may learn: not the mod wheel, a pedal, or a channel-mode message. */
export function isLearnable(controller: number): boolean {
  return (
    Number.isInteger(controller) &&
    controller >= 0 &&
    controller < CC_CHANNEL_MODE_FIRST &&
    controller !== CC_MOD_WHEEL &&
    controller !== CC_SUSTAIN &&
    controller !== CC_SOSTENUTO &&
    controller !== CC_SOFT
  )
}

/** One key per knob (`targetKey` for the modulation's kinds; `macro:<n>` for a macro knob). */
export function learnTargetKey(target: LearnTarget): string {
  return target.kind === 'macro' ? `macro:${target.index}` : targetKey(target)
}

/** One key per (channel, controller). */
export function mappingKey(channel: number, controller: number): string {
  return `${channel}:${controller}`
}

/** The mapping on `channel`/`controller`, if any. */
export function mappingFor(
  state: MidiLearnState,
  channel: number,
  controller: number,
): MidiMapping | undefined {
  return state.mappings.find((m) => m.channel === channel && m.controller === controller)
}

/** The mapping that moves `target`, if any. */
export function mappingOf(state: MidiLearnState, target: LearnTarget): MidiMapping | undefined {
  const key = learnTargetKey(target)
  return state.mappings.find((m) => learnTargetKey(m.target) === key)
}

/** Where a learned controller stands against its knob. */
export interface Pickup {
  /** The controller has reached the knob and moves it. */
  readonly caught: boolean
  /** The knob value the controller's last position meant (null: none seen yet). */
  readonly last: number | null
  /** The value this mapping wrote last (null: nothing yet, or lost the knob). */
  readonly wrote: number | null
}

export const PICKUP_START: Pickup = { caught: false, last: null, wrote: null }

/**
 * A controller at `incoming` (its position as a knob value) against the knob
 * at `current`: the value to write, or null to wait. Caught, it writes as
 * long as the knob still holds what it wrote last; otherwise it must reach
 * `current`, or cross it between its last position and this one.
 */
export function pickup(
  state: Pickup,
  incoming: number,
  current: number,
): { readonly state: Pickup; readonly value: number | null } {
  const holds = state.caught && state.wrote === current
  const reached =
    incoming === current ||
    (state.last !== null && (state.last - current) * (incoming - current) <= 0)
  if (holds || reached) {
    return { state: { caught: true, last: incoming, wrote: incoming }, value: incoming }
  }
  return { state: { caught: false, last: incoming, wrote: null }, value: null }
}
