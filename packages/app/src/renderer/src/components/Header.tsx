/**
 * The window header and title bar: wordmark, session state, server readouts,
 * Boot/Quit and Panic, the master section, and the Code / Settings toggles.
 * On macOS it is also the drag region beside the inset traffic lights; every
 * control opts out of dragging in CSS.
 */
import { type RefObject, useCallback, useRef, useState } from 'react'
import { useErrorCount, useInstrument } from '../state/app-stores.js'
import { runDeviceAction } from '../state/device-actions.js'
import { selectDeviceNotice, selectStatus, selectStorage } from '../state/instrument.js'
import { useRenderCount } from '../use-render-count.js'
import { type AppSettings, type AppUiState, usyn } from '../usyn-client.js'
import { DeviceNotice } from './DeviceNotice.js'
import { CodeIcon, LogoMark, PowerIcon, SlidersIcon, StopIcon } from './icons.js'
import { MasterSection } from './MasterSection.js'
// PROTOTYPE (#86) — throwaway; lives on branch proto/mixer only.
import { useProto, writeParams } from './prototype/proto-params.js'
import { SettingsPopover } from './SettingsPopover.js'
import { StoragePill } from './StoragePill.js'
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

/** Whether engine state and presets are saved this session (#41) — read here, so it re-renders nothing else. */
function StorageStatus() {
  return <StoragePill storage={useInstrument(selectStorage)} />
}

/**
 * What's wrong with the audio output (#65), with its buttons — read here, so
 * it re-renders nothing else. "Change device…" opens Settings.
 */
function DeviceStatus({ openSettings }: { openSettings: () => void }) {
  return (
    <DeviceNotice
      notice={useInstrument(selectDeviceNotice)}
      onAction={(action) => void runDeviceAction(action, usyn, openSettings)}
    />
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

/**
 * The Code drawer toggle, with a badge counting the error lines posted while
 * the drawer was shut — read here, so a post line re-renders this button alone.
 * Opening the drawer marks them read.
 */
function CodeToggle({
  open,
  buttonRef,
  onToggle,
}: {
  open: boolean
  buttonRef: RefObject<HTMLButtonElement | null>
  onToggle: () => void
}) {
  const errors = useErrorCount()
  // How many the user has seen: all of them while the drawer is open.
  const [seen, setSeen] = useState(0)
  if (open && seen !== errors) setSeen(errors)
  const unread = open ? 0 : Math.max(0, errors - seen)
  const unreadText = `${unread} unread ${unread === 1 ? 'error' : 'errors'}`
  return (
    <button
      ref={buttonRef}
      type="button"
      className="button"
      aria-pressed={open}
      title={unread > 0 ? `${unreadText} in the post window` : undefined}
      onClick={onToggle}
    >
      <CodeIcon />
      Code
      {unread > 0 && (
        <span className="badge">
          <span aria-hidden="true">{unread > 99 ? '99+' : unread}</span>
          <span className="visually-hidden">, {unreadText}</span>
        </span>
      )}
    </button>
  )
}

/** PROTOTYPE (#86): the Mixer toggle, shown only with ?proto=1. */
function ProtoMixerToggle() {
  const proto = useProto()
  if (!proto.on) return null
  const open = proto.view !== 'engine'
  return (
    <button
      type="button"
      className="button proto-mixer-button"
      aria-pressed={open}
      title="Mixer: every strip, the returns and the master section"
      onClick={() => writeParams({ view: open ? 'engine' : 'mixer' })}
    >
      <svg className="icon" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
        <path
          d="M3 1v12M7 1v12M11 1v12"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          fill="none"
        />
        <rect x="1.5" y="7" width="3" height="2.2" rx="0.6" fill="currentColor" />
        <rect x="5.5" y="3.5" width="3" height="2.2" rx="0.6" fill="currentColor" />
        <rect x="9.5" y="9" width="3" height="2.2" rx="0.6" fill="currentColor" />
      </svg>
      Mixer
    </button>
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
  /** Pin an audio output (null: System default), from the Settings picker (#65). */
  onAudioOutput: (output: string | null) => void
}

export function Header(props: HeaderProps) {
  useRenderCount('header')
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
  // The device notice's "Change device…": Settings opens without taking focus.
  const openSettings = useCallback(() => setSettingsOpen(true), [])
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
          <StorageStatus />
          <DeviceStatus openSettings={openSettings} />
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

        <ProtoMixerToggle />
        <span className="header-divider" aria-hidden="true" />
        {/* Live while SC is off too: main keeps the level and sets it on every boot. */}
        <MasterSection db={uiState.masterVolumeDb} onChange={props.onVolume} />
        <span className="header-divider" aria-hidden="true" />

        <div className="header-group">
          <CodeToggle
            open={props.codeOpen}
            buttonRef={props.codeButton}
            onToggle={props.onToggleCode}
          />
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
                onAudioOutput={props.onAudioOutput}
                listOutputs={usyn.listAudioOutputs}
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
