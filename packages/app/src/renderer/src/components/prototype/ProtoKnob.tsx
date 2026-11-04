// PROTOTYPE (#86) — throwaway; lives on branch proto/mixer only.
/**
 * A knob of the prototype: the real ParamControl (knob, label, value, the
 * right-click MIDI learn menu and its badge and pulse) over the demo mix's
 * learn table, with an assignment drawn as the knob's ring (depth from the
 * base, the source's position on it).
 */
import { type ParamDef, toNorm } from '@usyn/sc-core/engines'
import { ParamControl } from '../ParamControl.js'
import {
  assignmentOn,
  fromKnob,
  type KnobKey,
  knobLearnOf,
  learnActionsOf,
  toKnob,
} from './proto-data.js'
import { useProtoMixState } from './proto-mix-context.js'

export interface ProtoKnobProps {
  readonly param: ParamDef
  readonly value: number
  readonly onChange: (value: number) => void
  /** Its place in the learn table and the assignments; none: no menu. */
  readonly learnKey?: KnobKey
}

export function ProtoKnob({ param, value, onChange, learnKey }: ProtoKnobProps) {
  const { mix, actions } = useProtoMixState()
  const assignment = learnKey ? assignmentOn(mix.mod, learnKey) : undefined
  const knobValue = toKnob(param.id, value)
  let mod: { reach: readonly [number, number]; amount: number } | undefined
  if (assignment) {
    const base = toNorm(param, knobValue)
    const to = Math.min(1, Math.max(0, base + assignment.depth))
    const source = assignment.source
    const amount =
      source.kind === 'macro'
        ? (mix.mod.macros[source.index] ?? 0)
        : source.kind === 'lfo'
          ? 0.6
          : 0.4
    mod = { reach: [base, to], amount }
  }
  return (
    <ParamControl
      param={param}
      value={knobValue}
      onChange={(next) => onChange(fromKnob(param.id, next))}
      onRelease={() => {}}
      mod={mod}
      learn={learnKey ? knobLearnOf(mix.learn, learnKey) : undefined}
      learnActions={learnKey ? learnActionsOf(actions, learnKey) : undefined}
    />
  )
}
