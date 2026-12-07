import { ENGINES, type EngineId, getEngine } from '@usyn/sc-core/engines'
import { useCallback, useEffect, useRef, useState } from 'react'
import { BenchView } from './components/bench/BenchView.js'
import { CodeDrawer } from './components/CodeDrawer.js'
import { EnginePanel } from './components/EnginePanel.js'
import { EngineRail } from './components/EngineRail.js'
import { Header } from './components/Header.js'
import { KeyboardStrip } from './components/KeyboardStrip.js'
import { MixerView } from './components/mixer/MixerView.js'
import { Overlays } from './components/Overlays.js'
import { PerformStrip } from './components/PerformStrip.js'
import { ScopeSlot } from './components/ScopeSlot.js'
import { ScopeView } from './components/ScopeView.js'
import { SequencerView } from './components/sequencer/SequencerView.js'
import { handBackFocus, useDismissLayer } from './components/use-dismiss-layer.js'
import { useMusicalTyping } from './input/use-musical-typing.js'
import { useWebMidi } from './input/use-web-midi.js'
import {
  flushMidiWheels,
  forgetHold,
  holdReset,
  holdStore,
  inputActions,
  midiSinks,
  playhead,
  readTypingLayout,
  readTypingOctave,
  readTypingVelocity,
  showHoldNotes,
  showTypingHeld,
  tapTempo,
  useInput,
  useInstrument,
  useView,
  viewActions,
} from './state/app-stores.js'
import { selectSettings, selectTypingOctave, selectUi } from './state/input.js'
import { selectActiveEngine, selectApp, selectSequencerTransport } from './state/instrument.js'
import { selectPanel } from './state/view.js'
import { useRenderCount } from './use-render-count.js'
import { usyn } from './usyn-client.js'

/**
 * Backslash's Hold and backquote's tap (#165), and the typing layout's reader (#166):
 * stores for the app's lifetime.
 */
const TYPING_EXTRAS = {
  hold: holdStore,
  holdReset,
  onHoldNotes: showHoldNotes,
  onTap: tapTempo,
  getLayout: readTypingLayout,
}

/**
 * The instrument-first shell (D1): header, engine rail, engine panel,
 * performance strip, keyboard strip, and the Code drawer — the live
 * instrument — plus, on a big window, the live display slot under the panel.
 * Engines, params and presets come from the real catalog; the knobs, the
 * ringing dots, the mod
 * wheel, the lit keys and the loaded samples from main's mirror. The
 * computer keyboard plays the rail's engine (musical typing), and so does a
 * MIDI controller (Web MIDI).
 *
 * What main holds comes from the stores (state/app-stores.ts), which mirror
 * every change whoever made it; App reads only the slow slices (app state,
 * active engine, settings). The panel, rail, strip, meters, readouts, error
 * badge and post log read their own slices, so their updates re-render them alone.
 */
export function App() {
  useRenderCount('app')
  const uiState = useInstrument(selectApp)
  // The rack's own report: what typing, MIDI and the MCP play right now.
  const engineId = useInstrument(selectActiveEngine)
  const settings = useInput(selectSettings)
  const typingOctave = useInput(selectTypingOctave)
  // The mixer view (#96) or the Scope view in place of the engine panel; the rail's engine still plays.
  const panel = useView(selectPanel)
  // The window's own preferences (`ui-prefs.ts`): the rail's width, and more as the pack lands.
  const ui = useInput(selectUi)
  // The interface's size (#224): the whole page zoomed, so every measure scales together.
  useEffect(() => {
    document.documentElement.style.zoom = ui.scale === 1 ? '' : String(ui.scale)
  }, [ui.scale])
  const [busy, setBusy] = useState(false)
  const [codeOpen, setCodeOpen] = useState(false)
  const codeButton = useRef<HTMLButtonElement>(null)
  const drawer = useRef<HTMLElement>(null)

  // The rail shows the engine main plays, so a switch made elsewhere (an MCP
  // select) moves it too; a click selects in main, which reports it at once —
  // and brings its panel back if the mixer or the Scope view was up.
  const selectEngine = useCallback((engine: EngineId) => {
    viewActions.showEngine()
    usyn.engine({ op: 'select', engine }).catch((err: unknown) => {
      console.error(`[usyn] could not select ${engine}: ${errorText(err)}`)
    })
  }, [])

  // One typing octave for the keys, the strip's labels and −/+, and settings.json.
  // The held notes go to their own store: the strip reads it, App never re-renders for it.
  useMusicalTyping(
    readTypingOctave,
    inputActions.setOctave,
    showTypingHeld,
    readTypingVelocity,
    inputActions.setVelocity,
    flushMidiWheels,
    TYPING_EXTRAS,
  )
  // A MIDI controller plays the same engine (#29); its state lives in the MIDI stores.
  useWebMidi(midiSinks)

  // Every way out of the drawer (Escape, its X, the Code toggle) hands focus back
  // to the Code button before the drawer goes inert.
  const closeCode = useCallback(() => {
    handBackFocus(drawer.current, codeButton.current)
    setCodeOpen(false)
  }, [])
  useDismissLayer(codeOpen, closeCode)

  // Main reports each step of a boot or quit as a state event; the stores show it.
  // A failed boot says why in the post log, and a device that can't be used raises
  // the header's device notice (#65): nothing more to report here.
  const toggleBoot = async () => {
    setBusy(true)
    try {
      await (uiState.booted ? usyn.quit() : usyn.boot())
    } catch {
      // Shown already (above).
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="app"
      data-density={ui.density === 'compact' ? 'compact' : undefined}
      data-engine-view={ui.engineView}
    >
      <Header
        uiState={uiState}
        busy={busy}
        codeOpen={codeOpen}
        codeButton={codeButton}
        settings={settings}
        onToggleBoot={() => void toggleBoot()}
        onPanic={panic}
        onVolume={(db) => {
          usyn.setVolume(db).catch((err: unknown) => {
            console.error(`[usyn] could not set the volume: ${errorText(err)}`)
          })
        }}
        onToggleCode={() => (codeOpen ? closeCode() : setCodeOpen(true))}
        onAutoBoot={(on) => void inputActions.setAutoBoot(on)}
        onAudioOutput={(output) => void inputActions.setAudioOutput(output)}
      />
      <div className="workspace" data-rail={ui.railNarrow ? 'narrow' : undefined}>
        <EngineRail
          engines={ENGINES}
          active={panel === 'engine' ? engineId : null}
          onSelect={selectEngine}
          mixerOpen={panel === 'mixer'}
          onMixer={viewActions.toggleMixer}
          scopeOpen={panel === 'scope'}
          onScope={viewActions.toggleScope}
          benchOpen={panel === 'bench'}
          onBench={viewActions.toggleBench}
          sequencerOpen={panel === 'sequencer'}
          onSequencer={viewActions.toggleSequencer}
          narrow={ui.railNarrow}
          onNarrow={setRailNarrow}
        />
        {/* The drawer is a sheet over the panel: the covered panel is dimmed and inert,
            so Tab can't land on controls behind it. Musical typing stays global. */}
        <main className="panel-area" inert={codeOpen}>
          {panel === 'mixer' ? (
            <MixerView />
          ) : panel === 'scope' ? (
            <ScopeView />
          ) : panel === 'bench' ? (
            <BenchView />
          ) : panel === 'sequencer' ? (
            <SequencerView />
          ) : (
            <>
              {/* Keyed on the view too: a control's drag axis is fixed for its life. */}
              <EnginePanel
                key={`${engineId}:${ui.engineView}`}
                engine={getEngine(engineId)}
                view={ui.engineView}
              />
              {/* The room the panel leaves on a big window: a live spectrum / scope (#38).
                  Outside the keyed panel, so an engine switch keeps it (and its watch). */}
              <ScopeSlot />
            </>
          )}
        </main>
        <div className="drawer-scrim" data-open={codeOpen} aria-hidden="true" />
        <CodeDrawer
          ref={drawer}
          open={codeOpen}
          booted={uiState.booted}
          onClose={closeCode}
          // Esc in the editor: keys play again, the drawer stays open.
          onLeaveEditor={() => codeButton.current?.focus()}
        />
      </div>
      <PlayheadHost />
      {/* The performance layer (#60): voice, scale, chord, arp, transpose, clock. */}
      <PerformStrip />
      <KeyboardStrip octave={typingOctave} onOctave={inputActions.setOctave} />
      {/* The command palette and the key map (#222): over everything, on Cmd+K and Cmd+/. */}
      <Overlays onPanic={panic} />
    </div>
  )
}

/**
 * Runs the playhead's position reads (#137) only while the Sequencer view is up and the transport
 * plays, or the count-in sounds (the strip's pill counts its clicks). Its own component: a step
 * edit re-renders this and nothing else.
 */
function PlayheadHost() {
  const panel = useView(selectPanel)
  const { playing, countingIn } = useInstrument(selectSequencerTransport)
  const on = playing && (panel === 'sequencer' || countingIn)
  useEffect(() => {
    playhead.setActive(on)
    return () => playhead.setActive(false)
  }, [on])
  return null
}

const setRailNarrow = (railNarrow: boolean) => inputActions.setUi({ railNarrow })

/**
 * Panic: typing's releaseSource first (Hold's kept notes, main's mono/legato key stack), then
 * stopAll ends every voice. Hold stays on. The header's button and the palette's command.
 */
const panic = () => {
  forgetHold()
  usyn.stopAll().catch((err: unknown) => {
    console.error(`[usyn] could not stop all sound: ${errorText(err)}`)
  })
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
