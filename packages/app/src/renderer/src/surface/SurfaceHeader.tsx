import { MixerToggle } from '../components/Header.js'
import { LogoMark, StopIcon } from '../components/icons.js'
import { MasterSection } from '../components/MasterSection.js'
import { StoragePill } from '../components/StoragePill.js'
import { useInstrument } from '../state/app-stores.js'
import { selectApp, selectStorage } from '../state/instrument.js'
import { usyn } from '../usyn-client.js'

/**
 * The surface's header (#101): the mark, Stop all, the mixer toggle and the
 * master level. Boot/Quit, Code, Settings, the session pill and the SR/CPU
 * readouts are the Mac's; when SuperCollider is off the header says where to
 * start it, since the iPad can't.
 */
export function SurfaceHeader() {
  const uiState = useInstrument(selectApp)
  const storage = useInstrument(selectStorage)
  return (
    <header className="header">
      <div className="header-start">
        <span className="wordmark">
          <LogoMark />
        </span>
        {uiState.booted ? null : (
          <span className="surface-sc-off" role="status">
            {uiState.sessionState === 'booting'
              ? 'SuperCollider is starting on the Mac…'
              : 'No sound yet: boot SuperCollider on the Mac.'}
          </span>
        )}
        <StoragePill storage={storage} />
      </div>
      <div className="header-end">
        <button
          type="button"
          className="button button-danger"
          onClick={() =>
            void usyn.stopAll().catch((err: unknown) => {
              console.error(
                `[usyn] could not stop all: ${err instanceof Error ? err.message : err}`,
              )
            })
          }
          disabled={!uiState.booted}
        >
          <StopIcon />
          Stop all
        </button>
        <MixerToggle />
        <span className="header-divider" aria-hidden="true" />
        <MasterSection
          db={uiState.masterVolumeDb}
          onChange={(db) =>
            usyn.setVolume(db).catch((err: unknown) => {
              console.error(
                `[usyn] could not set the volume: ${err instanceof Error ? err.message : err}`,
              )
            })
          }
        />
      </div>
    </header>
  )
}
