/**
 * The display-only keyboard strip (D3): five octaves, lit notes (held ones
 * filled, sustained ones outlined), the computer key that plays each note in
 * musical typing, a bar over
 * the typing range, the typing octave, and the MIDI input. Keys are not
 * clickable — playing happens on the computer keyboard or a MIDI controller.
 */
import { useMemo } from 'react'
import { QWERTY_OCTAVE_MAX, QWERTY_OCTAVE_MIN } from '../../../shared/ipc-contract.js'
import { isBlackKey, pianoKeys, typingLabels } from '../lib/keyboard.js'
import { noteName } from '../lib/param-display.js'
import { useInstrument } from '../state/app-stores.js'
import { keyboardNotesSelector } from '../state/instrument.js'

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

/** The lit notes come from the voices main reports — typing, MIDI, Claude — read here alone. */
export function KeyboardStrip({
  octave,
  onOctave,
}: {
  octave: number
  onOctave: (octave: number) => void
}) {
  const { held, sustained } = useInstrument(selectNotes)
  const labels = useMemo(() => typingLabels(octave), [octave])
  const typingLow = (octave + 1) * 12
  const typingHigh = typingLow + 16
  // The typing range as a bar over the keys, clipped to the drawn range.
  const rangeFrom = whiteIndexOf(Math.max(LOW, typingLow))
  const rangeTo = whiteIndexOf(Math.min(HIGH, isBlackKey(typingHigh) ? typingHigh - 1 : typingHigh))
  const showRange = typingHigh >= LOW && typingLow <= HIGH

  return (
    <section className="keyboard-strip" aria-label="Keyboard">
      <div className="kb-side">
        <span className="kb-caption">Octave</span>
        <div className="stepper">
          <button
            type="button"
            className="stepper-button"
            aria-label="Octave down (Z)"
            disabled={octave <= QWERTY_OCTAVE_MIN}
            onClick={() => onOctave(octave - 1)}
          >
            −
          </button>
          <span className="stepper-value" title="The A key plays this note">
            {noteName(typingLow)}
          </span>
          <button
            type="button"
            className="stepper-button"
            aria-label="Octave up (X)"
            disabled={octave >= QWERTY_OCTAVE_MAX}
            onClick={() => onOctave(octave + 1)}
          >
            +
          </button>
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
        <div className="kb-bed">
          {KEYS.map((key) => {
            const state = held.includes(key.midi)
              ? 'held'
              : sustained.includes(key.midi)
                ? 'sustained'
                : undefined
            const left = key.black ? key.x - BLACK_WIDTH / 2 : key.x
            const label = labels.get(key.midi)
            const isC = key.midi % 12 === 0
            return (
              <span
                key={key.midi}
                className={key.black ? 'key key-black' : 'key key-white'}
                data-state={state}
                style={{
                  left: `${(left / WHITE_COUNT) * 100}%`,
                  width: `${((key.black ? BLACK_WIDTH : 1) / WHITE_COUNT) * 100}%`,
                }}
              >
                {label && <span className="key-letter">{label}</span>}
                {isC && <span className="key-octave">{noteName(key.midi)}</span>}
              </span>
            )
          })}
        </div>
      </div>

      <div className="kb-side kb-side-end">
        <span className="kb-caption">MIDI</span>
        <span className="midi-status" title="Web MIDI arrives with the MIDI ticket">
          <span className="midi-dot" aria-hidden="true" />
          All inputs
        </span>
      </div>
    </section>
  )
}
