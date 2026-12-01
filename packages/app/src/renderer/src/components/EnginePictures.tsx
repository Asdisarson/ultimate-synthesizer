/**
 * Pictures of an engine's own settings, drawn in the spare cells of a row
 * (#216, `panel-layout.ts`): display only, with nothing to drag and no focus.
 * The knobs beside them are the controls.
 */
import { FM4_ALGORITHMS, type Fm4Algorithm } from '@usyn/sc-core/engines'

const PIECES = [
  ['kick', 'Kick'],
  ['snare', 'Snare'],
  ['hat', 'Hat'],
  ['open', 'Open'],
  ['tom', 'Tom'],
  ['clap', 'Clap'],
] as const

const DECAY_BOX = { width: 240, height: 88, inset: 6 }

/** One piece's fall: full level to nothing over its decay, as wide as that is of `longest`. */
export function decayPath(
  decay: number,
  longest: number,
  left: number,
  width: number,
  top: number,
  bottom: number,
): string {
  const reach = width * Math.min(1, Math.max(0.04, longest > 0 ? decay / longest : 0))
  const steps = 12
  let path = `M${left.toFixed(1)} ${bottom.toFixed(1)} L${left.toFixed(1)} ${top.toFixed(1)}`
  for (let i = 1; i <= steps; i++) {
    const t = i / steps
    // Three time constants across the reach: what an exponential decay looks like.
    const level = Math.exp(-3 * t)
    path += ` L${(left + reach * t).toFixed(1)} ${(bottom - (bottom - top) * level).toFixed(1)}`
  }
  return `${path} L${(left + reach).toFixed(1)} ${bottom.toFixed(1)} Z`
}

/** The Drum's six decays side by side: each piece's fall, as long as its Decay knob says. */
export function DrumDecays({ values }: { values: Readonly<Record<string, number>> }) {
  const decays = PIECES.map(([id]) => values[`${id}Decay`] ?? 0)
  const longest = Math.max(...decays, 1e-6)
  const slot = (DECAY_BOX.width - DECAY_BOX.inset * 2) / PIECES.length
  return (
    <div className="engine-picture" data-picture="drumDecays">
      <svg
        viewBox={`0 0 ${DECAY_BOX.width} ${DECAY_BOX.height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label="How long each piece rings"
      >
        {PIECES.map(([id], index) => (
          <path
            key={id}
            className="engine-picture-fill"
            d={decayPath(
              decays[index] as number,
              longest,
              DECAY_BOX.inset + slot * index + 2,
              slot - 6,
              DECAY_BOX.inset,
              DECAY_BOX.height - DECAY_BOX.inset,
            )}
          />
        ))}
      </svg>
      <div className="engine-picture-labels" aria-hidden="true">
        {PIECES.map(([id, label]) => (
          <span key={id}>{label}</span>
        ))}
      </div>
    </div>
  )
}

/** Where each operator sits in the diagram: its column, and its row counted up from the carriers. */
export function fm4Places(algorithm: Fm4Algorithm): { op: number; column: number; row: number }[] {
  const feeds = (op: number) =>
    [1, 2, 3, 4].filter((target) => (algorithm.mods[target - 1] ?? []).includes(op))
  const rowOf = (op: number): number => {
    const targets = feeds(op)
    return targets.length === 0 ? 0 : 1 + Math.max(...targets.map(rowOf))
  }
  const rows = [1, 2, 3, 4].map((op) => ({ op, row: rowOf(op) }))
  return rows.map(({ op, row }) => ({
    op,
    row,
    column: rows.filter((other) => other.row === row && other.op < op).length,
  }))
}

const FM4_BOX = 48
const OP = 10

/**
 * FM 4's algorithm as a diagram: the four operators as numbered boxes, a
 * modulator above what it feeds, the carriers on the bottom row with a line
 * down to the output. Operator 4's feedback is the small loop on it.
 */
export function Fm4Diagram({ algorithm }: { algorithm: number }) {
  const routing = FM4_ALGORITHMS[Math.round(algorithm)] ?? FM4_ALGORITHMS[0]
  if (!routing) return null
  const places = fm4Places(routing)
  const rows = Math.max(...places.map((place) => place.row)) + 1
  const pitchY = Math.min(12, (FM4_BOX - 8 - OP) / Math.max(1, rows - 1))
  const at = (op: number) => {
    const place = places.find((candidate) => candidate.op === op) as (typeof places)[number]
    const inRow = places.filter((candidate) => candidate.row === place.row).length
    const pitchX = FM4_BOX / inRow
    return {
      x: pitchX * place.column + pitchX / 2,
      y: FM4_BOX - 8 - OP / 2 - place.row * pitchY,
    }
  }
  return (
    <div
      className="engine-picture"
      data-picture="fm4Algorithm"
      title={`Algorithm ${Math.round(algorithm) + 1}: carriers ${routing.carriers.join(', ')}`}
    >
      <svg viewBox={`0 0 ${FM4_BOX} ${FM4_BOX}`} role="img" aria-label="The algorithm's routing">
        <line
          className="engine-picture-line"
          x1={4}
          x2={FM4_BOX - 4}
          y1={FM4_BOX - 3}
          y2={FM4_BOX - 3}
        />
        {routing.carriers.map((op) => (
          <line
            key={`out-${op}`}
            className="engine-picture-line"
            x1={at(op).x}
            x2={at(op).x}
            y1={at(op).y + OP / 2}
            y2={FM4_BOX - 3}
          />
        ))}
        {[1, 2, 3, 4].flatMap((target) =>
          (routing.mods[target - 1] ?? []).map((mod) => (
            <line
              key={`${mod}-${target}`}
              className="engine-picture-line"
              x1={at(mod).x}
              y1={at(mod).y + OP / 2}
              x2={at(target).x}
              y2={at(target).y - OP / 2}
            />
          )),
        )}
        {[1, 2, 3, 4].map((op) => {
          const { x, y } = at(op)
          return (
            <g key={op} data-op={op} data-carrier={routing.carriers.includes(op) || undefined}>
              <rect
                className="engine-picture-op"
                x={x - OP / 2}
                y={y - OP / 2}
                width={OP}
                height={OP}
                rx={2}
              />
              <text className="engine-picture-text" x={x} y={y + 3} textAnchor="middle">
                {op}
              </text>
            </g>
          )
        })}
      </svg>
    </div>
  )
}
