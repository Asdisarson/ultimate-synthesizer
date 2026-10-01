import { ENGINES, type EngineId, getEngine } from '@usyn/sc-core/engines'
import { useCallback, useEffect, useRef, useState } from 'react'
import { CodeDrawer } from './components/CodeDrawer.js'
import { EnginePanel } from './components/EnginePanel.js'
import { EngineRail } from './components/EngineRail.js'
import { Header } from './components/Header.js'
import { KeyboardStrip } from './components/KeyboardStrip.js'
import { handBackFocus, useDismissLayer } from './components/use-dismiss-layer.js'
import {
  FIXTURE_HELD_NOTES,
  FIXTURE_RINGING,
  FIXTURE_SUSTAINED_NOTES,
} from './dev/fixture-state.js'
import { mergeSeed } from './post-log.js'
import type { AppSettings, AppUiState, MeterFrame, ServerStatus } from './usyn-client.js'
import { usyn } from './usyn-client.js'

const MAX_LOG_LINES = 500

/**
 * The instrument-first shell (D1): header, engine rail, engine panel, keyboard
 * strip, and the Code drawer. Engines, params and presets come from the real
 * catalog; held notes, the ringing dot, the mod wheel and the sample are static
 * fixtures until their tickets wire them (see dev/fixture-state.ts).
 */
export function App() {
  const [uiState, setUiState] = useState<AppUiState>({
    sessionState: 'off',
    booted: false,
    masterVolumeDb: 0,
    lastEval: null,
    activeEngine: 'subtractive',
  })
  const [status, setStatus] = useState<ServerStatus | null>(null)
  const [meter, setMeter] = useState<MeterFrame | null>(null)
  const [log, setLog] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [engineId, setEngineId] = useState<EngineId>('subtractive')
  const [codeOpen, setCodeOpen] = useState(false)
  const [octave, setOctave] = useState<number | null>(null)
  const codeButton = useRef<HTMLButtonElement>(null)
  const drawer = useRef<HTMLElement>(null)

  useEffect(() => {
    let active = true
    // Subscribe first, then seed from the ring buffer — a window opened mid-boot
    // keeps both the history and the lines that streamed in while it loaded.
    const unsubscribe = usyn.onEvent((event) => {
      switch (event.kind) {
        case 'post':
          setLog((lines) => [...lines.slice(-MAX_LOG_LINES + 1), event.line])
          break
        case 'status':
          setStatus(event.status)
          break
        case 'meter':
          setMeter(event.meter)
          break
        case 'state':
          setUiState(event.state)
          break
      }
    })
    void usyn.getState().then((state) => {
      if (active) setUiState(state)
    })
    void usyn.postLog(MAX_LOG_LINES).then((history) => {
      if (active) setLog((live) => mergeSeed(history, live).slice(-MAX_LOG_LINES))
    })
    void usyn.getSettings().then((loaded) => {
      if (active) setSettings(loaded)
    })
    return () => {
      // StrictMode mounts twice; a stale seed must not merge into the live mount.
      active = false
      unsubscribe()
    }
  }, [])

  // A stopped server sends no more status or meter frames — don't leave the last ones up.
  useEffect(() => {
    if (!uiState.booted) {
      setStatus(null)
      setMeter(null)
    }
  }, [uiState.booted])

  // Every way out of the drawer (Escape, its X, the Code toggle) hands focus back
  // to the Code button before the drawer goes inert.
  const closeCode = useCallback(() => {
    handBackFocus(drawer.current, codeButton.current)
    setCodeOpen(false)
  }, [])
  useDismissLayer(codeOpen, closeCode)

  const toggleBoot = async () => {
    setBusy(true)
    try {
      const next = uiState.booted ? await usyn.quit() : await usyn.boot()
      setUiState(next)
    } finally {
      setBusy(false)
    }
  }

  const setAutoBoot = (autoBoot: boolean) => {
    // A refused patch changes nothing in main — show what main actually holds.
    void usyn
      .setSettings({ autoBoot })
      .catch(() => usyn.getSettings())
      .then(setSettings)
  }

  return (
    <div className="app">
      <Header
        uiState={uiState}
        status={status}
        meter={meter}
        busy={busy}
        codeOpen={codeOpen}
        codeButton={codeButton}
        settings={settings}
        onToggleBoot={() => void toggleBoot()}
        onPanic={() => void usyn.stopAll()}
        onVolume={(db) => void usyn.setVolume(db)}
        onToggleCode={() => (codeOpen ? closeCode() : setCodeOpen(true))}
        onAutoBoot={setAutoBoot}
      />
      <div className="workspace">
        <EngineRail
          engines={ENGINES}
          active={engineId}
          ringing={FIXTURE_RINGING}
          onSelect={setEngineId}
        />
        {/* The drawer is a sheet over the panel: the covered panel is dimmed and inert,
            so Tab can't land on controls behind it. Musical typing stays global. */}
        <main className="panel-area" inert={codeOpen}>
          <EnginePanel key={engineId} engine={getEngine(engineId)} />
        </main>
        <div className="drawer-scrim" data-open={codeOpen} aria-hidden="true" />
        <CodeDrawer
          ref={drawer}
          open={codeOpen}
          booted={uiState.booted}
          lines={log}
          onClose={closeCode}
        />
      </div>
      <KeyboardStrip
        octave={octave ?? settings?.qwertyOctave ?? 4}
        held={FIXTURE_HELD_NOTES}
        sustained={FIXTURE_SUSTAINED_NOTES}
        onOctave={setOctave}
      />
    </div>
  )
}
