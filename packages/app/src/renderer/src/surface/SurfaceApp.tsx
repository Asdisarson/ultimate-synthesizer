import { ENGINES, type EngineId, getEngine } from '@usyn/sc-core/engines'
import { useCallback } from 'react'
import { EnginePanel } from '../components/EnginePanel.js'
import { EngineRail } from '../components/EngineRail.js'
import { MixerView } from '../components/mixer/MixerView.js'
import { PerformStrip } from '../components/PerformStrip.js'
import { useInstrument, useView, viewActions } from '../state/app-stores.js'
import { selectActiveEngine } from '../state/instrument.js'
import { selectMixerOpen } from '../state/view.js'
import { usyn } from '../usyn-client.js'
import { SurfaceHeader } from './SurfaceHeader.js'
import { SurfaceTransport } from './SurfaceTransport.js'

/**
 * The instrument on the iPad (#98, #101): the Mac window's own rail, panel,
 * mixer and performance strip, and nothing that is the Mac's alone. No
 * keyboard strip (the iPad plays no notes), no Code drawer, no output display,
 * no musical typing and no Web MIDI.
 */
export function SurfaceApp() {
  const engineId = useInstrument(selectActiveEngine)
  const mixerOpen = useView(selectMixerOpen)
  const selectEngine = useCallback((engine: EngineId) => {
    viewActions.showEngine()
    usyn.engine({ op: 'select', engine }).catch((err: unknown) => {
      console.error(
        `[usyn] could not select ${engine}: ${err instanceof Error ? err.message : err}`,
      )
    })
  }, [])
  return (
    <div className="app">
      <SurfaceHeader />
      <div className="workspace">
        <EngineRail
          engines={ENGINES}
          active={mixerOpen ? null : engineId}
          onSelect={selectEngine}
          mixerOpen={mixerOpen}
          onMixer={viewActions.toggleMixer}
        />
        <main className="panel-area">
          {mixerOpen ? <MixerView /> : <EnginePanel key={engineId} engine={getEngine(engineId)} />}
        </main>
      </div>
      <SurfaceTransport />
      <PerformStrip />
    </div>
  )
}
