import type { EngineDef, EngineId } from '@usyn/sc-core/engines'
import { EngineGlyph } from './icons.js'

/** The seven engines in catalog order; one is active, and a dot marks any still ringing out. */
export function EngineRail({
  engines,
  active,
  ringing,
  onSelect,
}: {
  engines: readonly EngineDef[]
  active: EngineId
  ringing: readonly EngineId[]
  onSelect: (id: EngineId) => void
}) {
  return (
    <nav className="rail" aria-label="Engines">
      <h2 className="rail-heading">Engines</h2>
      <ul className="rail-list">
        {engines.map((engine) => {
          const isActive = engine.id === active
          const isRinging = !isActive && ringing.includes(engine.id)
          return (
            <li key={engine.id}>
              <button
                type="button"
                className="rail-item"
                aria-current={isActive ? 'true' : undefined}
                onClick={() => onSelect(engine.id)}
              >
                <EngineGlyph engine={engine.id} />
                <span className="rail-label">{engine.label}</span>
                {isRinging && (
                  <span className="ringing-dot" title="Still ringing">
                    <span className="visually-hidden">still ringing</span>
                  </span>
                )}
              </button>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}
