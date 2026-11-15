/**
 * The window header and title bar: wordmark, session state, server readouts,
 * Boot/Quit and Panic, the master section, and the Code / Settings toggles.
 * On macOS it is also the drag region beside the inset traffic lights; every
 * control opts out of dragging in CSS.
 */
import { type RefObject, useCallback, useRef, useState } from 'react'
import {
  surface,
  useErrorCount,
  useInstrument,
  useSurface,
  useView,
  viewActions,
} from '../state/app-stores.js'
import { runDeviceAction } from '../state/device-actions.js'
import { selectDeviceNotice, selectStatus, selectStorage } from '../state/instrument.js'
import { selectSurfaceNotice } from '../state/surface-status.js'
import { selectMixerOpen } from '../state/view.js'
import { useRenderCount } from '../use-render-count.js'
import { type AppSettings, type AppUiState, usyn } from '../usyn-client.js'
import { DeviceNotice } from './DeviceNotice.js'
import { CodeIcon, LogoMark, MixerIcon, PowerIcon, SlidersIcon, StopIcon } from './icons.js'
import { MasterSection } from './MasterSection.js'
import { SettingsPopover } from './SettingsPopover.js'
import { StoragePill } from './StoragePill.js'
import { SurfaceNotice } from './SurfaceNotice.js'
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

/** The iPad control surface's notice (#98) — read here, so a plug-in re-renders nothing else. */
function SurfaceStatus() {
  return (
    <SurfaceNotice
      notice={useSurface(selectSurfaceNotice)}
      place="header"
      onRequest={surface.send}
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
      className="button code-toggle"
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

/** The mixer view's toggle (#96) — read here, so a view change re-renders this button alone. */
export function MixerToggle() {
  const open = useView(selectMixerOpen)
  return (
    <button
      type="button"
      className="button mixer-toggle"
      aria-pressed={open}
      title={
        open
          ? 'Back to the engine panel'
          : 'The mixer: every strip, the returns, the master section'
      }
      onClick={viewActions.toggleMixer}
    >
      <MixerIcon />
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
          <SurfaceStatus />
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
        <MixerToggle />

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
