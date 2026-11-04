/**
 * MIDI learn as a knob shows it (#93): whether it waits for a controller,
 * which controller moves it, and how that reads (`CC 74 · ch 1`).
 */
import {
  type EngineId,
  type LearnTarget,
  learnTargetKey,
  type MidiLearnState,
  type MidiMapping,
  mappingOf,
} from '@usyn/sc-core/engines'

export interface KnobLearn {
  /** The controller that moves this knob, or null. */
  readonly mapped: MidiMapping | null
  /** Learn was picked: the next controller binds this knob. */
  readonly learning: boolean
}

export const UNLEARNED: KnobLearn = { mapped: null, learning: false }

/** An engine param as a learn target. */
export function paramTarget(engine: EngineId, param: string): LearnTarget {
  return { kind: 'param', engine, param }
}

/** How `target` stands in `state` (nothing before the snapshot). */
export function knobLearn(
  state: MidiLearnState | null | undefined,
  target: LearnTarget,
): KnobLearn {
  if (!state) return UNLEARNED
  const mapped = mappingOf(state, target) ?? null
  const learning =
    state.learning !== null && learnTargetKey(state.learning) === learnTargetKey(target)
  if (!mapped && !learning) return UNLEARNED
  return { mapped, learning }
}

/** `CC 74 · ch 1`. */
export function ccLabel(mapping: Pick<MidiMapping, 'channel' | 'controller'>): string {
  return `CC ${mapping.controller} · ch ${mapping.channel}`
}
