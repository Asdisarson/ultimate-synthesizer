/**
 * Header master section: the output fader (wired to sc:setVolume) and the
 * L/R peak meters fed by live meter frames. Meters move by transform only.
 */
import type { CSSProperties } from 'react'
import { formatDb, meterPosition } from '../lib/meter.js'
import type { MeterFrame } from '../usyn-client.js'

export function MasterSection({
  db,
  disabled,
  meter,
  onChange,
}: {
  db: number
  disabled: boolean
  meter: MeterFrame | null
  onChange: (db: number) => void
}) {
  return (
    <div className="master">
      <label className="master-label" htmlFor="master-volume">
        Master
      </label>
      <input
        id="master-volume"
        className="fader"
        type="range"
        min={-60}
        max={6}
        step={0.5}
        value={db}
        aria-valuetext={formatDb(db)}
        disabled={disabled}
        style={{ '--fill': `${((db + 60) / 66) * 100}%` } as CSSProperties}
        onChange={(event) => onChange(Number(event.target.value))}
      />
      <span className="master-value">{formatDb(db)}</span>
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
    </div>
  )
}
