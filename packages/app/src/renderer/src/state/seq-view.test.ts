import { describe, expect, it } from 'vitest'
import { createSeqViewActions, INITIAL_SEQ_VIEW_STATE, selectSeqTrack } from './seq-view.js'
import { createStore } from './store.js'

describe('seq view state', () => {
  it('starts on the active engine, page 0, grid on notes', () => {
    expect(selectSeqTrack(INITIAL_SEQ_VIEW_STATE)).toBeNull()
    expect(INITIAL_SEQ_VIEW_STATE.page).toBe(0)
  })
  it('picks a track and resets the step and page', () => {
    const store = createStore(INITIAL_SEQ_VIEW_STATE)
    const actions = createSeqViewActions(store)
    actions.setPage(2)
    actions.selectStep(5, 60)
    actions.selectTrack('drum')
    const state = store.getState()
    expect(state.track).toBe('drum')
    expect(state.page).toBe(0)
    expect(state.step).toBeNull()
  })
})
