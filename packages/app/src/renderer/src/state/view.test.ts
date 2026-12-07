import { describe, expect, it } from 'vitest'
import { createStore } from './store.js'
import {
  createViewActions,
  INITIAL_VIEW_STATE,
  selectMixerOpen,
  selectScopeOpen,
  type ViewState,
} from './view.js'

function setup() {
  const store = createStore<ViewState>(INITIAL_VIEW_STATE)
  return { store, actions: createViewActions(store) }
}

describe('view state', () => {
  it('starts on the engine panel', () => {
    const { store } = setup()
    expect(store.getState()).toEqual({ panel: 'engine', tab: 'mix', scopeSource: 'output' })
    expect(selectMixerOpen(store.getState())).toBe(false)
    expect(selectScopeOpen(store.getState())).toBe(false)
  })

  it('the Scope item swaps the panel for the Scope view and back', () => {
    const { store, actions } = setup()
    actions.toggleScope()
    expect(selectScopeOpen(store.getState())).toBe(true)
    actions.toggleScope()
    expect(store.getState().panel).toBe('engine')
  })

  it('one view at a time: the mixer replaces the Scope view, and the other way round', () => {
    const { store, actions } = setup()
    actions.toggleScope()
    actions.toggleMixer()
    expect(store.getState().panel).toBe('mixer')
    actions.toggleScope()
    expect(store.getState().panel).toBe('scope')
    actions.openMixer('mod')
    expect(store.getState()).toMatchObject({ panel: 'mixer', tab: 'mod' })
  })

  it('showEngine leaves either view, keeps the mixer tab, and changes nothing on the engine panel', () => {
    const { store, actions } = setup()
    actions.openMixer('bus')
    actions.toggleScope()
    actions.showEngine()
    expect(store.getState()).toMatchObject({ panel: 'engine', tab: 'bus' })
    const before = store.getState()
    actions.showEngine()
    expect(store.getState()).toBe(before)
  })

  it('keeps the Scope view’s source while another panel shows', () => {
    const { store, actions } = setup()
    actions.toggleScope()
    actions.setScopeSource('fm')
    actions.openMixer()
    actions.showEngine()
    actions.toggleScope()
    expect(store.getState()).toMatchObject({ panel: 'scope', scopeSource: 'fm' })
    const before = store.getState()
    actions.setScopeSource('fm')
    expect(store.getState()).toBe(before)
  })

  it('the Sequencer view toggles, takes the place of every other panel and leaves it again', () => {
    const { store, actions } = setup()
    actions.toggleSequencer()
    expect(store.getState().panel).toBe('sequencer')
    actions.toggleSequencer()
    expect(store.getState().panel).toBe('engine')
    actions.toggleScope()
    actions.showSequencer()
    expect(store.getState().panel).toBe('sequencer')
    const before = store.getState()
    actions.showSequencer()
    expect(store.getState()).toBe(before)
    actions.showEngine()
    expect(store.getState().panel).toBe('engine')
  })
})
