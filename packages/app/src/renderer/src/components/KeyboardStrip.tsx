/**
 * The keyboard strip (D3, #28): five octaves, lit notes from
 * every source (held ones filled, sustained ones outlined), the computer key
 * that plays each note in musical typing — labelled as the user's keyboard
 * layout types it — a bar over the typing range, the typing octave and
 * velocity (#163, side by side so the strip keeps its height), edge
 * arrows for lit notes past either end, and the MIDI input. With the active
 * engine's scale set (48.8), out-of-scale keys are shaded and the root is
 * marked in every octave; under chromatic it looks as it does without one.
 * The Hold tag (#165) sits on the Octave caption's line: backslash or a click
 * flips it, and the notes it keeps show in their own state.
 * The keys play with the mouse too (#167, input/mouse-keys.ts): a press plays,
 * a drag is a glissando, and how low on the key it lands is the velocity.
 */
import { useMemo, useRef } from 'react'
import { QWERTY_OCTAVE_MAX, QWERTY_OCTAVE_MIN } from '../../../shared/ipc-contract.js'
import { useMouseKeys } from '../input/mouse-keys.js'
import { typingRange } from '../input/qwerty.js'
import {
  type EdgeNotes,
  edgeNotes,
  isBlackKey,
  keyLabel,
  keyState,
  litNotes,
  pianoKeys,
  scaleKeyMark,
  typingLabels,
} from '../lib/keyboard.js'
import { noteName } from '../lib/param-display.js'
import {
  holdNotesStore,
  holdStore,
  layoutStore,
  midiHeldStore,
  mouseHeldStore,
  showMouseHeld,
  toggleHold,
  typingHeldStore,
  useInput,
  useInstrument,
} from '../state/app-stores.js'
import { selectTypingLayout, selectTypingVelocity } from '../state/input.js'
import {
  type InstrumentState,
  keyboardNotesSelector,
  noteDetailsSelector,
  selectPerform,
} from '../state/instrument.js'
import { useStore } from '../state/store.js'
import { MidiIndicator } from './MidiIndicator.js'

/** C2–C7: the 61 keys of a common controller. */
const LOW = 36
const HIGH = 96
const KEYS = pianoKeys(LOW, HIGH)
const WHITE_COUNT = KEYS.filter((key) => !key.black).length
const BLACK_WIDTH = 0.62 // in white-key widths

function whiteIndexOf(midi: number): number {
  return KEYS.find((key) => key.midi === midi)?.x ?? 0
}

/** The window has one strip: one memoized selector for it. */
const selectNotes = keyboardNotesSelector()
const selectNoteDetails = noteDetailsSelector()
const itself = <T,>(value: T): T => value
/** The active engine's scale, as main reports it (#58). */
const selectScale = (state: InstrumentState) => selectPerform(state).performance.scale

/**
 * The lit notes: the voices main reports — typing, MIDI, Claude — plus the
 * keys typing, MIDI and the mouse hold right now, so a key lights the moment it goes down.
 */
export function KeyboardStrip({
  octave,
  onOctave,
}: {
  octave: number
  onOctave: (octave: number) => void
}) {
  const voiceNotes = useInstrument(selectNotes)
  // What sounds each lit key: its tooltip (#217).
  const noteDetails = useInstrument(selectNoteDetails)
  const typingHeld = useStore(typingHeldStore, itself)
  const midiHeld = useStore(midiHeldStore, itself)
  const mouseHeld = useStore(mouseHeldStore, itself)
  const bed = useRef<HTMLDivElement>(null)
  useMouseKeys(bed, showMouseHeld)
  const layout = useStore(layoutStore, itself)
  const hold = useStore(holdStore, itself)
  const holdNotes = useStore(holdNotesStore, itself)
  const scale = useInstrument(selectScale)
  const velocity = useInput(selectTypingVelocity)
  const marks = useMemo(
    () => new Map(KEYS.map((key) => [key.midi, scaleKeyMark(key.midi, scale)])),
    [scale],
  )
  // Hold's notes light at once too (and count as held for the edge arrows).
  const { held, sustained } = useMemo(
    () =>
      litNotes(voiceNotes, [...new Set([...typingHeld, ...midiHeld, ...mouseHeld, ...holdNotes])]),
    [voiceNotes, typingHeld, midiHeld, mouseHeld, holdNotes],
  )
  const edges = useMemo(() => edgeNotes({ held, sustained }, LOW, HIGH), [held, sustained])
  // Labels and the range bar follow the typing layout (#166).
  const typingLayout = useInput(selectTypingLayout)
  const labels = useMemo(
    () => typingLabels(octave, layout, typingLayout),
    [octave, layout, typingLayout],
  )
  const downKey = keyLabel('KeyZ', layout)
  const upKey = keyLabel('KeyX', layout)
  const { low: typingLow, high: typingHigh } = typingRange(octave, typingLayout)
  // The typing range as a bar over the keys, clipped to the drawn range.
  const rangeFrom = whiteIndexOf(Math.max(LOW, typingLow))
  const rangeTo = whiteIndexOf(Math.min(HIGH, isBlackKey(typingHigh) ? typingHigh - 1 : typingHigh))
  const showRange = typingHigh >= LOW && typingLow <= HIGH

  return (
    <section className="keyboard-strip" aria-label="Keyboard">
      <div className="kb-start">
        <div className="kb-side">
          <div className="kb-caption-row">
            <span className="kb-caption">Octave</span>
            <button
              type="button"
              className="kb-hold"
              aria-pressed={hold}
              title={`Hold (${keyLabel('Backslash', layout)}): a key stays on until it is pressed again. ${keyLabel('Backquote', layout)} taps the tempo.`}
              onClick={(event) => {
                toggleHold()
                // Lets go of focus, as the selects do: it takes no keys of its own.
                event.currentTarget.blur()
              }}
            >
              Hold
            </button>
          </div>
          <div className="stepper">
            <button
              type="button"
              className="stepper-button"
              aria-label={`Octave down (${downKey})`}
              disabled={octave <= QWERTY_OCTAVE_MIN}
              onClick={() => onOctave(octave - 1)}
            >
              −
            </button>
            <span
              className="stepper-value"
              title={`The ${keyLabel('KeyA', layout)} key plays this note`}
            >
              {noteName(typingLow)}
            </span>
            <button
              type="button"
              className="stepper-button"
              aria-label={`Octave up (${upKey})`}
              disabled={octave >= QWERTY_OCTAVE_MAX}
              onClick={() => onOctave(octave + 1)}
            >
              +
            </button>
          </div>
        </div>
        <div className="kb-side">
          <span className="kb-caption">Velocity</span>
          <span
            className="kb-readout kb-velocity"
            title={`Typed notes play at this velocity: ${keyLabel('KeyC', layout)} down, ${keyLabel('KeyV', layout)} up`}
          >
            {velocity}
          </span>
        </div>
      </div>

      <div className="kb-keys" aria-hidden="true">
        {showRange && (
          <span
            className="kb-range"
            style={{
              left: `${(rangeFrom / WHITE_COUNT) * 100}%`,
              width: `${((rangeTo - rangeFrom + 1) / WHITE_COUNT) * 100}%`,
            }}
          />
        )}
        <EdgeArrow side="below" edge={edges.below} />
        <div className="kb-bed" ref={bed}>
          {KEYS.map((key) => {
            const state = keyState(key.midi, { held, sustained }, holdNotes)
            const left = key.black ? key.x - BLACK_WIDTH / 2 : key.x
            const label = labels.get(key.midi)
            const isC = key.midi % 12 === 0
            const mark = marks.get(key.midi)
            return (
              <span
                key={key.midi}
                className={key.black ? 'key key-black' : 'key key-white'}
                data-midi={key.midi}
                data-state={state}
                data-scale={mark && !mark.inScale ? 'out' : undefined}
                data-root={mark?.root ? '' : undefined}
                title={
                  noteDetails.has(key.midi)
                    ? `${noteName(key.midi)}: ${noteDetails.get(key.midi)}`
                    : undefined
                }
                style={{
                  left: `${(left / WHITE_COUNT) * 100}%`,
                  width: `${((key.black ? BLACK_WIDTH : 1) / WHITE_COUNT) * 100}%`,
                }}
              >
                {mark?.root && <span className="key-root-mark" />}
                {label && <span className="key-letter">{label}</span>}
                {isC && <span className="key-octave">{noteName(key.midi)}</span>}
              </span>
            )
          })}
        </div>
        <EdgeArrow side="above" edge={edges.above} />
      </div>

      <div className="kb-side kb-side-end">
        <span className="kb-caption">MIDI</span>
        <MidiIndicator />
      </div>
    </section>
  )
}

/** A lit note past one end of the strip: an arrow beside that end, styled like its key would be. */
function EdgeArrow({ side, edge }: { side: 'below' | 'above'; edge: EdgeNotes | null }) {
  if (!edge) return null
  const names = edge.notes.map(noteName).join(', ')
  return (
    <span
      className={`kb-edge kb-edge-${side}`}
      data-state={edge.state}
      data-notes={edge.notes.join(' ')}
      title={side === 'below' ? `Below C2: ${names}` : `Above C7: ${names}`}
    >
      {side === 'below' ? '◀' : '▶'}
    </span>
  )
}
