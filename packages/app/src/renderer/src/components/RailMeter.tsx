/**
 * An engine's level on the rail (#207): one thin bar under its name, the
 * louder side of its strip's post-fader meter (`MeterFrame.strips`, the
 * engine's rail index), so the rail says which engines sound and how loud
 * without the Mixer. It reads the meter store itself, down to its own slot: a
 * frame re-renders this bar and nothing else on the rail, and nothing at all
 * while SC is off or where no meters come (the surface).
 */
import { meterPosition } from '../lib/meter.js'
import { mirror } from '../state/app-stores.js'
import { useStore } from '../state/store.js'

export function RailMeter({ index }: { index: number }) {
  const level = useStore(mirror.meter, (frame): number => {
    const meter = frame?.strips?.[index]
    return meter ? meterPosition(Math.max(meter.rms[0] ?? 0, meter.rms[1] ?? 0)) : 0
  })
  return (
    <span className="rail-meter" aria-hidden="true" data-on={level > 0}>
      <span className="rail-meter-fill" style={{ transform: `scaleX(${level})` }} />
    </span>
  )
}
