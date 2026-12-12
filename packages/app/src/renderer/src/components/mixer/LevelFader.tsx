/**
 * A level in dB as a horizontal fader (#96): the header's master fader's
 * look, with its readout. A drag holds the value over main's until it lets
 * go (the mix editor), the arrow keys move it in half-dB steps (a native
 * range input: the wheel does nothing), and a double-click brings it back to
 * 0 dB. With a learn target it has the knob's MIDI learn menu, badge and
 * pulse (#93). On the control
 * surface (#110) it is the finger's own fader (surface/TouchFader.tsx: a
 * relative drag, a double-tap to 0 dB) and has no learn: that is the Mac's.
 */
import type { LearnTarget } from '@usyn/sc-core/engines'
import { type MouseEvent, useCallback, useState } from 'react'
import { LEVEL_FADER } from '../../lib/fader-input.js'
import { faderFill, formatDb, MASTER_MAX_DB, MASTER_MIN_DB } from '../../lib/meter.js'
import { ccLabel, knobLearn, UNLEARNED } from '../../lib/midi-learn-view.js'
import { isSurface } from '../../lib/surface-mode.js'
import { mixEditor, useInstrument, useMixOverride } from '../../state/app-stores.js'
import { selectMidiLearn } from '../../state/instrument.js'
import { useK2Touch } from '../../state/k2-store.js'
import { editKey, type MixEdit } from '../../state/mix-editor.js'
import { TouchFader } from '../../surface/TouchFader.js'
import { KnobMenu } from '../KnobMenu.js'
import { useLearnActions } from './MixerKnob.js'
import { StripMeter } from './StripMeter.js'

export interface LevelFaderProps {
  readonly label: string
  /** Main's level, dB. */
  readonly value: number
  readonly edit: MixEdit
  readonly learnTarget?: LearnTarget
  /** The strip's meter id (#96): its stereo meter sits under the track. */
  readonly meter?: number
}

export function LevelFader({ label, value, edit, learnTarget, meter }: LevelFaderProps) {
  const key = editKey(edit)
  const override = useMixOverride(key)
  const k2Touch = useK2Touch(key)
  const midiLearn = useInstrument(selectMidiLearn)
  const surface = isSurface()
  // MIDI learn is the Mac's: the surface has no menu, badge or pulse.
  const learn = learnTarget && !surface ? knobLearn(midiLearn, learnTarget) : UNLEARNED
  const mapped = useLearnActions(learnTarget)
  const learnActions = surface ? undefined : mapped
  const [menu, setMenu] = useState(false)
  const closeMenu = useCallback(() => setMenu(false), [])
  const db = override ?? value
  const midi = learn.mapped ? ccLabel(learn.mapped) : null
  const onContextMenu = (event: MouseEvent) => {
    event.preventDefault()
    setMenu(true)
  }
  return (
    <div
      className="mixer-level"
      data-midi={midi ?? undefined}
      data-learning={learn.learning || undefined}
      data-k2-touch={k2Touch}
      title={midi ? `${midi} moves it` : undefined}
    >
      <span className="mixer-level-track">
        {surface ? (
          <TouchFader
            range={LEVEL_FADER}
            value={db}
            defaultValue={0}
            label={label}
            valueText={formatDb(db)}
            className="mixer-fader"
            onChange={(next, held) =>
              held ? mixEditor.drag(edit, next) : mixEditor.set(edit, next)
            }
            onRelease={() => mixEditor.release(edit)}
          />
        ) : (
          <input
            type="range"
            className="fader mixer-fader"
            min={MASTER_MIN_DB}
            max={MASTER_MAX_DB}
            step={0.5}
            value={db}
            aria-label={label}
            aria-valuetext={formatDb(db)}
            style={{ '--fill': `${faderFill(db) * 100}%` } as React.CSSProperties}
            onChange={(event) => mixEditor.drag(edit, Number(event.currentTarget.value))}
            onPointerUp={() => mixEditor.release(edit)}
            onKeyUp={() => mixEditor.release(edit)}
            onBlur={() => mixEditor.release(edit)}
            onDoubleClick={() => {
              mixEditor.set(edit, 0)
            }}
            onContextMenu={learnActions && onContextMenu}
          />
        )}
        {meter !== undefined && <StripMeter index={meter} />}
      </span>
      <span className="mixer-db">{formatDb(db)}</span>
      {learn.mapped && (
        <span className="knob-midi" aria-hidden="true">
          {learn.mapped.controller}
        </span>
      )}
      {menu && learnActions && (
        <KnobMenu learn={learn} actions={learnActions} onClose={closeMenu} />
      )}
    </div>
  )
}
