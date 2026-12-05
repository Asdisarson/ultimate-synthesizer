/**
 * The slider's look, and nothing else: the knob's face laid flat for the
 * sliders view. A track, the value's fill (from zero for bipolar params), a
 * thumb, and — on a modulated param — a hairline over the track for how far
 * the source reaches and a dot for where it is, as the knob's outer ring.
 * Knob.tsx wraps it with the interaction, as it does KnobFace.
 */
import type { CSSProperties } from 'react'
import type { KnobFaceProps } from './KnobFace.js'

const percent = (norm: number) => `${Math.min(1, Math.max(0, norm)) * 100}%`

export function SliderFace({ norm, origin = 0, mod }: KnobFaceProps) {
  const modNow = mod ? mod.reach[0] + (mod.reach[1] - mod.reach[0]) * mod.amount : 0
  return (
    <span className="slider-face" aria-hidden="true">
      <span className="slider-track" />
      {norm !== origin && (
        <span
          className="slider-value"
          style={{ left: percent(Math.min(norm, origin)), width: percent(Math.abs(norm - origin)) }}
        />
      )}
      {mod && (
        <>
          <span
            className="slider-mod-reach"
            style={{
              left: percent(Math.min(...mod.reach)),
              width: percent(Math.abs(mod.reach[1] - mod.reach[0])),
            }}
          />
          <span className="slider-mod-now" style={{ left: percent(modNow) }} />
        </>
      )}
      <span className="slider-thumb" style={{ '--at': percent(norm) } as CSSProperties} />
    </span>
  )
}
