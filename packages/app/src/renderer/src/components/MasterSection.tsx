/**
 * Header master section: the output fader (wired to sc:setVolume, −90…+6 dB,
 * live while SC is off — main sets the level on every boot) and the
 * L/R peak meters fed by live meter frames. Meters move by transform only, and
 * read the meter store themselves: a 20 Hz frame re-renders the bars, nothing else.
 */
import type { CSSProperties } from 'react'
import { faderFill, formatDb, MASTER_MAX_DB, MASTER_MIN_DB, meterPosition } from '../lib/meter.js'
import { useMeterFrame } from '../state/app-stores.js'
import { useRenderCount } from '../use-render-count.js'

export function MasterSection({ db, onChange }: { db: number; onChange: (db: number) => void }) {
  return (
    <div className="master">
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

function MeterBars() {
  const meter = useMeterFrame()
  useRenderCount('meters')
  return (
    <div className="meters" aria-hidden="true">
      {(['L', 'R'] as const).map((side, channel) => {
        const rms = meterPosition(meter?.rms[channel] ?? 0)
        const peak = meterPosition(meter?.peaks[channel] ?? 0)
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
