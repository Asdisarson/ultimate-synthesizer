/**
 * What the panel area shows (#96): the active engine's panel, the mixer view
 * (on one of its tabs), the Scope view (the live waveform and spectrum of
 * the output), the Bench view (#236) or the Sequencer view (#137). The window's own: main never knows which view is up, and
 * musical typing plays the rail's engine either way.
 */
import type { ScopeSource } from '@usyn/sc-core'
import type { Store } from './store.js'

export type MixerTab = 'mix' | 'bus' | 'mod'

export type ViewPanel = 'engine' | 'mixer' | 'scope' | 'bench' | 'sequencer'

export interface ViewState {
  readonly panel: ViewPanel
  /** The mixer's tab, kept while another panel shows. */
  readonly tab: MixerTab
  /** What the Scope view shows: the output, or one engine before its inserts. Kept while another panel shows. */
  readonly scopeSource: ScopeSource
}

export const INITIAL_VIEW_STATE: ViewState = { panel: 'engine', tab: 'mix', scopeSource: 'output' }

export interface ViewActions {
  /** Show the mixer, on `tab` (default: the tab it showed last). */
  openMixer(tab?: MixerTab): void
  /** Back to the engine panel, from the mixer or the Scope view. */
  showEngine(): void
  toggleMixer(): void
  /** The Scope view, or back to the engine panel when it is up. */
  toggleScope(): void
  /** The Scope view, whatever shows now. */
  showScope(): void
  /** The Bench view, or back to the engine panel when it is up. */
  toggleBench(): void
  /** The Bench view, whatever shows now. */
  showBench(): void
  /** The Sequencer view (#137), or back to the engine panel when it is up. */
  toggleSequencer(): void
  /** The Sequencer view, whatever shows now. */
  showSequencer(): void
  setScopeSource(source: ScopeSource): void
  showTab(tab: MixerTab): void
}

export function createViewActions(store: Store<ViewState>): ViewActions {
  return {
    openMixer: (tab) =>
      store.update((state) => ({ ...state, panel: 'mixer', tab: tab ?? state.tab })),
    showEngine: () =>
      store.update((state) => (state.panel === 'engine' ? state : { ...state, panel: 'engine' })),
    toggleMixer: () => store.update((state) => toggled(state, 'mixer')),
    toggleScope: () => store.update((state) => toggled(state, 'scope')),
    showScope: () =>
      store.update((state) => (state.panel === 'scope' ? state : { ...state, panel: 'scope' })),
    toggleBench: () => store.update((state) => toggled(state, 'bench')),
    showBench: () =>
      store.update((state) => (state.panel === 'bench' ? state : { ...state, panel: 'bench' })),
    toggleSequencer: () => store.update((state) => toggled(state, 'sequencer')),
    showSequencer: () =>
      store.update((state) =>
        state.panel === 'sequencer' ? state : { ...state, panel: 'sequencer' },
      ),
    setScopeSource: (source) =>
      store.update((state) =>
        state.scopeSource === source ? state : { ...state, scopeSource: source },
      ),
    showTab: (tab) => store.update((state) => (state.tab === tab ? state : { ...state, tab })),
  }
}

/** `panel` when another shows, the engine panel when it is the one up. */
function toggled(state: ViewState, panel: ViewPanel): ViewState {
  return { ...state, panel: state.panel === panel ? 'engine' : panel }
}

export const selectPanel = (state: ViewState): ViewPanel => state.panel
export const selectMixerOpen = (state: ViewState): boolean => state.panel === 'mixer'
export const selectScopeSource = (state: ViewState): ScopeSource => state.scopeSource
export const selectSequencerOpen = (state: ViewState): boolean => state.panel === 'sequencer'
export const selectScopeOpen = (state: ViewState): boolean => state.panel === 'scope'
export const selectMixerTab = (state: ViewState): MixerTab => state.tab
