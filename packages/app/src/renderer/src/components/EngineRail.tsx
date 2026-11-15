import type { EngineDef, EngineId } from '@usyn/sc-core/engines'
import { surface, useInstrument, useSurface } from '../state/app-stores.js'
import { ringingEnginesSelector } from '../state/instrument.js'
import { selectSurfaceNotice } from '../state/surface-status.js'
import { EngineGlyph } from './icons.js'
import { SurfaceNotice } from './SurfaceNotice.js'

/** The window has one rail: one memoized selector for it. */
const selectRinging = ringingEnginesSelector()

/**
 * How the iPad control surface stands (#98), at the rail's foot: read here, so
 * a change re-renders nothing else. Nothing on the surface page itself.
 */
function RailSurfaceStatus() {
  return (
    <SurfaceNotice notice={useSurface(selectSurfaceNotice)} place="rail" onRequest={surface.send} />
  )
}

/**
 * The seven engines in catalog order; one is active (none while the mixer
 * view is up, #96), and a dot marks any other with notes still sounding —
 * held, or ringing out after a switch. The rail reads the voices itself, so
 * a voice change re-renders it alone.
 */
export function EngineRail({
  engines,
  active,
  onSelect,
}: {
  engines: readonly EngineDef[]
  active: EngineId | null
  onSelect: (id: EngineId) => void
}) {
  const ringing = useInstrument(selectRinging)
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
      <RailSurfaceStatus />
    </nav>
  )
}
