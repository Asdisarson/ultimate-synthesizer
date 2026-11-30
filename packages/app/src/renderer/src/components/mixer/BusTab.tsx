/**
 * The Buses tab (#190): the insert chains that are not an engine's. One row
 * each for the reverb, the delay and the drive return (the chain runs on what
 * the strips sent, before the return) and for the master (on the whole mix,
 * before the master section): four slot chips, and the slot's editor under
 * the row, as on a strip. They are the mix's, never a preset's. A tab of its
 * own, because the Mix tab's return and master rows have no room for chips.
 */
import { BUS_CHAINS, type BusChainId } from '@usyn/sc-core/engines'
import { useState } from 'react'
import { BUS_CHAIN_LABELS } from '../../lib/mixer-view.js'
import { useInstrument } from '../../state/app-stores.js'
import { selectMix } from '../../state/instrument.js'
import { InsertEditor } from './InsertEditor.js'
import { SlotChip } from './SlotChip.js'

const WHERE: Readonly<Record<BusChainId, string>> = {
  reverb: 'On what the strips send the reverb, before it',
  delay: 'On what the strips send the delay, before it',
  drive: 'On what the strips send the drive return, before it',
  master: 'On the whole mix, before the master section',
}

export function BusTab() {
  const mix = useInstrument(selectMix)
  const [open, setOpen] = useState<{ chain: BusChainId; slot: number } | null>(null)
  return (
    <div className="bus-tab">
      {BUS_CHAINS.map((chain) => (
        <div key={chain} className="bus-chain" data-chain={chain}>
          <div className="bus-row">
            <span className="mixer-name">{BUS_CHAIN_LABELS[chain]}</span>
            <span className="mixer-chips">
              {mix.inserts[chain].map((insert, slot) => (
                <SlotChip
                  // biome-ignore lint/suspicious/noArrayIndexKey: the slots are fixed positions
                  key={slot}
                  slot={slot}
                  insert={insert}
                  open={open?.chain === chain && open.slot === slot}
                  onToggle={() =>
                    setOpen((current) =>
                      current?.chain === chain && current.slot === slot ? null : { chain, slot },
                    )
                  }
                />
              ))}
            </span>
            <span className="bus-where">{WHERE[chain]}</span>
          </div>
          {open?.chain === chain && (
            <div className="mixer-expand">
              <InsertEditor
                engine={chain}
                slot={open.slot}
                insert={mix.inserts[chain][open.slot] ?? null}
                onClose={() => setOpen(null)}
                onMoved={(slot) => setOpen({ chain, slot })}
              />
            </div>
          )}
        </div>
      ))}
    </div>
  )
}
