import type { SeqParams } from '@usyn/sc-core/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'
import { StopIcon } from '../components/icons.js'
import { handBackFocus, useDismissLayer } from '../components/use-dismiss-layer.js'
import { useInstrument } from '../state/app-stores.js'
import { selectApp } from '../state/instrument.js'
import { usyn } from '../usyn-client.js'
import {
  bankSummary,
  muteRequest,
  mutesSummary,
  muteViews,
  PLAY_LABELS,
  PLAY_REQUEST,
  playState,
  type SeqView,
  STOP_REQUEST,
  slotRequest,
  slotViews,
} from './seq-view.js'

type Tray = 'bank' | 'mutes'

function send(request: SeqParams): void {
  usyn.seq(request).catch((err: unknown) => {
    console.error(`[usyn] sequencer: ${err instanceof Error ? err.message : err}`)
  })
}

function PlayIcon() {
  return (
    <svg className="icon" width={16} height={16} viewBox="0 0 20 20" aria-hidden="true">
      <path d="M6 4 L16 10 L6 16 Z" fill="currentColor" />
    </svg>
  )
}

/**
 * The sequencer's transport on the iPad (#138): a 52 px row above the
 * performance strip with Play, Stop, and two pills that open a tray, the bank
 * (sixteen slots, to queue a pattern) and the track mutes. It reads and sends
 * only what a surface may (`seq` with a transport or mutes part): no step, no
 * chain, no record, no Keep. The tray floats over the page as the strip's
 * panels do, so the parameter controls keep their room; Esc or a press outside
 * closes it. A count-in shows on the play control.
 */
export function SurfaceTransport() {
  const seq = useInstrument((state) => state.sequencer) as SeqView
  const booted = useInstrument(selectApp).booted
  const [open, setOpen] = useState<Tray | null>(null)
  const row = useRef<HTMLElement>(null)
  const tray = useRef<HTMLDivElement>(null)
  const pills = useRef<Partial<Record<Tray, HTMLButtonElement | null>>>({})

  const openNow = useRef<Tray | null>(null)
  openNow.current = open
  const close = useCallback(() => {
    const current = openNow.current
    if (current) handBackFocus(tray.current, pills.current[current] ?? null)
    setOpen(null)
  }, [])
  useDismissLayer(open !== null, close)

  useEffect(() => {
    if (!open) return
    const onPointer = (event: PointerEvent) => {
      if (!row.current?.contains(event.target as Node)) close()
    }
    window.addEventListener('pointerdown', onPointer)
    return () => window.removeEventListener('pointerdown', onPointer)
  }, [open, close])

  const state = playState(seq)
  const toggle = (which: Tray) => (open === which ? close() : setOpen(which))
  const pill = (which: Tray, label: string, value: string) => (
    <button
      ref={(node) => {
        pills.current[which] = node
      }}
      type="button"
      className="ps-pill"
      data-tray={which}
      aria-expanded={open === which}
      aria-controls={open === which ? `surface-seq-${which}` : undefined}
      onClick={() => toggle(which)}
    >
      <span className="ps-label">{label}</span>
      <span className="ps-value">{value}</span>
    </button>
  )

  return (
    <section ref={row} className="surface-seq" aria-label="Sequencer" data-state={state}>
      <button
        type="button"
        className="button surface-seq-play"
        aria-pressed={state !== 'stopped'}
        disabled={!booted}
        onClick={() => {
          // Playing already: nothing to start (Stop is its own control).
          if (state === 'stopped') send(PLAY_REQUEST)
        }}
      >
        <PlayIcon />
        {PLAY_LABELS[state]}
      </button>
      <button
        type="button"
        className="button surface-seq-stop"
        disabled={state === 'stopped'}
        onClick={() => send(STOP_REQUEST)}
      >
        <StopIcon />
        Stop
      </button>
      <div className="surface-seq-pills">
        {pill('bank', 'Pattern', bankSummary(seq))}
        {pill('mutes', 'Track mutes', mutesSummary(seq))}
      </div>
      {open === 'bank' && (
        <div ref={tray} id="surface-seq-bank" className="surface-seq-tray" data-tray="bank">
          <h2 className="ps-panel-title">Pattern</h2>
          <div className="surface-seq-slots">
            {slotViews(seq).map((slot) => (
              <button
                key={slot.slot}
                type="button"
                className="surface-seq-slot"
                data-live={slot.live}
                data-queued={slot.queued}
                data-empty={slot.empty}
                aria-label={slot.name}
                aria-pressed={slot.live || slot.queued}
                onClick={() => send(slotRequest(seq, slot.slot))}
              >
                {slot.label}
              </button>
            ))}
          </div>
          <p className="surface-seq-hint">
            {state === 'stopped'
              ? 'Tap a pattern to choose it.'
              : 'Tap a pattern to queue it for the bar line. Tap the queued one again to cancel.'}
          </p>
        </div>
      )}
      {open === 'mutes' && (
        <div ref={tray} id="surface-seq-mutes" className="surface-seq-tray" data-tray="mutes">
          <h2 className="ps-panel-title">Track mutes (steps only)</h2>
          <div className="surface-seq-mutes">
            {muteViews(seq).map((mute) => (
              <button
                key={mute.engine}
                type="button"
                className="surface-seq-mute"
                data-muted={mute.muted}
                aria-label={mute.name}
                aria-pressed={mute.muted}
                onClick={() => send(muteRequest(seq, mute.engine))}
              >
                {mute.label}
              </button>
            ))}
          </div>
          <p className="surface-seq-hint">
            Silences a track's steps only. Live keys, the arp and the mixer's mutes are not touched.
          </p>
        </div>
      )}
    </section>
  )
}
