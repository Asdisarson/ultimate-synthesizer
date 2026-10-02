/**
 * The window header and title bar: wordmark, session state, server readouts,
 * Boot/Quit and Panic, the master section, and the Code / Settings toggles.
 * On macOS it is also the drag region beside the inset traffic lights; every
 * control opts out of dragging in CSS.
 */
import { type RefObject, useCallback, useRef, useState } from 'react'
import { useInstrument } from '../state/app-stores.js'
import { selectStatus } from '../state/instrument.js'
import type { AppSettings, AppUiState } from '../usyn-client.js'
import { CodeIcon, LogoMark, PowerIcon, SlidersIcon, StopIcon } from './icons.js'
import { MasterSection } from './MasterSection.js'
import { SettingsPopover } from './SettingsPopover.js'
import { handBackFocus, useDismissLayer } from './use-dismiss-layer.js'

const SETTINGS_ID = 'settings-popover'

const SESSION_LABELS: Record<string, string> = {
  booting: 'Booting…',
  ready: 'Ready',
  crashed: 'Crashed',
}

/** `idle`, `off` and `disposed` all read as Off. */
function sessionLabel(state: string): string {
  return SESSION_LABELS[state] ?? 'Off'
}

function SessionPill({ state }: { state: string }) {
  const known = state in SESSION_LABELS ? state : 'off'
  return (
    <span className="session-pill" data-state={known} role="status">
      <span className="session-dot" aria-hidden="true" />
      {sessionLabel(state)}
    </span>
  )
}

/** SR and CPU from the server's status (2 Hz) — read here, so they re-render nothing else. */
function Readouts() {
  const status = useInstrument(selectStatus)
  const rate = status ? `${(status.sampleRate / 1000).toFixed(1)} kHz` : '—'
  const cpu = status ? `${status.avgCpu.toFixed(1)}%` : '—'
  const detail = status
    ? `Peak CPU ${status.peakCpu.toFixed(1)}%, ${status.numSynths} synths, ${status.numUGens} UGens`
    : 'Server offline'
  return (
    <span className="readouts" title={detail}>
      <span className="readout">
        <span className="readout-label">SR</span>
        <span className="readout-value">{rate}</span>
      </span>
      <span className="readout">
        <span className="readout-label">CPU</span>
        <span className="readout-value">{cpu}</span>
      </span>
    </span>
  )
}

export interface HeaderProps {
  uiState: AppUiState
  busy: boolean
  codeOpen: boolean
  /** The Code toggle — where focus returns when the drawer closes. */
  codeButton: RefObject<HTMLButtonElement | null>
  settings: AppSettings | null
  onToggleBoot: () => void
  onPanic: () => void
  onVolume: (db: number) => void
  onToggleCode: () => void
  onAutoBoot: (on: boolean) => void
}

export function Header(props: HeaderProps) {
  const { uiState, busy } = props
  const [settingsOpen, setSettingsOpen] = useState(false)
  const settingsButton = useRef<HTMLButtonElement>(null)
  const settingsPopover = useRef<HTMLDivElement>(null)
  // Escape, a click outside and the toggle all close it; focus inside goes back to the button.
  const closeSettings = useCallback(() => {
    handBackFocus(settingsPopover.current, settingsButton.current)
    setSettingsOpen(false)
  }, [])
  useDismissLayer(settingsOpen, closeSettings)
  // With SC off (or crashed), booting is the one action that matters: it gets the weight.
  const bootIsPrimary = !uiState.booted && uiState.sessionState !== 'booting'

  return (
    <header className="header">
      <div className="header-start">
        <span className="wordmark">
          <LogoMark />
          <span className="wordmark-text">ultimate-synthesizer</span>
        </span>
        <div className="session">
          <SessionPill state={uiState.sessionState} />
          <button
            type="button"
            className={bootIsPrimary ? 'button button-primary' : 'button'}
            onClick={props.onToggleBoot}
            disabled={busy || uiState.sessionState === 'booting'}
          >
            <PowerIcon />
            {uiState.booted ? 'Quit SC' : 'Boot SC'}
          </button>
        </div>
        <Readouts />
      </div>

      <div className="header-end">
        <button
          type="button"
          className="button button-danger"
          onClick={props.onPanic}
          disabled={!uiState.booted}
          title="Stop all sound (CmdPeriod)"
        >
          <StopIcon />
          Panic
        </button>

        <span className="header-divider" aria-hidden="true" />
        <MasterSection
          db={uiState.masterVolumeDb}
          disabled={!uiState.booted}
          onChange={props.onVolume}
        />
        <span className="header-divider" aria-hidden="true" />

        <div className="header-group">
          <button
            ref={props.codeButton}
            type="button"
            className="button"
            aria-pressed={props.codeOpen}
            onClick={props.onToggleCode}
          >
            <CodeIcon />
            Code
          </button>
          <div className="popover-anchor">
            <button
              ref={settingsButton}
              type="button"
              className="button button-icon"
              aria-label="Settings"
              aria-expanded={settingsOpen}
              aria-controls={settingsOpen ? SETTINGS_ID : undefined}
              title="Settings"
              onClick={() => (settingsOpen ? closeSettings() : setSettingsOpen(true))}
            >
              <SlidersIcon />
            </button>
            {settingsOpen && (
              <SettingsPopover
                ref={settingsPopover}
                id={SETTINGS_ID}
                settings={props.settings}
                onAutoBoot={props.onAutoBoot}
                onClose={closeSettings}
                anchor={settingsButton}
              />
            )}
          </div>
        </div>
      </div>
    </header>
  )
}
