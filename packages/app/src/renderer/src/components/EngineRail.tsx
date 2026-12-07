import type { EngineDef, EngineId } from '@usyn/sc-core/engines'
import { surface, useInstrument, useSurface } from '../state/app-stores.js'
import { ringingEnginesSelector, voiceCountsSelector } from '../state/instrument.js'
import { selectSurfaceNotice } from '../state/surface-status.js'
import {
  BenchIcon,
  ChevronIcon,
  EngineGlyph,
  MixerIcon,
  ScopeIcon,
  SequencerIcon,
} from './icons.js'
import { RailMeter } from './RailMeter.js'
import { SurfaceNotice } from './SurfaceNotice.js'

/** The window has one rail: one memoized selector for it. */
const selectRinging = ringingEnginesSelector()
const selectVoiceCounts = voiceCountsSelector()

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
 * The engines in catalog order, a divider, then the mixer, the Sequencer (#137), the Scope view and the Bench. One engine
 * is active (none while the mixer or the Scope view is up, #96), and a dot
 * marks any other with notes still sounding — held, or ringing out after a
 * switch. The Mixer and Scope items swap the panel for their view and back; an
 * engine picked while one is up brings that engine's panel. The Scope item
 * shows only where `onScope` is given (the Mac's window, never the surface).
 * Each engine carries its voice count while it sounds and a thin level meter
 * under its name (#207). The rail reads the voices itself, so a voice change
 * re-renders it alone, and each meter reads its own slot of the meter frames.
 */
export function EngineRail({
  engines,
  active,
  onSelect,
  mixerOpen,
  onMixer,
  scopeOpen = false,
  benchOpen = false,
  onBench,
  sequencerOpen = false,
  onSequencer,
  onScope,
  narrow = false,
  onNarrow,
}: {
  engines: readonly EngineDef[]
  active: EngineId | null
  onSelect: (id: EngineId) => void
  mixerOpen: boolean
  /** The Mixer item was pressed: open the mixer view, or go back to the engine panel. */
  onMixer: () => void
  scopeOpen?: boolean
  benchOpen?: boolean
  /** The Bench view's item (#236): the Mac's window only, as the Scope's. */
  onBench?: () => void
  /** The Sequencer view's item (#137): the Mac's window only, as the Scope's. */
  onSequencer?: () => void
  sequencerOpen?: boolean
  /** The Scope item was pressed: open the Scope view, or go back to the engine panel. */
  onScope?: () => void
  /** The rail as icons only (#208); the toggle shows only where `onNarrow` is given. */
  narrow?: boolean
  onNarrow?: (narrow: boolean) => void
}) {
  const ringing = useInstrument(selectRinging)
  const voiceCounts = useInstrument(selectVoiceCounts)
  return (
    <nav className="rail" aria-label={onScope ? 'Engines, mixer and scope' : 'Engines and mixer'}>
      <div className="rail-head">
        <h2 className="rail-heading">Engines</h2>
        {onNarrow && (
          <button
            type="button"
            className="rail-narrow"
            aria-pressed={narrow}
            aria-label={narrow ? 'Show the engine names' : 'Show icons only'}
            title={narrow ? 'Show the engine names' : 'Icons only: more room for the panel'}
            onClick={(event) => {
              onNarrow(!narrow)
              event.currentTarget.blur()
            }}
          >
            <ChevronIcon />
          </button>
        )}
      </div>
      <ul className="rail-list">
        {engines.map((engine, index) => {
          const isActive = engine.id === active
          const voices = voiceCounts[index] ?? 0
          const isRinging = !isActive && ringing.includes(engine.id)
          return (
            <li key={engine.id}>
              <button
                type="button"
                className="rail-item"
                data-engine={engine.id}
                aria-current={isActive ? 'true' : undefined}
                title={narrow ? engine.label : undefined}
                onClick={() => onSelect(engine.id)}
              >
                <EngineGlyph engine={engine.id} />
                <span className="rail-label">{engine.label}</span>
                {isRinging && (
                  <span className="ringing-dot" title="Still ringing">
                    <span className="visually-hidden">still ringing</span>
                  </span>
                )}
                {voices > 0 && (
                  <span
                    className="rail-voices"
                    title={`${voices} ${voices === 1 ? 'voice' : 'voices'} sounding`}
                  >
                    {voices}
                  </span>
                )}
                <RailMeter index={index} />
              </button>
            </li>
          )
        })}
      </ul>
      {/* A divider, not a heading: the heading's line is what the Sequencer's item needs at 1280×800 (#137). */}
      <hr className="rail-divider" />
      {/* Not a .rail-item: those are the engines, one per engine. */}
      <button
        type="button"
        className="rail-mixer mixer-toggle"
        aria-current={mixerOpen ? 'true' : undefined}
        title={
          mixerOpen
            ? 'Back to the engine panel'
            : 'The mixer: every strip, the returns, the master section'
        }
        onClick={onMixer}
      >
        <MixerIcon />
        <span className="rail-label">Mixer</span>
      </button>
      {onSequencer && (
        <button
          type="button"
          className="rail-sequencer sequencer-toggle"
          aria-current={sequencerOpen ? 'true' : undefined}
          title={
            sequencerOpen
              ? 'Back to the engine panel'
              : 'The Sequencer: patterns of steps on every engine, the bank and the chain'
          }
          onClick={onSequencer}
        >
          <SequencerIcon />
          <span className="rail-label">Sequencer</span>
        </button>
      )}
      {onScope && (
        <button
          type="button"
          className="rail-scope scope-toggle"
          aria-current={scopeOpen ? 'true' : undefined}
          title={
            scopeOpen
              ? 'Back to the engine panel'
              : 'The scope: the live waveform and spectrum of the output'
          }
          onClick={onScope}
        >
          <ScopeIcon />
          <span className="rail-label">Scope</span>
        </button>
      )}
      {onBench && (
        <button
          type="button"
          className="rail-bench bench-toggle"
          aria-current={benchOpen ? 'true' : undefined}
          title={
            benchOpen
              ? 'Back to the engine panel'
              : 'The Bench: a chain of processors with modulators of its own'
          }
          onClick={onBench}
        >
          <BenchIcon />
          <span className="rail-label">Bench</span>
        </button>
      )}
      <RailSurfaceStatus />
    </nav>
  )
}
