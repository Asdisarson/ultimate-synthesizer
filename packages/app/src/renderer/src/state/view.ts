/**
 * What the panel area shows (#96): the active engine's panel, the mixer view
 * (on one of its tabs) or the Scope view (the live waveform and spectrum of
 * the output). The window's own: main never knows which view is up, and
 * musical typing plays the rail's engine either way.
 */
import type { Store } from './store.js'

export type MixerTab = 'mix' | 'bus' | 'mod'

export type ViewPanel = 'engine' | 'mixer' | 'scope'

export interface ViewState {
  readonly panel: ViewPanel
  /** The mixer's tab, kept while another panel shows. */
  readonly tab: MixerTab
}

export const INITIAL_VIEW_STATE: ViewState = { panel: 'engine', tab: 'mix' }

export interface ViewActions {
  /** Show the mixer, on `tab` (default: the tab it showed last). */
  openMixer(tab?: MixerTab): void
  /** Back to the engine panel, from the mixer or the Scope view. */
  showEngine(): void
  toggleMixer(): void
  /** The Scope view, or back to the engine panel when it is up. */
  toggleScope(): void
  showTab(tab: MixerTab): void
}

export function createViewActions(store: Store<ViewState>): ViewActions {
  return {
    openMixer: (tab) => store.update((state) => ({ panel: 'mixer', tab: tab ?? state.tab })),
    showEngine: () =>
      store.update((state) => (state.panel === 'engine' ? state : { ...state, panel: 'engine' })),
    toggleMixer: () => store.update((state) => toggled(state, 'mixer')),
    toggleScope: () => store.update((state) => toggled(state, 'scope')),
    showTab: (tab) => store.update((state) => (state.tab === tab ? state : { ...state, tab })),
  }
}

/** `panel` when another shows, the engine panel when it is the one up. */
function toggled(state: ViewState, panel: ViewPanel): ViewState {
  return { ...state, panel: state.panel === panel ? 'engine' : panel }
}

export const selectPanel = (state: ViewState): ViewPanel => state.panel
export const selectMixerOpen = (state: ViewState): boolean => state.panel === 'mixer'
export const selectScopeOpen = (state: ViewState): boolean => state.panel === 'scope'
export const selectMixerTab = (state: ViewState): MixerTab => state.tab
