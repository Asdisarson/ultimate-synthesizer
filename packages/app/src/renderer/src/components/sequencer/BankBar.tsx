/**
 * The Sequencer view's top line (#137): the bank of sixteen patterns (a press queues a
 * switch for the bar line while the transport plays, and chooses the pattern while it
 * is stopped; the live and the queued one are marked, empty ones are dimmer), the
 * chain as chips (slot and repeats, add, remove, loop) and the pattern sets' menu.
 */
import { BANK_SIZE, CHAIN_LINKS_MAX, type Chain, MAX_PRESET_NAME } from '@usyn/sc-core/engines'
import { useEffect, useRef, useState } from 'react'
import {
  bankView,
  chainRepeatsBy,
  chainRequest,
  chainWithLink,
  chainWithoutLink,
  loopRequest,
  slotClickRequest,
  slotLetter,
  slotTitle,
} from '../../lib/sequencer-view.js'
import { seqEditor } from '../../state/app-stores.js'
import { handBackFocus, useDismissLayer } from '../use-dismiss-layer.js'
import { keepFocus } from './TrackList.js'
import { useSequencer } from './use-seq.js'

const send = (params: Parameters<typeof seqEditor.request>[0], what: string): void => {
  void seqEditor.request(params, what)
}

function Bank() {
  const seq = useSequencer()
  const slots = bankView(seq)
  return (
    <section className="seq-bank" aria-label="Bank of patterns">
      <span className="seq-cap">Bank</span>
      {slots.map((slot) => (
        <button
          key={slot.slot}
          type="button"
          className="seq-pat"
          data-slot={slot.slot}
          data-state={slot.state}
          data-empty={slot.empty}
          data-chained={slot.chained}
          aria-pressed={slot.state !== 'idle'}
          aria-label={`Pattern ${slot.letter}`}
          title={slotTitle(slot, seq.playing)}
          onMouseDown={keepFocus}
          onClick={() => {
            const request = slotClickRequest(seq, slot.slot)
            if (request) send(request, 'pattern')
          }}
        >
          {slot.letter}
        </button>
      ))}
    </section>
  )
}

function ChainEditor() {
  const seq = useSequencer()
  const chain: Chain = seq.chain ?? { links: [], loop: false }
  const [picked, setPicked] = useState<number | null>(null)
  const at = picked !== null && picked < chain.links.length ? picked : null
  const full = chain.links.length >= CHAIN_LINKS_MAX
  const place = seq.following ? (seq.chainPosition?.link ?? null) : null
  const set = (next: Chain | null) => {
    if (next) send(chainRequest(next), 'chain')
  }
  return (
    <section className="seq-chain" aria-label="Chain">
      <span className="seq-cap">Chain</span>
      <div className="seq-links">
        {chain.links.length === 0 && <span className="seq-hint">empty</span>}
        {chain.links.map((link, index) => (
          <button
            // biome-ignore lint/suspicious/noArrayIndexKey: a chain may name a pattern twice
            key={index}
            type="button"
            className="seq-link"
            data-link={index}
            data-picked={index === at}
            data-now={index === place}
            aria-pressed={index === at}
            title={`Pattern ${slotLetter(link.pattern)}, ${link.repeats} ${link.repeats === 1 ? 'time' : 'times'}: press to edit this link`}
            onMouseDown={keepFocus}
            onClick={() => setPicked(index === at ? null : index)}
          >
            {slotLetter(link.pattern)}
            <small>×{link.repeats}</small>
          </button>
        ))}
      </div>
      <div className="seq-chain-ctl">
        {at !== null && (
          <>
            <button
              type="button"
              className="seq-mini-btn"
              aria-label="Fewer repeats"
              onMouseDown={keepFocus}
              onClick={() => set(chainRepeatsBy(chain, at, -1))}
            >
              −
            </button>
            <button
              type="button"
              className="seq-mini-btn"
              aria-label="More repeats"
              onMouseDown={keepFocus}
              onClick={() => set(chainRepeatsBy(chain, at, 1))}
            >
              +
            </button>
            <button
              type="button"
              className="seq-mini-btn"
              aria-label="Remove the link"
              title="Take this link out of the chain"
              onMouseDown={keepFocus}
              onClick={() => {
                set(chainWithoutLink(chain, at))
                setPicked(null)
              }}
            >
              ×
            </button>
          </>
        )}
        <label
          className="seq-select seq-chain-add"
          title={
            full
              ? `The chain is full: ${CHAIN_LINKS_MAX} links`
              : 'Add a pattern to the end of the chain'
          }
        >
          <span className="visually-hidden">Add a pattern to the chain</span>
          <select
            value=""
            disabled={full}
            onChange={(event) => {
              const slot = Number(event.currentTarget.value)
              event.currentTarget.blur()
              if (Number.isInteger(slot)) set(chainWithLink(chain, slot))
            }}
          >
            <option value="">+ Add…</option>
            {Array.from({ length: BANK_SIZE }, (_, slot) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the slot is the bank's own fixed index
              <option key={slot} value={slot}>
                {slotLetter(slot)}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="seq-loop"
          aria-pressed={chain.loop}
          title="At the end of the chain: back to the first link (on), or stop (off)"
          onMouseDown={keepFocus}
          onClick={() => send(loopRequest(!chain.loop), 'chain')}
        >
          Loop
        </button>
      </div>
    </section>
  )
}

/** The pattern sets: save the bank under a name, load or delete a saved one. */
function SetsMenu() {
  const { sets = [] } = useSequencer()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const button = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const close = () => {
    handBackFocus(panel.current, button.current)
    setOpen(false)
  }
  useDismissLayer(open, close)
  // A press outside the menu (and its button) closes it; focus stays where the press put it.
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && (panel.current?.contains(target) || button.current?.contains(target))) return
      setOpen(false)
    }
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  }, [open])
  const trimmed = name.trim()
  return (
    <div className="seq-sets">
      <button
        ref={button}
        type="button"
        className="button seq-sets-button"
        aria-expanded={open}
        aria-haspopup="true"
        title="Pattern sets: a saved copy of the whole bank"
        onMouseDown={keepFocus}
        onClick={() => (open ? close() : setOpen(true))}
      >
        Sets
      </button>
      {open && (
        <div ref={panel} className="seq-sets-panel" role="dialog" aria-label="Pattern sets">
          <form
            className="seq-sets-save"
            onSubmit={(event) => {
              event.preventDefault()
              if (!trimmed) return
              send({ set: { save: trimmed } }, 'pattern set')
              setName('')
            }}
          >
            <input
              type="text"
              aria-label="Name for the pattern set"
              placeholder="Save the bank as…"
              maxLength={MAX_PRESET_NAME}
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
            />
            <button type="submit" className="button" disabled={!trimmed}>
              Save
            </button>
          </form>
          {sets.length === 0 ? (
            <p className="seq-hint">No sets saved yet.</p>
          ) : (
            <ul className="seq-sets-list">
              {sets.map((entry) => (
                <li key={entry} data-set={entry}>
                  <span title={entry}>{entry}</span>
                  <button
                    type="button"
                    className="button"
                    title="Replace the bank with this set"
                    onMouseDown={keepFocus}
                    onClick={() => {
                      send({ set: { load: entry } }, 'pattern set')
                      close()
                    }}
                  >
                    Load
                  </button>
                  <button
                    type="button"
                    className="button button-quiet"
                    aria-label={`Delete the set ${entry}`}
                    onMouseDown={keepFocus}
                    onClick={() => send({ set: { delete: entry } }, 'pattern set')}
                  >
                    Delete
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

export function BankBar() {
  return (
    <div className="seq-top">
      <h2>Sequencer</h2>
      <Bank />
      <ChainEditor />
      <SetsMenu />
    </div>
  )
}
