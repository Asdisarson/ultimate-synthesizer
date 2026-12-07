/**
 * The step inspector (#137), under the editor: the selected step's notes (pick one
 * to set its velocity and gate), its probability and nudge, and its param locks —
 * a lock is added by picking one of the track's engine's params, given a value
 * with a slider, and taken away. Every control writes the whole step through the
 * step editor, so main checks it as it checks any other edit. The sliders let go of
 * focus as the wheels do: the keys typed next stay musical typing's.
 */
import {
  type EngineId,
  getEngine,
  STEP_GATE_MAX,
  STEP_GATE_MIN,
  STEP_LOCKS_MAX,
  type Step,
  stepAt,
} from '@usyn/sc-core/engines'
import { useEffect, useRef, useState } from 'react'
import { formatParamValue, noteName } from '../../lib/param-display.js'
import {
  lockCandidates,
  lockNorm,
  lockValue,
  withLock,
  withNoteChanged,
  withNudge,
  withoutLock,
  withProbability,
} from '../../lib/sequencer-view.js'
import { seqEditor, seqViewActions, useSeqView } from '../../state/app-stores.js'
import type { StepTarget } from '../../state/seq-editor.js'
import { keepFocus } from './TrackList.js'
import { useLivePattern } from './use-seq.js'

/** A range input that writes through the step editor while it is dragged and lets go when it ends. */
function Slider({
  label,
  value,
  min,
  max,
  step,
  text,
  disabled = false,
  hint,
  apply,
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  text: string
  disabled?: boolean
  hint?: string
  apply: (value: number, at?: StepTarget) => StepTarget
}) {
  const held = useRef<StepTarget | null>(null)
  // A step still held when the inspector goes (another view, another step) lets go with it.
  useEffect(
    () => () => {
      if (held.current) seqEditor.release(held.current)
      held.current = null
    },
    [],
  )
  const done = (input?: HTMLInputElement) => {
    if (held.current) seqEditor.release(held.current)
    held.current = null
    input?.blur()
  }
  return (
    <label className="seq-slider" title={hint}>
      <span className="seq-cap">{label}</span>
      <input
        type="range"
        aria-label={label}
        aria-valuetext={text}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(event) => {
          // The gesture's own target from its first move: a pattern that changes under it can't move it.
          held.current = apply(Number(event.currentTarget.value), held.current ?? undefined)
        }}
        onPointerUp={(event) => done(event.currentTarget)}
        onPointerCancel={(event) => done(event.currentTarget)}
        onKeyUp={(event) => done(event.currentTarget)}
        onBlur={() => done()}
      />
      <b>{text}</b>
    </label>
  )
}

export function StepInspector({ engine }: { engine: EngineId }) {
  const pattern = useLivePattern()
  const index = useSeqView((state) => state.step)
  const picked = useSeqView((state) => state.note)
  const [lockPick, setLockPick] = useState<string | null>(null)
  const track = pattern.tracks[engine]
  if (index === null || index >= track.length) {
    return (
      <div className="seq-insp" data-empty="true">
        <span className="seq-insp-hint">
          Pick a step by its number or a note in the grid: its notes, chance, nudge and param locks
          show here.
        </span>
      </div>
    )
  }
  const step = stepAt(track, index)
  const note = step.notes.find((entry) => entry.note === picked) ?? step.notes[0] ?? null
  const def = getEngine(engine)
  const change = (update: (current: Step) => Step, held = true, at?: StepTarget) =>
    (at
      ? seqEditor.change(at.engine, at.index, update, held, at.slot)
      : seqEditor.change(engine, index, update, held)
    ).target
  const candidates = lockCandidates(engine, step)
  const locks = step.locks ?? []
  const selectedLock = locks.find((lock) => lock.param === lockPick) ?? null
  const lockDef = selectedLock ? def.params.find((param) => param.id === selectedLock.param) : null
  return (
    <div className="seq-insp" data-step={index}>
      <div className="seq-insp-col">
        <div className="seq-insp-line">
          <span className="seq-insp-title">
            Step {index + 1} <small>{def.label}</small>
          </span>
          <span className="seq-chips">
            {step.notes.length === 0 && <span className="seq-insp-rest">no notes: a rest</span>}
            {step.notes.map((entry) => (
              <button
                key={entry.note}
                type="button"
                className="seq-chip"
                data-note={entry.note}
                aria-pressed={entry.note === note?.note}
                onMouseDown={keepFocus}
                onClick={() => seqViewActions.selectStep(index, entry.note)}
              >
                <b>{noteName(entry.note)}</b>
                <i>
                  {entry.velocity} · {entry.gate}
                </i>
              </button>
            ))}
          </span>
        </div>
        <div className="seq-insp-line">
          <Slider
            label="Velocity"
            min={1}
            max={127}
            step={1}
            value={note?.velocity ?? 100}
            text={String(note?.velocity ?? '–')}
            disabled={!note}
            hint="How hard the picked note plays (drag a note in the grid for the same)"
            apply={(value, at) =>
              change(
                (current) =>
                  note ? withNoteChanged(current, note.note, { velocity: value }) : current,
                true,
                at,
              )
            }
          />
          <Slider
            label="Gate"
            min={STEP_GATE_MIN}
            max={STEP_GATE_MAX}
            step={0.05}
            value={note?.gate ?? 1}
            text={note ? `${note.gate.toFixed(2)} st` : '–'}
            disabled={!note}
            hint="How long the picked note is held, in steps of this track"
            apply={(value, at) =>
              change(
                (current) =>
                  note ? withNoteChanged(current, note.note, { gate: value }) : current,
                true,
                at,
              )
            }
          />
        </div>
        <div className="seq-insp-line">
          <Slider
            label="Chance"
            min={0}
            max={1}
            step={0.01}
            value={step.probability}
            text={`${Math.round(step.probability * 100)}%`}
            hint="The chance this step plays each time round"
            apply={(value, at) => change((current) => withProbability(current, value), true, at)}
          />
          <Slider
            label="Nudge"
            min={-0.5}
            max={0.5}
            step={0.01}
            value={step.nudge}
            text={`${step.nudge > 0 ? '+' : ''}${step.nudge.toFixed(2)}`}
            hint="How far before or after its place on the grid the step sounds, in steps"
            apply={(value, at) => change((current) => withNudge(current, value), true, at)}
          />
        </div>
      </div>
      <div className="seq-insp-col seq-locks" data-locks={locks.length}>
        <div className="seq-insp-line">
          <span className="seq-insp-title">
            Locks{' '}
            <small>
              {locks.length}/{STEP_LOCKS_MAX}
            </small>
          </span>
          <label
            className="seq-select seq-lock-add"
            title="Lock a param of this engine to a value for this step only"
          >
            <span className="visually-hidden">Add a param lock</span>
            <select
              value=""
              disabled={candidates.length === 0 || locks.length >= STEP_LOCKS_MAX}
              onChange={(event) => {
                const param = def.params.find((entry) => entry.id === event.currentTarget.value)
                event.currentTarget.blur()
                if (!param) return
                change(
                  (current) => withLock(current, { param: param.id, value: param.default }),
                  false,
                )
                setLockPick(param.id)
              }}
            >
              <option value="">+ Lock…</option>
              {candidates.map((param) => (
                <option key={param.id} value={param.id}>
                  {param.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="seq-chips seq-lock-chips">
          {locks.map((lock) => {
            const param = def.params.find((entry) => entry.id === lock.param)
            return (
              <button
                key={lock.param}
                type="button"
                className="seq-chip seq-chip-lock"
                data-param={lock.param}
                aria-pressed={lock.param === selectedLock?.param}
                onMouseDown={keepFocus}
                onClick={() => setLockPick(lock.param)}
              >
                <b>{param?.label ?? lock.param}</b>
                <i>{param ? formatParamValue(param, lock.value) : lock.value}</i>
              </button>
            )
          })}
        </div>
        <div className="seq-insp-line seq-lock-edit">
          {selectedLock && lockDef ? (
            <>
              <Slider
                label={lockDef.label}
                min={0}
                max={1}
                step={0.001}
                value={lockNorm(lockDef, selectedLock.value)}
                text={formatParamValue(lockDef, selectedLock.value)}
                hint={`The value ${lockDef.label} takes for the voices this step starts`}
                apply={(norm, at) =>
                  change(
                    (current) =>
                      withLock(current, { param: lockDef.id, value: lockValue(lockDef, norm) }),
                    true,
                    at,
                  )
                }
              />
              <button
                type="button"
                className="seq-lock-remove"
                aria-label={`Remove the ${lockDef.label} lock`}
                title="Remove this lock"
                onMouseDown={keepFocus}
                onClick={() => {
                  change((current) => withoutLock(current, lockDef.id), false)
                  setLockPick(null)
                }}
              >
                ×
              </button>
            </>
          ) : (
            <span className="seq-insp-hint">
              {locks.length > 0 ? 'Pick a lock to set its value.' : ''}
            </span>
          )}
        </div>
      </div>
    </div>
  )
}
