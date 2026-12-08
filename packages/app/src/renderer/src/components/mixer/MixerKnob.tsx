/**
 * One mixer control as the panel's knob (#96): a ParamControl over a mix or
 * mod value. The value shown is the window's own while a drag holds it (the
 * mix editor's override), else main's; the edit goes out through the editor.
 * With a learn target it has the knob's MIDI learn menu, badge and pulse
 * (#93); with an assignment on it, the modulation ring.
 */
import { type Assignment, type LearnTarget, learnTargetKey } from '@usyn/sc-core/engines'
import { useMemo } from 'react'
import { knobLearn } from '../../lib/midi-learn-view.js'
import type { MixerParam } from '../../lib/mixer-params.js'
import { modRing } from '../../lib/mixer-view.js'
import { mixActions, mixEditor, useInstrument, useMixOverride } from '../../state/app-stores.js'
import { selectMidiLearn, selectModulation } from '../../state/instrument.js'
import { editKey, type MixEdit } from '../../state/mix-editor.js'
import type { KnobMenuActions } from '../KnobMenu.js'
import { ParamControl } from '../ParamControl.js'

export interface MixerKnobProps {
  readonly param: MixerParam
  /** Main's value, raw (the knob shows it over `param.scale`). */
  readonly value: number
  readonly edit: MixEdit
  readonly learnTarget?: LearnTarget
  readonly assignment?: Assignment
}

/** The menu's actions for a learn target: one object per target, kept while the key stays. */
export function useLearnActions(target: LearnTarget | undefined): KnobMenuActions | undefined {
  const key = target ? learnTargetKey(target) : null
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key names the target; a new object for the same target is the same actions
  return useMemo(() => {
    if (!target) return undefined
    return {
      learn: () => mixActions.learn({ op: 'learn', target }),
      unlearn: () => mixActions.learn({ op: 'unlearn', target }),
      cancel: () => mixActions.learn({ op: 'learn', target: null }),
    }
  }, [key])
}

export function MixerKnob({ param, value, edit, learnTarget, assignment }: MixerKnobProps) {
  const override = useMixOverride(editKey(edit))
  const midiLearn = useInstrument(selectMidiLearn)
  const mod = useInstrument(selectModulation)
  const learnActions = useLearnActions(learnTarget)
  const shown = (override ?? value) / param.scale
  return (
    <ParamControl
      param={param.def}
      value={shown}
      onChange={(next, held) => {
        const rawNext = next * param.scale
        if (held) mixEditor.drag(edit, rawNext)
        else mixEditor.set(edit, rawNext)
      }}
      onRelease={() => mixEditor.release(edit)}
      mod={assignment ? modRing(param.def, shown, assignment, mod) : undefined}
      learn={learnTarget ? knobLearn(midiLearn, learnTarget) : undefined}
      learnActions={learnActions}
      k2Key={editKey(edit)}
    />
  )
}
