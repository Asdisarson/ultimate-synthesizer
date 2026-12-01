/**
 * The performance strip's playing aids (#217), in the room between its pills
 * and the clock: a pitch-bend and a mod wheel to drag with the mouse, and the
 * names of the notes sounding with the chord they spell.
 *
 * Both wheels show what main reports (`rack.bend`, `rack.mod`), so a MIDI
 * wheel or the typing keys move them too. The bend springs back when let go;
 * the mod wheel stays. They are range inputs: arrows move them, no letter
 * does, and each lets go of focus after a drag so the keys stay musical
 * typing's. Each reads its own slice, so a note or a wheel re-renders it alone.
 */
import { memo, useMemo, useState } from 'react'
import { heldReadout } from '../lib/chords.js'
import { useInstrument } from '../state/app-stores.js'
import { type InstrumentState, keyboardNotesSelector, selectMod } from '../state/instrument.js'
import { usyn } from '../usyn-client.js'

/** The keys that move a range input. */
const WHEEL_KEYS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
])

const selectBend = (state: InstrumentState): number => state.rack?.bend ?? 0

function send(op: 'bend' | 'mod', value: number): void {
  usyn.engine({ op, value }).catch((err: unknown) => {
    console.error(
      `[usyn] could not move the ${op} wheel: ${err instanceof Error ? err.message : String(err)}`,
    )
  })
}

function Wheel({ op, label, min }: { op: 'bend' | 'mod'; label: string; min: number }) {
  const reported = useInstrument(op === 'bend' ? selectBend : selectMod)
  // While it is dragged the wheel shows the hand's value, not main's echo of an earlier one.
  const [held, setHeld] = useState<number | null>(null)
  const value = held ?? reported
  // The bend springs back to the middle, always (main may hold a value whose echo has not
  // come yet); the mod wheel stays where it was left.
  const letGo = (input: HTMLInputElement) => {
    setHeld(null)
    if (op === 'bend') send('bend', 0)
    input.blur()
  }
  return (
    <label className="ps-wheel" data-wheel={op}>
      <span className="ps-label">{label}</span>
      <input
        type="range"
        min={min}
        max={1}
        step={0.01}
        value={value}
        aria-label={op === 'bend' ? 'Pitch bend' : 'Mod wheel'}
        title={
          op === 'bend'
            ? 'Pitch bend: drag, and it springs back when you let go'
            : 'Mod wheel: drag; it stays where you leave it'
        }
        onChange={(event) => {
          const next = Number(event.currentTarget.value)
          setHeld(next)
          send(op, next)
        }}
        onPointerUp={(event) => letGo(event.currentTarget)}
        onPointerCancel={(event) => letGo(event.currentTarget)}
        // From the keyboard the wheel keeps focus, so the arrows can step it more than once;
        // the bend springs back when a key that moved it comes up.
        onKeyUp={(event) => {
          if (!WHEEL_KEYS.has(event.key)) return
          setHeld(null)
          if (op === 'bend') send('bend', 0)
        }}
        onBlur={() => setHeld(null)}
      />
    </label>
  )
}

function Held() {
  const select = useMemo(keyboardNotesSelector, [])
  const notes = useInstrument(select)
  const text = heldReadout([...notes.held, ...notes.sustained])
  return (
    <span className="ps-held" role="status" aria-label="Notes sounding" title={text || undefined}>
      {text}
    </span>
  )
}

export const PlayReadout = memo(function PlayReadout() {
  return (
    <div className="ps-play">
      <Wheel op="bend" label="Bend" min={-1} />
      <Wheel op="mod" label="Mod" min={0} />
      <Held />
    </div>
  )
})
