/**
 * The Sequencer view (#137): in the panel area in place of the engine panel, from
 * the rail's Sequencer item. The bank and the chain on the top line, the eleven
 * tracks on the left, the selected track's editor and its step inspector on the right.
 * Musical typing still plays the rail's engine while it is up, and nothing here takes
 * focus or reads a letter. The view keeps no pattern: it draws main's.
 */
import { useRenderCount } from '../../use-render-count.js'
import { BankBar } from './BankBar.js'
import { TrackEditor } from './TrackEditor.js'
import { TrackList } from './TrackList.js'

export function SequencerView() {
  useRenderCount('sequencer')
  return (
    <section className="seq" aria-label="Sequencer">
      <BankBar />
      <div className="seq-body">
        <TrackList />
        <TrackEditor />
      </div>
    </section>
  )
}
