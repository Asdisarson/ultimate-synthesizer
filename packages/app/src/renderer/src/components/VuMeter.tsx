import type { MeterFrame } from '../usyn-client.js'

function toPercent(linear: number): number {
  if (linear <= 0) return 0
  const db = 20 * Math.log10(linear)
  return Math.max(0, Math.min(100, ((db + 60) / 66) * 100)) // -60 dB..+6 dB scale
}

export function VuMeter({ meter, channels }: { meter: MeterFrame | null; channels: number }) {
  const labels = ['L', 'R', '3', '4', '5', '6', '7', '8']
  return (
    <div className="vu-meter">
      {Array.from({ length: channels }, (_, channel) => {
        const peak = meter?.peaks[channel] ?? 0
        const rms = meter?.rms[channel] ?? 0
        return (
          <div className="vu-channel" key={labels[channel] ?? channel}>
            <span className="vu-label">{labels[channel] ?? channel + 1}</span>
            <div className="vu-track">
              <div className="vu-rms" style={{ width: `${toPercent(rms)}%` }} />
              <div className="vu-peak" style={{ left: `${toPercent(peak)}%` }} />
            </div>
          </div>
        )
      })}
    </div>
  )
}
