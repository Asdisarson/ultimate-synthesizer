/**
 * The engine panel's one-line effects row (#96): the engine's four insert
 * slots as chips, its sends as a readout, and a way to the mixer — folded
 * into the mod-wheel row's line, so it costs the panel no height. A chip
 * opens its slot's editor as a popover over the row (Escape or a press
 * outside closes it); Escape also stops one of this engine's insert knobs
 * waiting for a controller.
 */
import type { EngineId } from '@usyn/sc-core/engines'
import { useCallback, useRef, useState } from 'react'
import { sendsSummary } from '../../lib/mixer-view.js'
import { isSurface } from '../../lib/surface-mode.js'
import { mixActions, useInstrument, viewActions } from '../../state/app-stores.js'
import { selectMidiLearn, selectMix } from '../../state/instrument.js'
import { ChevronIcon } from '../icons.js'
import { handBackFocus, useDismissLayer } from '../use-dismiss-layer.js'
import { InsertEditor } from './InsertEditor.js'
import { SlotChip } from './SlotChip.js'

export function EffectsRow({ engine }: { engine: EngineId }) {
  const mix = useInstrument(selectMix)
  const waiting = useInstrument(selectMidiLearn)?.learning
  const [open, setOpen] = useState<number | null>(null)
  const row = useRef<HTMLElement>(null)
  const close = useCallback(() => {
    handBackFocus(
      row.current,
      row.current?.querySelector('.slot-chip[aria-expanded="true"]') ?? null,
    )
    setOpen(null)
  }, [])
  // MIDI learn is the Mac's (#110): an Escape on the surface never sends the command.
  useDismissLayer(!isSurface() && waiting?.kind === 'insert' && waiting.engine === engine, () =>
    mixActions.learn({ op: 'learn', target: null }),
  )
  const strip = mix.strips[engine]
  return (
    <section ref={row} className="effects-row" aria-label="Effects">
      <span className="effects-caption">Effects</span>
      <span className="effects-chips">
        {mix.inserts[engine].map((insert, slot) => (
          <SlotChip
            // biome-ignore lint/suspicious/noArrayIndexKey: the slots are fixed positions
            key={slot}
            slot={slot}
            insert={insert}
            open={open === slot}
            onToggle={() => setOpen((current) => (current === slot ? null : slot))}
          />
        ))}
      </span>
      <span
        className="effects-sends"
        title="The strip's sends to the reverb, the delay and the drive returns"
      >
        {sendsSummary(strip)}
      </span>
      <button
        type="button"
        className="button button-quiet effects-mixer"
        title="Open the mixer: every strip, the returns and the master section"
        onClick={() => viewActions.openMixer('mix')}
      >
        Mixer
        <ChevronIcon />
      </button>
      {open !== null && (
        <InsertEditor
          engine={engine}
          slot={open}
          insert={mix.inserts[engine][open] ?? null}
          onClose={close}
          onMoved={setOpen}
          floating
        />
      )}
    </section>
  )
}
