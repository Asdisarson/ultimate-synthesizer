import { type EngineId, getEngine } from './catalog.js'
import { type InsertOwner, type InsertType, insertParamSpecs, isPick } from './mix/inserts.js'
import {
  DEFAULT_MIDI_LEARN,
  isLearnable,
  type LearnTarget,
  learnTargetKey,
  learnTargetSchema,
  MIDI_CC_MAX,
  type MidiLearnState,
  type MidiMapping,
  mappingFor,
  mappingKey,
  mappingOf,
  midiMappingSchema,
  PICKUP_START,
  type Pickup,
  pickup,
} from './mix/midi-learn.js'
import { STRIP_MOD_RANGES } from './mix/modulation.js'
import { fromNorm, type ParamRange } from './param-math.js'

export interface MidiLearnOptions {
  /** The knob's current value, or null while the knob isn't there (an insert slot without that param). */
  readonly valueOf: (target: LearnTarget) => number | null
  /** Move the knob; returns the value it holds now (clamped, rounded). */
  readonly apply: (target: LearnTarget, value: number) => number
  /** The type in `engine`'s insert `slot`, null for an empty one. */
  readonly insertType: (engine: InsertOwner, slot: number) => InsertType | null
}

/** What a control change did. */
export type ControlChangeOutcome =
  | { readonly kind: 'bound'; readonly mapping: MidiMapping }
  | { readonly kind: 'moved'; readonly target: LearnTarget; readonly value: number }
  | { readonly kind: 'none' }

/**
 * MIDI learn (#93), the rack's side: the mappings, the knob waiting to learn,
 * and each mapping's pickup. A control change either binds the waiting knob
 * (a learnable controller; the wheel, the pedal and channel-mode messages
 * are let through to what they already do) or moves the knob its mapping
 * names, through the rack's own setters — so a modulated param moves its
 * assignment's base, like any knob (#92). A mapping to an insert param
 * outlives the insert: it sits dormant while the slot has no such param.
 */
export class MidiLearn {
  #state: MidiLearnState = DEFAULT_MIDI_LEARN
  /** Each mapping's pickup, by `mappingKey`. */
  readonly #pickups = new Map<string, Pickup>()
  readonly #opts: MidiLearnOptions

  constructor(opts: MidiLearnOptions) {
    this.#opts = opts
  }

  state(): MidiLearnState {
    return this.#state
  }

  /** Stop waiting if the armed knob is a param of an engine other than `engine` (its panel is gone). */
  disarmUnless(engine: EngineId): void {
    const { learning } = this.#state
    if (learning?.kind === 'param' && learning.engine !== engine) {
      this.#state = { ...this.#state, learning: null }
    }
  }

  /**
   * Replace every mapping (a load): pickups start over. A bad mapping (a
   * param that isn't a knob) throws, changing nothing; a mapping to an insert
   * param is kept whatever the slot holds now — it sits dormant until the
   * insert is back, as a learned one does (and for good if the param is a pick).
   */
  load(mappings: readonly unknown[]): void {
    const parsed = mappings.map((m) => midiMappingSchema.parse(m))
    for (const mapping of parsed) {
      if (mapping.target.kind !== 'insert') this.#rangeOf(mapping.target)
    }
    const byKey = new Map<string, MidiMapping>()
    const byTarget = new Map<string, MidiMapping>()
    for (const mapping of parsed) {
      byKey.set(mappingKey(mapping.channel, mapping.controller), mapping)
      byTarget.set(learnTargetKey(mapping.target), mapping)
    }
    // The last mapping on a controller or a knob wins, as a learn would.
    const kept = [...byKey.values()].filter((m) => byTarget.get(learnTargetKey(m.target)) === m)
    this.#pickups.clear()
    this.#state = { ...this.#state, mappings: kept }
  }

  /**
   * Arm `target`: the next learnable control change binds it. Null disarms.
   * A target that isn't a knob (an unknown param, a toggle, an empty insert
   * slot) throws, changing nothing.
   */
  learn(target: LearnTarget | null): void {
    if (target === null) {
      this.#state = { ...this.#state, learning: null }
      return
    }
    const parsed = learnTargetSchema.parse(target)
    this.#rangeOf(parsed)
    if (this.#opts.valueOf(parsed) === null) {
      throw new Error(`${learnTargetKey(parsed)} has no knob to learn right now`)
    }
    this.#state = { ...this.#state, learning: parsed }
  }

  /** Free `target`: drop the mapping that moves it, and stop waiting if it was armed. */
  unlearn(target: LearnTarget): void {
    const parsed = learnTargetSchema.parse(target)
    const key = learnTargetKey(parsed)
    const { learning } = this.#state
    if (learning !== null && learnTargetKey(learning) === key) {
      this.#state = { ...this.#state, learning: null }
    }
    const mapping = mappingOf(this.#state, parsed)
    if (!mapping) return
    this.#pickups.delete(mappingKey(mapping.channel, mapping.controller))
    this.#state = {
      ...this.#state,
      mappings: this.#state.mappings.filter((m) => m !== mapping),
    }
  }

  /**
   * A control change on `channel` (1–16), `controller` (0–127) at `value`
   * (0–127): binds the armed knob, or moves the knob mapped to it (pickup
   * permitting). Anything else is nothing.
   */
  controlChange(channel: number, controller: number, value: number): ControlChangeOutcome {
    const { learning } = this.#state
    if (learning !== null && isLearnable(controller)) {
      const mapping = midiMappingSchema.parse({ channel, controller, target: learning })
      this.#bind(mapping)
      // The binding position is the controller's first: pickup starts from it.
      this.#move(mapping, value)
      return { kind: 'bound', mapping }
    }
    const mapping = mappingFor(this.#state, channel, controller)
    if (!mapping) return { kind: 'none' }
    const moved = this.#move(mapping, value)
    return moved === null
      ? { kind: 'none' }
      : { kind: 'moved', target: mapping.target, value: moved }
  }

  /** `mapping` replaces the one on its controller and the one on its knob. */
  #bind(mapping: MidiMapping): void {
    const key = mappingKey(mapping.channel, mapping.controller)
    const target = learnTargetKey(mapping.target)
    const kept = this.#state.mappings.filter((m) => {
      const same =
        mappingKey(m.channel, m.controller) === key || learnTargetKey(m.target) === target
      if (same) this.#pickups.delete(mappingKey(m.channel, m.controller))
      return !same
    })
    this.#pickups.delete(key)
    this.#state = { mappings: [...kept, mapping], learning: null }
  }

  /** The controller at `value` (0–127) against its knob: the value written, or null. */
  #move(mapping: MidiMapping, value: number): number | null {
    const current = this.#opts.valueOf(mapping.target)
    if (current === null) return null // dormant: the knob isn't there right now
    // A loaded mapping onto a pick (load keeps insert targets unchecked) stays dormant too: no throw on a controller's path.
    if (this.#onPick(mapping.target)) return null
    const range = this.#rangeOf(mapping.target)
    const key = mappingKey(mapping.channel, mapping.controller)
    const incoming = fromNorm(range, Math.min(MIDI_CC_MAX, Math.max(0, value)) / MIDI_CC_MAX)
    const next = pickup(this.#pickups.get(key) ?? PICKUP_START, incoming, current)
    if (next.value === null) {
      this.#pickups.set(key, next.state)
      return null
    }
    const wrote = this.#opts.apply(mapping.target, next.value)
    this.#pickups.set(key, { ...next.state, wrote })
    return wrote
  }

  /** Whether the target is an insert's pick in the slot as it is now. */
  #onPick(target: LearnTarget): boolean {
    if (target.kind !== 'insert') return false
    const type = this.#opts.insertType(target.engine, target.slot)
    const spec = type && insertParamSpecs(type).find((p) => p.id === target.param)
    return !!spec && isPick(spec)
  }

  /** The knob's range (a controller travels it along the param's curve); throws for what isn't a knob. */
  #rangeOf(target: LearnTarget): ParamRange {
    switch (target.kind) {
      case 'param': {
        const spec = getEngine(target.engine).params.find((p) => p.id === target.param)
        if (!spec) throw new Error(`engine '${target.engine}' has no param '${target.param}'`)
        if (spec.kind !== 'continuous' && spec.kind !== 'int') {
          throw new Error(`${target.engine}.${target.param} is not a knob`)
        }
        return spec
      }
      case 'insert': {
        const type = this.#opts.insertType(target.engine, target.slot)
        const spec = type && insertParamSpecs(type).find((p) => p.id === target.param)
        if (!spec) {
          throw new Error(
            `${target.engine}'s insert ${target.slot} has no param '${target.param}' right now`,
          )
        }
        if (isPick(spec)) {
          throw new Error(
            `${target.engine}'s insert ${target.slot} param '${target.param}' is a pick, not a knob`,
          )
        }
        return linear(spec.min, spec.max, spec.default)
      }
      case 'strip': {
        const [min, max] = STRIP_MOD_RANGES[target.control]
        return linear(min, max, 0)
      }
      case 'macro':
        return linear(0, 1, 0)
    }
  }
}

function linear(min: number, max: number, def: number): ParamRange {
  return { kind: 'continuous', curve: 'lin', min, max, default: def, step: 0 }
}
