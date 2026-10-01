/**
 * The knob's look, and nothing else: a 270° track, the value arc (from zero
 * for bipolar params), a flat body with a pointer, and — on the mod-wheel
 * target — an outer ring, clear of the value arc and drawn in a different
 * shape: a hairline for how far the wheel reaches, a dot for where it is.
 * Pure SVG on a 52-unit grid that scales with --knob-size. Interaction (drag,
 * wheel, keys, role="slider") arrives with the knob ticket (#22), which wraps this.
 */
import { angleFor, arcPath, polar } from '../lib/knob-arc.js'

const C = 26
const TRACK_R = 20
const BODY_R = 15
/** The track's stroke ends at 21.75; the ring starts 3+ units out. */
const MOD_R = 25.5
const MOD_DOT_R = 2

export interface KnobFaceProps {
  /** Value position, 0..1. */
  readonly norm: number
  /** Where the value arc starts, 0..1 (0, or zero's position for a bipolar param). */
  readonly origin?: number
  /** Mod-wheel reach [from, to] and the wheel's position 0..1 — only on the macro target. */
  readonly mod?: { readonly reach: readonly [number, number]; readonly amount: number }
}

export function KnobFace({ norm, origin = 0, mod }: KnobFaceProps) {
  const valueDeg = angleFor(norm)
  const pointerFrom = polar(C, C, 5, valueDeg)
  const pointerTo = polar(C, C, BODY_R - 2.5, valueDeg)
  const modNow = mod ? mod.reach[0] + (mod.reach[1] - mod.reach[0]) * mod.amount : 0
  const modDot = polar(C, C, MOD_R, angleFor(modNow))

  return (
    <svg className="knob-face" viewBox="0 0 52 52" aria-hidden="true">
      <path
        className="knob-track"
        d={arcPath(C, C, TRACK_R, angleFor(0), angleFor(1))}
        fill="none"
      />
      {norm !== origin && (
        <path
          className="knob-value"
          d={arcPath(C, C, TRACK_R, angleFor(origin), valueDeg)}
          fill="none"
        />
      )}
      {mod && (
        <>
          <path
            className="knob-mod-reach"
            d={arcPath(C, C, MOD_R, angleFor(mod.reach[0]), angleFor(mod.reach[1]))}
            fill="none"
          />
          <circle className="knob-mod-now" cx={modDot.x} cy={modDot.y} r={MOD_DOT_R} />
        </>
      )}
      <circle className="knob-body" cx={C} cy={C} r={BODY_R} />
      <path className="knob-sheen" d={arcPath(C, C, BODY_R - 1, -70, 70)} fill="none" />
      <line
        className="knob-pointer"
        x1={pointerFrom.x}
        y1={pointerFrom.y}
        x2={pointerTo.x}
        y2={pointerTo.y}
      />
    </svg>
  )
}
