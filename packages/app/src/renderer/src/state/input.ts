/**
 * The input store: how the window plays — the typing octave, velocity and layout, the MIDI
 * input and the audio output (#65) — held as the app settings main persists
 * (`settings.json`), so the octave the keys play and the one saved are one value. Settings have no
 * event channel: the window reads them once at start and writes its changes.
 */

import type { RollLocks } from '@usyn/sc-core/engines'
import {
  type AppSettings,
  type AppSettingsPatch,
  QWERTY_OCTAVE_DEFAULT,
  TYPING_LAYOUT_DEFAULT,
  TYPING_VELOCITY_DEFAULT,
  type TypingLayout,
} from '../../../shared/ipc-contract.js'
import { DEFAULT_UI_PREFS, type UiPrefs } from '../../../shared/ui-prefs.js'
import type { XoneK2Settings } from '../../../shared/xone-k2.js'
import type { Store } from './store.js'

export interface InputState {
  /** Null until main's settings load. */
  readonly settings: AppSettings | null
}

export const INITIAL_INPUT_STATE: InputState = { settings: null }

export const selectSettings = (state: InputState): AppSettings | null => state.settings

/** The octave musical typing plays (the A key's C), the strip shows and Z / X step. */
export const selectTypingOctave = (state: InputState): number =>
  state.settings?.qwertyOctave ?? QWERTY_OCTAVE_DEFAULT

/** The velocity typed notes play at, the strip shows and C / V step (#163). */
export const selectTypingVelocity = (state: InputState): number =>
  state.settings?.typingVelocity ?? TYPING_VELOCITY_DEFAULT

/** Which key plays which note (#166): what typing plays and the strip labels. */
export const selectTypingLayout = (state: InputState): TypingLayout =>
  state.settings?.typingLayout ?? TYPING_LAYOUT_DEFAULT

/**
 * The Web MIDI input to play from: an input's id, null for every input, or
 * undefined until main's settings load (nothing plays before the saved choice is known).
 */
export const selectMidiInput = (state: InputState): string | null | undefined =>
  state.settings === null ? undefined : state.settings.midiInput

/**
 * The Web MIDI output the internal clock's pulses go to (#134): an output's id, null for off,
 * or undefined until main's settings load (nothing is sent before the saved choice is known).
 */
export const selectMidiClockOut = (state: InputState): string | null | undefined =>
  state.settings === null ? undefined : state.settings.midiClockOut

/** The Xone:K2 layout's setting: undefined until main's settings load (no K2 is taken before). */
export const selectXoneK2 = (state: InputState): XoneK2Settings | undefined =>
  state.settings?.xoneK2

/** The pinned audio output (#65): a name, null for System default, undefined until the settings load. */
export const selectAudioOutput = (state: InputState): string | null | undefined =>
  state.settings === null ? undefined : state.settings.audioOutput

/** The window's own preferences: the defaults until the settings load. */
export const selectUi = (state: InputState): UiPrefs => state.settings?.ui ?? DEFAULT_UI_PREFS

/** The groups each engine's rolls leave alone (#142): the record, or undefined until the settings load. */
export const selectRollLocks = (state: InputState): RollLocks | undefined =>
  state.settings?.rollLocks

/** The slice of the usyn client the actions use. */
export interface SettingsSource {
  getSettings(): Promise<AppSettings>
  setSettings(patch: AppSettingsPatch): Promise<AppSettings>
}

export interface InputActions {
  /** Read main's settings. */
  load(): Promise<void>
  /**
   * Move the typing octave: shown at once, then saved. Ignored until the
   * settings load — stepping from the default would overwrite the saved one.
   */
  setOctave(octave: number): void
  /** Move the typing velocity (#163): shown at once, then saved. Ignored until the settings load, like the octave. */
  setVelocity(velocity: number): void
  /** Pick the typing layout (#166): shown at once, then saved. Ignored until the settings load, like the octave. */
  setTypingLayout(layout: TypingLayout): void
  /** Play from one MIDI input (its id) or all (null): shown at once, then saved. Ignored until the settings load. */
  setMidiInput(input: string | null): void
  /** Send MIDI clock to one output (its id) or none (null, the default): shown at once, then saved. Ignored until the settings load. */
  setMidiClockOut(output: string | null): void
  /** Change the Xone:K2 layout's setting (on or off, its channel): shown at once, then saved. Ignored until the settings load. */
  setXoneK2(patch: Partial<XoneK2Settings>): void
  /** Boot SC on launch or not — shown as main holds it once it answers. */
  setAutoBoot(on: boolean): Promise<void>
  /**
   * Pin an audio output (null: System default) — shown as main holds it once
   * it answers. Main moves SC onto it (a reboot) without waiting (#65).
   */
  setAudioOutput(output: string | null): Promise<void>
  /** Replace the roll locks (the whole record): shown at once, then saved. Ignored until the settings load. */
  setRollLocks(locks: RollLocks): void
  /** Change parts of the window's own preferences (`ui-prefs.ts`); the rest stay. */
  setUi(patch: Partial<UiPrefs>): void
}

export function createInputActions(store: Store<InputState>, main: SettingsSource): InputActions {
  const show = (settings: AppSettings) => store.set({ ...store.getState(), settings })
  // A refused patch changes nothing in main — show what main actually holds.
  // The answer can be older than what is shown at once (roll locks, the octave, the velocity, the
  // layout, the MIDI input): the window keeps the ones it shows, or a key would play, or the next step or
  // toggle start, from a value main has already replaced.
  const confirm = async (patch: AppSettingsPatch, what: string) => {
    const answer = await main.setSettings(patch).catch((err: unknown) => {
      const reason = err instanceof Error ? err.message : String(err)
      console.error(`[usyn] could not save ${what}: ${reason}`)
      return main.getSettings()
    })
    const shown = store.getState().settings
    show(
      shown
        ? {
            ...answer,
            rollLocks: shown.rollLocks,
            qwertyOctave: shown.qwertyOctave,
            typingVelocity: shown.typingVelocity,
            typingLayout: shown.typingLayout,
            midiInput: shown.midiInput,
            midiClockOut: shown.midiClockOut,
            xoneK2: shown.xoneK2,
            // The window's own block too: a star set while this was out must not be lost.
            ui: shown.ui,
          }
        : answer,
    )
  }
  return {
    async load() {
      show(await main.getSettings())
    },
    setOctave(octave) {
      const { settings } = store.getState()
      if (!settings) return
      show({ ...settings, qwertyOctave: octave })
      main.setSettings({ qwertyOctave: octave }).catch((err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err)
        console.error(`[usyn] could not save the typing octave: ${reason}`)
      })
    },
    setVelocity(typingVelocity) {
      const { settings } = store.getState()
      if (!settings) return
      show({ ...settings, typingVelocity })
      main.setSettings({ typingVelocity }).catch((err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err)
        console.error(`[usyn] could not save the typing velocity: ${reason}`)
      })
    },
    setTypingLayout(typingLayout) {
      const { settings } = store.getState()
      if (!settings) return
      show({ ...settings, typingLayout })
      main.setSettings({ typingLayout }).catch((err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err)
        console.error(`[usyn] could not save the typing layout: ${reason}`)
      })
    },
    setMidiInput(midiInput) {
      const { settings } = store.getState()
      if (!settings) return
      show({ ...settings, midiInput })
      main.setSettings({ midiInput }).catch((err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err)
        console.error(`[usyn] could not save the MIDI input: ${reason}`)
      })
    },
    setMidiClockOut(midiClockOut) {
      const { settings } = store.getState()
      if (!settings) return
      show({ ...settings, midiClockOut })
      main.setSettings({ midiClockOut }).catch((err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err)
        console.error(`[usyn] could not save the MIDI clock output: ${reason}`)
      })
    },
    setXoneK2(patch) {
      const { settings } = store.getState()
      if (!settings) return
      const xoneK2 = { ...settings.xoneK2, ...patch }
      show({ ...settings, xoneK2 })
      main.setSettings({ xoneK2 }).catch((err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err)
        console.error(`[usyn] could not save the Xone:K2 setting: ${reason}`)
      })
    },
    async setAutoBoot(autoBoot) {
      await confirm({ autoBoot }, 'auto-boot')
    },
    async setAudioOutput(audioOutput) {
      await confirm({ audioOutput }, 'the audio output')
    },
    setUi(patch) {
      const { settings } = store.getState()
      if (!settings) return
      const ui = { ...settings.ui, ...patch }
      show({ ...settings, ui })
      main.setSettings({ ui }).catch((err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err)
        console.error(`[usyn] could not save the window's preferences: ${reason}`)
      })
    },
    setRollLocks(rollLocks) {
      const { settings } = store.getState()
      if (!settings) return
      show({ ...settings, rollLocks })
      main.setSettings({ rollLocks }).catch((err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err)
        console.error(`[usyn] could not save the roll locks: ${reason}`)
      })
    },
  }
}
