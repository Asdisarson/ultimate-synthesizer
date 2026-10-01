/**
 * The loaded sample, for engines that play one: its waveform with the start
 * (sampler) or grain position (granular) marked, its facts, and where to load
 * another. Static here — loading and the drop zone arrive with #19 / #31.
 */
import { useId } from 'react'
import type { SampleInfo } from '../dev/fixture-state.js'
import { waveformPath } from '../lib/waveform.js'

/** The overview's own units; the SVG stretches to the box. */
const WAVE_BOX = { width: 1000, height: 100 }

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
  const tint = useId()
  return (
    <section className="module sample-area" aria-label="Sample">
      <h3 className="module-title">Sample</h3>
      <div className="sample-body">
        <div className="sample-wave">
          <svg
            viewBox={`0 0 ${WAVE_BOX.width} ${WAVE_BOX.height}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {/* Dimmed before the marker, full after it: one hard stop at the marker. */}
            <defs>
              <linearGradient
                id={tint}
                gradientUnits="userSpaceOnUse"
                x1={0}
                x2={WAVE_BOX.width}
                y1={0}
                y2={0}
              >
                <stop className="sample-shape-before" offset={at} />
                <stop className="sample-shape-after" offset={at} />
              </linearGradient>
            </defs>
            <line
              className="sample-axis"
              x1={0}
              x2={WAVE_BOX.width}
              y1={WAVE_BOX.height / 2}
              y2={WAVE_BOX.height / 2}
            />
            <path d={waveformPath(sample.peaks, WAVE_BOX)} fill={`url(#${tint})`} />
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
