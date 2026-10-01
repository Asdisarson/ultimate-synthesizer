/**
 * The loaded sample, for engines that play one: its waveform with the start
 * (sampler) or grain position (granular) marked, its facts, and where to load
 * another. Static here — loading and the drop zone arrive with #19 / #31.
 */
import type { SampleInfo } from '../dev/fixture-state.js'

const WAVE_HEIGHT = 40

function formatDuration(seconds: number): string {
  return seconds >= 60
    ? `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')}`
    : `${seconds.toFixed(2)} s`
}

function formatChannels(channels: number): string {
  if (channels === 1) return 'Mono'
  if (channels === 2) return 'Stereo'
  return `${channels} channels`
}

export function SampleArea({
  sample,
  marker,
  markerAt,
}: {
  sample: SampleInfo
  marker: string
  markerAt: number
}) {
  const at = Math.min(1, Math.max(0, markerAt))
  const half = WAVE_HEIGHT / 2
  return (
    <section className="module sample-area" aria-label="Sample">
      <h3 className="module-title">Sample</h3>
      <div className="sample-body">
        <div className="sample-wave">
          <svg
            viewBox={`0 0 ${sample.peaks.length} ${WAVE_HEIGHT}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <line className="sample-axis" x1={0} x2={sample.peaks.length} y1={half} y2={half} />
            {sample.peaks.map((peak, i) => {
              const h = Math.max(0.6, peak * (half - 1) * 2)
              return (
                <rect
                  // biome-ignore lint/suspicious/noArrayIndexKey: fixed-length static peak list
                  key={i}
                  className={i / sample.peaks.length < at ? 'sample-bar before' : 'sample-bar'}
                  x={i + 0.18}
                  width={0.64}
                  y={half - h / 2}
                  height={h}
                />
              )
            })}
          </svg>
          <span className="sample-marker" style={{ left: `${at * 100}%` }}>
            <span className="sample-marker-label">{marker}</span>
          </span>
        </div>
        <div className="sample-info">
          <div className="sample-name">
            <span className="sample-file" title={sample.name}>
              {sample.name}
            </span>
            {sample.builtIn && <span className="tag">Built-in</span>}
          </div>
          <dl className="sample-facts">
            <div>
              <dt>Length</dt>
              <dd>{formatDuration(sample.durationS)}</dd>
            </div>
            <div>
              <dt>Channels</dt>
              <dd>{formatChannels(sample.channels)}</dd>
            </div>
            <div>
              <dt>Rate</dt>
              <dd>{(sample.sampleRate / 1000).toFixed(1)} kHz</dd>
            </div>
          </dl>
          <div className="sample-actions">
            <button type="button" className="button">
              Load sample…
            </button>
            <span className="hint">or drop an audio file here</span>
          </div>
        </div>
      </div>
    </section>
  )
}
