import { type Adsr, adsrAreaPath, adsrLinePath, adsrPoints } from '../lib/envelope.js'

const BOX = { width: 240, height: 88, inset: 5 }

/** The ADSR drawn from the engine's attack / decay / sustain / release. */
export function EnvelopeView({ env }: { env: Adsr }) {
  const points = adsrPoints(env, BOX)
  const sustainY = points[2]?.y ?? BOX.height
  return (
    <div className="envelope-view">
      <svg viewBox={`0 0 ${BOX.width} ${BOX.height}`} preserveAspectRatio="none" aria-hidden="true">
        <line
          className="envelope-guide"
          x1={BOX.inset}
          x2={BOX.width - BOX.inset}
          y1={sustainY}
          y2={sustainY}
        />
        <path className="envelope-area" d={adsrAreaPath(points)} />
        <path className="envelope-line" d={adsrLinePath(points)} />
      </svg>
      {/* Nodes as HTML dots, so a stretched viewBox can't turn them into ovals. */}
      {points.slice(1, 4).map((point) => (
        <span
          key={`${point.x}:${point.y}`}
          className="envelope-node"
          style={{
            left: `${(point.x / BOX.width) * 100}%`,
            top: `${(point.y / BOX.height) * 100}%`,
          }}
        />
      ))}
    </div>
  )
}
