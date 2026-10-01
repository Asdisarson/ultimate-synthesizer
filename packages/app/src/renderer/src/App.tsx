import { useEffect, useState } from 'react'
import { EvalBox } from './components/EvalBox.js'
import { MasterVolume } from './components/MasterVolume.js'
import { OutputLog } from './components/OutputLog.js'
import { StatusBar } from './components/StatusBar.js'
import { VuMeter } from './components/VuMeter.js'
import { mergeSeed } from './post-log.js'
import type { AppUiState, MeterFrame, ServerStatus } from './usyn-client.js'
import { usyn } from './usyn-client.js'

const MAX_LOG_LINES = 500

export function App() {
  const [uiState, setUiState] = useState<AppUiState>({
    sessionState: 'off',
    booted: false,
    masterVolumeDb: 0,
    lastEval: null,
  })
  const [status, setStatus] = useState<ServerStatus | null>(null)
  const [meter, setMeter] = useState<MeterFrame | null>(null)
  const [log, setLog] = useState<string[]>([])
  const [busy, setBusy] = useState(false)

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
    return () => {
      // StrictMode mounts twice; a stale seed must not merge into the live mount.
      active = false
      unsubscribe()
    }
  }, [])

  const toggleBoot = async () => {
    setBusy(true)
    try {
      const next = uiState.booted ? await usyn.quit() : await usyn.boot()
      setUiState(next)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="app">
      <header className="header">
        <h1>ultimate-synthesizer</h1>
        <span className={`badge badge-${uiState.sessionState}`}>
          {uiState.sessionState === 'booting' ? 'booting…' : uiState.sessionState}
        </span>
        <div className="header-actions">
          <button type="button" onClick={toggleBoot} disabled={busy}>
            {uiState.booted ? 'Quit SC' : 'Boot SC'}
          </button>
          <button
            type="button"
            className="danger"
            onClick={() => void usyn.stopAll()}
            disabled={!uiState.booted}
            title="CmdPeriod — stop all sound"
          >
            ■ Stop all
          </button>
        </div>
      </header>

      <main className="grid">
        <section className="panel">
          <EvalBox disabled={!uiState.booted} />
          <MasterVolume
            db={uiState.masterVolumeDb}
            disabled={!uiState.booted}
            onChange={(db) => void usyn.setVolume(db)}
          />
          <VuMeter meter={meter} channels={2} />
        </section>
        <section className="panel">
          <OutputLog lines={log} />
        </section>
      </main>

      <StatusBar status={status} />
    </div>
  )
}
