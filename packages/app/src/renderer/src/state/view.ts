/**
 * What the panel area shows (#96): the active engine's panel, or the mixer
 * view (its Mix or Modulation tab). The window's own: main never knows which
 * view is up, and musical typing plays the rail's engine either way.
 */
import type { Store } from './store.js'

export type MixerTab = 'mix' | 'bus' | 'mod'

export interface ViewState {
  readonly mixer: boolean
  readonly tab: MixerTab
}

export const INITIAL_VIEW_STATE: ViewState = { mixer: false, tab: 'mix' }

export interface ViewActions {
  /** Show the mixer, on `tab` (default: the tab it showed last). */
  openMixer(tab?: MixerTab): void
  /** Back to the engine panel. */
  closeMixer(): void
  toggleMixer(): void
  showTab(tab: MixerTab): void
}

export function createViewActions(store: Store<ViewState>): ViewActions {
  return {
    openMixer: (tab) => store.update((state) => ({ mixer: true, tab: tab ?? state.tab })),
    closeMixer: () => store.update((state) => (state.mixer ? { ...state, mixer: false } : state)),
    toggleMixer: () => store.update((state) => ({ ...state, mixer: !state.mixer })),
    showTab: (tab) => store.update((state) => (state.tab === tab ? state : { ...state, tab })),
  }
}

export const selectMixerOpen = (state: ViewState): boolean => state.mixer
export const selectMixerTab = (state: ViewState): MixerTab => state.tab
