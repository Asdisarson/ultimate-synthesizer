/**
 * The mod-wheel macro: what the wheel moves on this engine, and where the
 * wheel is. The wheel never turns the knob — its reach shows as the ring
 * around the target knob instead.
 */
import type { EngineDef } from '@usyn/sc-core/engines'
import { ModWheelIcon } from './icons.js'

export function MacroRow({ engine, amount }: { engine: EngineDef; amount: number }) {
  const percent = Math.round(Math.min(1, Math.max(0, amount)) * 100)
  return (
    <section className="macro-row" aria-label="Mod wheel">
      <span className="macro-name">
        <ModWheelIcon />
        Mod wheel
      </span>
      <span className="macro-target">{engine.macro.label}</span>
      <span className="macro-meter" aria-hidden="true">
        <span className="macro-fill" style={{ transform: `scaleX(${percent / 100})` }} />
      </span>
      <span className="macro-value">{percent}%</span>
    </section>
  )
}
