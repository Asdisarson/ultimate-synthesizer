/**
 * The Sequencer view's left column (#137): one two-line row per engine, its name,
 * its length and division, a Mute (the track's steps only), a Strip marker when the
 * mixer's strip is muted, and a miniature of every step with the playhead lit.
 * A press on the row picks the track for the editor; the row's own buttons never move focus.
 */
import { ENGINES, type EngineId, type Track } from '@usyn/sc-core/engines'
import { memo, useMemo } from 'react'
import { miniature } from '../../lib/sequencer-view.js'
import { seqEditor, seqViewActions, useInstrument, usePlayheads } from '../../state/app-stores.js'
import { selectMix } from '../../state/instrument.js'
import { StepMuteIcon, StripOffIcon } from '../icons.js'
import { useLivePattern, useSeqTrack, useSequencer } from './use-seq.js'

/** A press on a control here must not take focus from the typing keys. */
export const keepFocus = (event: { preventDefault(): void }): void => event.preventDefault()

/** The playhead on a miniature: one element, the one thing a step change re-renders. */
function MiniHead({ engine, length }: { engine: EngineId; length: number }) {
  const head = usePlayheads((heads) => heads.steps[engine] ?? null)
  if (head === null || head >= length) return null
  return (
    <b
      className="seq-mini-head"
      data-step={head}
      style={{ left: `${(head / length) * 100}%`, width: `${100 / length}%` }}
    />
  )
}

const Mini = memo(function Mini({ engine, track }: { engine: EngineId; track: Track }) {
  const cells = useMemo(() => miniature(track), [track])
  return (
    <div className="seq-mini" aria-hidden="true">
      {cells.map((cell, index) => (
        <i
          // biome-ignore lint/suspicious/noArrayIndexKey: the steps of a track, by position
          key={index}
          data-on={cell.on}
          data-group={cell.group}
        />
      ))}
      <MiniHead engine={engine} length={cells.length} />
    </div>
  )
})

export function TrackList() {
  const pattern = useLivePattern()
  const { mutes } = useSequencer()
  const selected = useSeqTrack()
  const strips = useInstrument(selectMix).strips
  return (
    <section className="seq-list" aria-label="Tracks">
      {ENGINES.map((engine) => {
        const track = pattern.tracks[engine.id]
        const muted = mutes[engine.id] === true
        const stripOff = strips[engine.id]?.mute === true
        return (
          <div
            key={engine.id}
            className="seq-trk"
            data-engine={engine.id}
            data-muted={muted}
            data-selected={engine.id === selected}
          >
            <button
              type="button"
              className="seq-trk-pick"
              aria-current={engine.id === selected ? 'true' : undefined}
              aria-label={`Edit the ${engine.label} track`}
              onMouseDown={keepFocus}
              onClick={() => seqViewActions.selectTrack(engine.id)}
            >
              <span className="seq-dot" />
              <span className="seq-trk-name">{engine.label}</span>
            </button>
            <span className="seq-trk-ctl">
              {stripOff && (
                <span
                  className="seq-strip-off"
                  title="The mixer's strip is muted: nothing of this engine is heard"
                >
                  <StripOffIcon />
                  Strip
                </span>
              )}
              <span className="seq-trk-facts" title="Steps and division">
                {track.length} · {track.division}
              </span>
              <button
                type="button"
                className="seq-mute"
                aria-pressed={muted}
                aria-label={`Mute the ${engine.label} track`}
                title={
                  muted
                    ? 'Muted: its steps are silent (live keys still play). Press to unmute'
                    : "Mute this track's steps; live keys, the arp and the strip still sound"
                }
                onMouseDown={keepFocus}
                onClick={() =>
                  void seqEditor.request({ mutes: { [engine.id]: !muted } }, 'track mute')
                }
              >
                <StepMuteIcon />
              </button>
            </span>
            <Mini engine={engine.id} track={track} />
          </div>
        )
      })}
    </section>
  )
}
