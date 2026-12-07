/**
 * The sequencer's transport (#137), one small pill in the performance strip before
 * Transpose: play and stop, record arm, Keep and the metronome. Every press is a
 * `seq` request through main; the pill shows main's state. While the count-in
 * sounds the record segment counts its clicks. Nothing here takes focus from the
 * typing keys. The Mac's alone: the surface's strip has no such pill.
 */

import { slotLetter } from '../../lib/sequencer-view.js'
import { seqEditor, useInstrument, usePlayheads } from '../../state/app-stores.js'
import { selectApp } from '../../state/instrument.js'
import { KeepIcon, MetronomeIcon, PlayIcon, StepRecordIcon, TransportStopIcon } from '../icons.js'
import { keepFocus } from './TrackList.js'
import { useSequencer } from './use-seq.js'

const send = (params: Parameters<typeof seqEditor.request>[0], what: string): void => {
  void seqEditor.request(params, what)
}

export function TransportPill() {
  const seq = useSequencer()
  const countBeat = usePlayheads((heads) => heads.countBeat)
  const { playing, countingIn, recordArmed, metronome, kept = 0, current } = seq
  const booted = useInstrument(selectApp).booted
  // The transport needs SC; a stop never does (it has to work whatever state SC is in).
  const cannotPlay = !booted && !playing
  return (
    <section className="ps-transport" aria-label="Sequencer transport" data-playing={playing}>
      <span className="ps-transport-label" title="The live pattern">
        {slotLetter(current)}
      </span>
      <button
        type="button"
        data-k="play"
        aria-pressed={playing}
        aria-label="Play"
        disabled={cannotPlay}
        title={
          playing
            ? 'Stop the sequencer'
            : cannotPlay
              ? 'Boot SuperCollider to play: the sequencer plays through it'
              : recordArmed
                ? 'Play: with record armed, one bar counts in first'
                : 'Play the patterns on the clock'
        }
        onMouseDown={keepFocus}
        onClick={() => send({ transport: playing ? { stop: true } : { play: true } }, 'transport')}
      >
        {playing ? <TransportStopIcon /> : <PlayIcon />}
      </button>
      <button
        type="button"
        data-k="rec"
        data-counting={countingIn}
        aria-pressed={recordArmed}
        aria-label="Record notes"
        title={
          countingIn
            ? 'Counting in: the pattern starts after four clicks'
            : 'Record: while it plays, the keys write notes onto the active engine’s track (not audio)'
        }
        onMouseDown={keepFocus}
        onClick={() => send({ record: !recordArmed }, 'record')}
      >
        {countingIn ? (
          <span className="ps-count">{countBeat > 0 ? countBeat : '·'}</span>
        ) : (
          <StepRecordIcon />
        )}
      </button>
      <button
        type="button"
        data-k="keep"
        disabled={kept === 0}
        aria-label="Keep the last eight bars"
        title={
          kept === 0
            ? 'Keep: nothing played in the last eight bars yet'
            : `Keep: write the last eight bars of live notes (${kept}) onto their tracks`
        }
        onMouseDown={keepFocus}
        onClick={() => send({ keep: true }, 'Keep')}
      >
        <KeepIcon />
      </button>
      <button
        type="button"
        data-k="metro"
        aria-pressed={metronome?.on === true}
        aria-label="Metronome"
        title="The click on the clock's beats while it plays (a count-in sounds either way)"
        onMouseDown={keepFocus}
        onClick={() => send({ metronome: { on: metronome?.on !== true } }, 'metronome')}
      >
        <MetronomeIcon />
      </button>
    </section>
  )
}
