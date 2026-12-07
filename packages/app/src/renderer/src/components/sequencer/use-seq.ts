/**
 * The Sequencer view's reads of the mirror (#137): main's `sequencer` slice, and the live pattern as the
 * view shows it, main's with the steps still in flight laid over it (state/seq-editor.ts).
 */
import { type EngineId, emptyPattern, type Pattern, type SeqSnapshot } from '@usyn/sc-core/engines'
import { useMemo } from 'react'
import { patternWithOverlay } from '../../lib/sequencer-view.js'
import { useInstrument, useSeqView, useStepOverlay } from '../../state/app-stores.js'
import { selectActiveEngine, selectSequencer } from '../../state/instrument.js'

const NO_PATTERN = emptyPattern()

export function useSequencer(): SeqSnapshot {
  return useInstrument(selectSequencer)
}

/** The live pattern, with the step edits not yet answered laid over it. */
export function useLivePattern(): Pattern {
  const { pattern, current } = useSequencer()
  const overlay = useStepOverlay()
  return useMemo(
    () => patternWithOverlay(pattern ?? NO_PATTERN, current, overlay),
    [pattern, current, overlay],
  )
}

/** The track being edited: the one picked in the list, else the rail's active engine. */
export function useSeqTrack(): EngineId {
  const picked = useSeqView((state) => state.track)
  const active = useInstrument(selectActiveEngine)
  return picked ?? active
}
