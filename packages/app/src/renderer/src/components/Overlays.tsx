/**
 * The window's two sheets over everything (#222): the command palette, a
 * search box for every action (Cmd+K), and the key map, what each key does on
 * the typing layout in use (Cmd+/). Both open on a chord with Cmd, which
 * musical typing never plays, and close on Escape, a press outside, or a pick.
 * The palette's field is a text field and takes focus when the palette opens
 * (it opens because the user asked); closing hands focus back to the page.
 */
import { type EngineId, getEngine } from '@usyn/sc-core/engines'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { keyMap } from '../lib/key-map.js'
import { filterCommands, type PaletteCommand, paletteCommands } from '../lib/palette.js'
import { choosePreset } from '../lib/preset-choice.js'
import {
  inputActions,
  layoutStore,
  paramEditor,
  undoActions,
  useInput,
  useInstrument,
  viewActions,
} from '../state/app-stores.js'
import { selectTypingLayout, selectUi } from '../state/input.js'
import { selectActiveEngine, selectApp } from '../state/instrument.js'
import { createStore, useStore } from '../state/store.js'
import { usyn } from '../usyn-client.js'
import { useDismissLayer } from './use-dismiss-layer.js'

export type Overlay = 'palette' | 'keys' | 'tour' | null
export const overlayStore = createStore<Overlay>(null)
const close = () => overlayStore.set(null)
const NO_PRESETS: readonly string[] = []
const itself = <T,>(value: T): T => value

/** The most rows the palette shows; the rest are a few more letters away. */
const PALETTE_ROWS = 9

function report(what: string) {
  return (err: unknown) =>
    console.error(`[usyn] could not ${what}: ${err instanceof Error ? err.message : String(err)}`)
}

function Palette({ onPanic }: { onPanic: () => void }) {
  const engineId = useInstrument(selectActiveEngine)
  const engine = getEngine(engineId)
  const userPresets = useInstrument((state) => state.rack?.userPresets[engineId]) ?? NO_PRESETS
  const booted = useInstrument(selectApp).booted
  const railNarrow = useInput(selectUi).railNarrow
  const [query, setQuery] = useState('')
  const [at, setAt] = useState(0)
  const field = useRef<HTMLInputElement>(null)
  useDismissLayer(true, close)
  useLayoutEffect(() => {
    field.current?.focus({ preventScroll: true })
  }, [])

  const commands = useMemo(
    () =>
      paletteCommands({
        engine,
        userPresets,
        booted,
        railNarrow,
        selectEngine: (id: EngineId) => {
          viewActions.showEngine()
          usyn.engine({ op: 'select', engine: id }).catch(report(`select ${id}`))
        },
        loadPreset: (name) => {
          choosePreset(engine, name, {
            editor: paramEditor,
            send: (cmd) => usyn.engine(cmd),
          }).catch(report(`load ${name ?? 'Init'}`))
        },
        showMixer: () => viewActions.openMixer(),
        showScope: () => viewActions.showScope(),
        showBench: () => viewActions.showBench(),
        showEngine: () => viewActions.showEngine(),
        panic: onPanic,
        undo: () => undoActions.undo(engineId),
        redo: () => undoActions.redo(engineId),
        setRailNarrow: (narrow) => inputActions.setUi({ railNarrow: narrow }),
        showKeyMap: () => overlayStore.set('keys'),
        showTour: () => overlayStore.set('tour'),
      }),
    [engine, engineId, userPresets, booted, railNarrow, onPanic],
  )
  const found = filterCommands(commands, query).slice(0, PALETTE_ROWS)
  const chosen = Math.min(at, Math.max(0, found.length - 1))
  const run = (command: PaletteCommand | undefined) => {
    if (!command) return
    close()
    command.run()
  }

  return (
    <div
      className="overlay-scrim"
      onPointerDown={(event) => event.target === event.currentTarget && close()}
    >
      <div className="palette" role="dialog" aria-label="Search every action">
        <input
          ref={field}
          className="palette-field"
          type="text"
          data-typing-zone
          spellCheck={false}
          placeholder="Search an engine, a preset, a view, an action"
          aria-label="Search every action"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setAt(0)
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') setAt(Math.min(found.length - 1, chosen + 1))
            else if (event.key === 'ArrowUp') setAt(Math.max(0, chosen - 1))
            else if (event.key === 'Enter') run(found[chosen])
            else return
            event.preventDefault()
          }}
        />
        <ul className="palette-list">
          {found.length === 0 && <li className="palette-none">Nothing matches “{query.trim()}”</li>}
          {found.map((command, index) => (
            <li key={command.id}>
              <button
                type="button"
                className="palette-row"
                data-command={command.id}
                data-chosen={index === chosen}
                onPointerEnter={() => setAt(index)}
                onClick={() => run(command)}
              >
                <span className="palette-label">{command.label}</span>
                <span className="palette-kind">{command.kind}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}

function KeyMapSheet() {
  const typing = useInput(selectTypingLayout)
  const layout = useStore(layoutStore, itself)
  useDismissLayer(true, close)
  return (
    <div
      className="overlay-scrim"
      onPointerDown={(event) => event.target === event.currentTarget && close()}
    >
      <div className="key-map" role="dialog" aria-label="Key map">
        <header className="key-map-head">
          <h2 className="popover-title">Key map</h2>
          <button type="button" className="button" onClick={close}>
            Done
          </button>
        </header>
        {keyMap(typing, layout).map((section) => (
          <section key={section.title}>
            <h3 className="key-map-title">{section.title}</h3>
            <dl className="key-map-rows">
              {section.rows.map((row) => (
                <div key={row.does}>
                  <dt>{row.keys}</dt>
                  <dd>{row.does}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </div>
  )
}

/** The tour's stops (#223): what to look at, and one or two lines on it. */
export const TOUR_STEPS: readonly {
  readonly target: string
  readonly title: string
  readonly text: string
}[] = [
  {
    target: '.rail',
    title: 'The rail',
    text: 'Eleven engines, each a different way of making sound. Pick one to see its panel; Mixer and Scope swap the panel for their view.',
  },
  {
    target: '.keyboard-strip',
    title: 'The keys',
    text: 'Your computer keyboard plays: the A row is the white keys, the row above the black ones. Z and X move the octave. A MIDI keyboard plays too.',
  },
  {
    target: '.roll-bar',
    title: 'Mutate and Randomize',
    text: 'Mutate nudges the knobs, Randomize throws them all. Back takes the last roll away, and the padlocks keep a group out of it.',
  },
  {
    target: '.rail-mixer',
    title: 'The Mixer',
    text: 'Every engine has a strip: level, pan, four insert effects and three sends. The Modulation tab has the LFOs and the eight macro knobs.',
  },
  {
    target: '.rail-scope',
    title: 'The Scope',
    text: 'The live waveform and spectrum of what you play. The small one in the header is always on.',
  },
]

/**
 * The tour: a card that walks the window's five places, with a ring around
 * the one it is talking about. Asked for from Settings or the palette, never
 * shown on its own; finishing or closing it marks it seen.
 */
function Tour() {
  const [at, setAt] = useState(0)
  const [ring, setRing] = useState<DOMRect | null>(null)
  const step = TOUR_STEPS[at] as (typeof TOUR_STEPS)[number]
  const done = () => {
    inputActions.setUi({ seenTour: true })
    close()
  }
  useDismissLayer(true, done)
  useLayoutEffect(() => {
    const measure = () =>
      setRing(document.querySelector(step.target)?.getBoundingClientRect() ?? null)
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [step])
  const last = at === TOUR_STEPS.length - 1
  return (
    <div className="tour">
      {ring && (
        <div
          className="tour-ring"
          style={{ left: ring.left, top: ring.top, width: ring.width, height: ring.height }}
        />
      )}
      <div className="tour-card" role="dialog" aria-label="A tour of the window">
        <p className="tour-count">
          {at + 1} of {TOUR_STEPS.length}
        </p>
        <h2 className="popover-title">{step.title}</h2>
        <p className="tour-text">{step.text}</p>
        <div className="tour-buttons">
          <button type="button" className="button" data-tour="close" onClick={done}>
            Close
          </button>
          <button
            type="button"
            className="button"
            data-tour="back"
            disabled={at === 0}
            onClick={() => setAt(at - 1)}
          >
            Back
          </button>
          <button
            type="button"
            className="button button-primary"
            data-tour="next"
            onClick={() => (last ? done() : setAt(at + 1))}
          >
            {last ? 'Done' : 'Next'}
          </button>
        </div>
      </div>
    </div>
  )
}

/** Mounted once by the app: listens for the two chords and shows the sheet that is open. */
export function Overlays({ onPanic }: { onPanic: () => void }) {
  const open = useStore(overlayStore, itself)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
      const which: Overlay =
        event.code === 'KeyK' ? 'palette' : event.code === 'Slash' ? 'keys' : null
      if (!which) return
      event.preventDefault()
      overlayStore.set(overlayStore.getState() === which ? null : which)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  if (open === 'palette') return <Palette onPanic={onPanic} />
  if (open === 'keys') return <KeyMapSheet />
  if (open === 'tour') return <Tour />
  return null
}
