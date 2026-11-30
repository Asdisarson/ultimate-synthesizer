/**
 * The mixer view (#96): in the panel area in place of the engine panel, with
 * a Mix tab (the strips, the returns, the master section), a Buses tab (the
 * returns' and the master's insert chains, #190) and a Modulation tab (the
 * sources and their assignments), and the macro bank under all three.
 * Musical typing still plays the rail's engine while it is up. Escape stops
 * a strip, insert or macro knob waiting for a controller (#93), as the engine
 * panel does for its own knobs.
 */

import { isSurface } from '../../lib/surface-mode.js'
import { mixActions, useInstrument, useView, viewActions } from '../../state/app-stores.js'
import { selectMidiLearn } from '../../state/instrument.js'
import { type MixerTab, selectMixerTab } from '../../state/view.js'
import { useRenderCount } from '../../use-render-count.js'
import { useDismissLayer } from '../use-dismiss-layer.js'
import { BusTab } from './BusTab.js'
import { MacroBank } from './MacroBank.js'
import { MixTable } from './MixTable.js'
import { ModTab } from './ModTab.js'

const TABS: readonly { readonly id: MixerTab; readonly label: string }[] = [
  { id: 'mix', label: 'Mix' },
  { id: 'bus', label: 'Buses' },
  { id: 'mod', label: 'Modulation' },
]

export function MixerView() {
  useRenderCount('mixer')
  const tab = useView(selectMixerTab)
  const waiting = useInstrument(selectMidiLearn)?.learning
  // MIDI learn is the Mac's (#110): an Escape on the surface never sends the command.
  useDismissLayer(
    !isSurface() && waiting !== null && waiting !== undefined && waiting.kind !== 'param',
    () => mixActions.learn({ op: 'learn', target: null }),
  )
  return (
    <section className="mixer" aria-label="Mixer" data-tab={tab}>
      <header className="mixer-head">
        <h2>Mixer</h2>
        {/* biome-ignore lint/a11y/useSemanticElements: a fieldset can't take the segmented look */}
        <div className="segmented mixer-tabs" role="group" aria-label="Mixer tab">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              className="segment"
              data-tab={item.id}
              data-selected={item.id === tab}
              aria-pressed={item.id === tab}
              onClick={() => viewActions.showTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </header>
      {tab === 'mix' ? <MixTable /> : tab === 'bus' ? <BusTab /> : <ModTab />}
      <MacroBank />
    </section>
  )
}
