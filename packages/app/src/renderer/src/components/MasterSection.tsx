/**
 * Header master section: the output fader (wired to sc:setVolume, −90…+6 dB,
 * live while SC is off — main sets the level on every boot) and the
 * L/R peak meters fed by live meter frames. Meters move by transform only, and
 * read the meter store themselves: a 20 Hz frame re-renders the bars, nothing else.
 * On the control surface (#110) the fader is the finger's own (a relative drag,
 * a double-tap to 0 dB; surface/TouchFader.tsx) and holds its value over main's
 * until the finger lets go and every send has answered, as the mixer's do.
 */

import { limiterWork } from '@usyn/sc-core/engines'
import { type CSSProperties, useRef, useState } from 'react'
import { LEVEL_FADER } from '../lib/fader-input.js'
import {
  faderFill,
  formatDb,
  heldPeak,
  LIMIT_HOLD_MS,
  MASTER_MAX_DB,
  MASTER_MIN_DB,
  meterPosition,
  type PeakHold,
} from '../lib/meter.js'
import { isSurface } from '../lib/surface-mode.js'
import { useMeterFrame } from '../state/app-stores.js'
import { useK2Touch } from '../state/k2-store.js'
import { TouchFader } from '../surface/TouchFader.js'
import { useRenderCount } from '../use-render-count.js'

/** What setting the level returns: the surface waits for its answer before main's value shows again. */
type SetLevel = (db: number) => unknown

export function MasterSection({ db, onChange }: { db: number; onChange: SetLevel }) {
  // The K2's master fader lights the Mac's section while it is turned (the surface's store is idle).
  const k2Touch = useK2Touch('volume')
  return isSurface() ? (
    <SurfaceMaster db={db} onChange={onChange} />
  ) : (
    <div className="master" data-k2-touch={k2Touch}>
      <label className="master-label" htmlFor="master-volume">
        Master
      </label>
      <input
        id="master-volume"
        className="fader"
        type="range"
        min={MASTER_MIN_DB}
        max={MASTER_MAX_DB}
        step={0.5}
        value={db}
        aria-valuetext={formatDb(db)}
        style={{ '--fill': `${faderFill(db) * 100}%` } as CSSProperties}
        onChange={(event) => onChange(Number(event.target.value))}
      />
      <span className="master-value">{formatDb(db)}</span>
      <MeterBars />
    </div>
  )
}

/**
 * The surface's master: the value a finger holds, over main's. It goes once
 * the finger has let go and every send of the drag has answered — a change
 * from the Mac meanwhile is ignored, and the last move from anywhere stands.
 */
function SurfaceMaster({ db, onChange }: { db: number; onChange: SetLevel }) {
  const [local, setLocal] = useState<number | null>(null)
  const hold = useRef({ held: false, inFlight: 0 })
  const settle = () => {
    if (!hold.current.held && hold.current.inFlight === 0) setLocal(null)
  }
  const shown = local ?? db
  return (
    <div className="master">
      <span className="master-label" id="master-volume-label">
        Master
      </span>
      <TouchFader
        range={LEVEL_FADER}
        value={shown}
        defaultValue={0}
        label="Master"
        valueText={formatDb(shown)}
        className="master-fader"
        onChange={(next, held) => {
          hold.current.held = held
          hold.current.inFlight += 1
          setLocal(next)
          const done = () => {
            hold.current.inFlight -= 1
            settle()
          }
          Promise.resolve(onChange(next)).then(done, done)
        }}
        onRelease={() => {
          hold.current.held = false
          settle()
        }}
      />
      <span className="master-value">{formatDb(shown)}</span>
      <MeterBars />
    </div>
  )
}

/**
 * The output's two meters. Each peak tick holds its highest reading for a
 * moment (#209), and the pair is marked — an outline, lit for LIMIT_HOLD_MS
 * after the last such frame — while the master's limiter is holding the mix
 * down: what would have clipped. Re-rendered by the meter frames alone, so the
 * holds need no timer: with no frame (SC off) nothing is held.
 */
function MeterBars() {
  const meter = useMeterFrame()
  useRenderCount('meters')
  const holds = useRef<[PeakHold, PeakHold]>([
    { value: 0, at: 0 },
    { value: 0, at: 0 },
  ])
  const limitedAt = useRef(Number.NEGATIVE_INFINITY)
  const now = performance.now()
  if (limiterWork(meter, 0).limiting) limitedAt.current = now
  const limiting = meter !== null && now - limitedAt.current <= LIMIT_HOLD_MS
  return (
    <div
      className="meters"
      data-limit={limiting}
      title={limiting ? 'The master limiter is holding the mix down' : undefined}
      aria-hidden="true"
    >
      {(['L', 'R'] as const).map((side, channel) => {
        const rms = meterPosition(meter?.rms[channel] ?? 0)
        const peak = meter
          ? heldPeak(
              holds.current[channel] as PeakHold,
              meterPosition(meter.peaks[channel] ?? 0),
              now,
            )
          : 0
        return (
          <div className="meter" key={side}>
            <span className="meter-side">{side}</span>
            <span className="meter-track">
              <span className="meter-cover" style={{ transform: `scaleX(${1 - rms})` }} />
              <span
                className="meter-peak"
                data-on={peak > 0}
                style={{ transform: `translateX(${peak * 100}%)` }}
              />
            </span>
          </div>
        )
      })}
    </div>
  )
}
