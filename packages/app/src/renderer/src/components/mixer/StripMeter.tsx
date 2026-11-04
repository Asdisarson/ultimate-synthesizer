/**
 * A strip's stereo meter (#96): its own two tracks under the fader, fed by the
 * master's 20 Hz meter frames (`MeterFrame.strips`, the strip's post-fader
 * signal). It reads the meter store itself with a selector down to its own
 * slot, so a frame re-renders these two bars and nothing else in the row —
 * and nothing at all while SC is off (no frame: the bars sit empty).
 */
import type { ChannelMeter } from '@usyn/sc-core'
import { meterPosition } from '../../lib/meter.js'
import { mirror } from '../../state/app-stores.js'
import { useStore } from '../../state/store.js'

const SIDES = ['L', 'R'] as const

export function StripMeter({ index }: { index: number }) {
  const meter = useStore(
    mirror.meter,
    (frame): ChannelMeter | null => frame?.strips?.[index] ?? null,
  )
  return (
    <span className="strip-meter" aria-hidden="true" data-meter={index}>
      {SIDES.map((side, channel) => {
        const rms = meterPosition(meter?.rms[channel] ?? 0)
        const peak = meterPosition(meter?.peaks[channel] ?? 0)
        return (
          <span className="meter-track" key={side}>
            <span className="meter-cover" style={{ transform: `scaleX(${1 - rms})` }} />
            <span
              className="meter-peak"
              data-on={peak > 0}
              style={{ transform: `translateX(${peak * 100}%)` }}
            />
          </span>
        )
      })}
    </span>
  )
}
