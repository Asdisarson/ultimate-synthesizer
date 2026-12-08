import { describe, expect, it, vi } from 'vitest'
import type { AppSettings, AppSettingsPatch } from '../../../shared/ipc-contract.js'
import { DEFAULT_UI_PREFS } from '../../../shared/ui-prefs.js'
import {
  createInputActions,
  INITIAL_INPUT_STATE,
  selectAudioOutput,
  selectMidiClockOut,
  selectMidiInput,
  selectTypingLayout,
  selectTypingOctave,
  selectTypingVelocity,
  selectXoneK2,
} from './input.js'
import { createStore } from './store.js'

const SAVED: AppSettings = {
  version: 1,
  autoBoot: true,
  midiInput: null,
  qwertyOctave: 2,
  typingVelocity: 100,
  typingLayout: 'piano',
  audioOutput: null,
  midiClockOut: null,
  xoneK2: { on: true, channel: 15 },
  rollLocks: {},
  ui: DEFAULT_UI_PREFS,
}

function setup() {
  let saved = SAVED
  const main = {
    getSettings: vi.fn(async () => saved),
    setSettings: vi.fn(async (patch: AppSettingsPatch) => {
      saved = { ...saved, ...patch }
      return saved
    }),
  }
  const store = createStore(INITIAL_INPUT_STATE)
  const actions = createInputActions(store, main)
  return { main, store, actions }
}

describe('input store', () => {
  it('plays the default octave until main’s settings load, then the saved one', async () => {
    const { store, actions } = setup()
    expect(selectTypingOctave(store.getState())).toBe(4)
    await actions.load()
    expect(selectTypingOctave(store.getState())).toBe(2)
    expect(store.getState().settings).toEqual(SAVED)
  })

  it('ignores an octave change before the settings load, so Z / X can’t overwrite the saved octave (#23 note 2)', async () => {
    const { main, store, actions } = setup()
    actions.setOctave(5)
    expect(main.setSettings).not.toHaveBeenCalled()
    await actions.load()
    expect(selectTypingOctave(store.getState())).toBe(2)
  })

  it('shows an octave change at once and saves it', async () => {
    const { main, store, actions } = setup()
    await actions.load()
    actions.setOctave(3)
    actions.setOctave(1)
    expect(selectTypingOctave(store.getState())).toBe(1)
    expect(main.setSettings.mock.calls).toEqual([[{ qwertyOctave: 3 }], [{ qwertyOctave: 1 }]])
  })

  it('reports an octave main could not save, and keeps playing it', async () => {
    const { main, store, actions } = setup()
    await actions.load()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    main.setSettings.mockRejectedValueOnce(new Error('settings are read-only'))
    actions.setOctave(6)
    await vi.waitFor(() =>
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('settings are read-only')),
    )
    expect(selectTypingOctave(store.getState())).toBe(6)
    errors.mockRestore()
  })

  it('plays velocity 100 until main’s settings load, then the saved one (#163)', async () => {
    const { main, store, actions } = setup()
    main.getSettings.mockResolvedValueOnce({ ...SAVED, typingVelocity: 60 })
    expect(selectTypingVelocity(store.getState())).toBe(100)
    await actions.load()
    expect(selectTypingVelocity(store.getState())).toBe(60)
  })

  it('shows a velocity change at once and saves it; ignored before the settings load (#163)', async () => {
    const { main, store, actions } = setup()
    actions.setVelocity(40)
    expect(main.setSettings).not.toHaveBeenCalled()
    await actions.load()
    actions.setVelocity(80)
    expect(selectTypingVelocity(store.getState())).toBe(80)
    expect(main.setSettings.mock.calls).toEqual([[{ typingVelocity: 80 }]])
  })

  it('reports a velocity main could not save, and keeps playing it (#163)', async () => {
    const { main, store, actions } = setup()
    await actions.load()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    main.setSettings.mockRejectedValueOnce(new Error('settings are read-only'))
    actions.setVelocity(127)
    await vi.waitFor(() =>
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('typing velocity')),
    )
    expect(selectTypingVelocity(store.getState())).toBe(127)
    errors.mockRestore()
  })

  it('plays Piano until main’s settings load, then the saved layout (#166)', async () => {
    const { main, store, actions } = setup()
    main.getSettings.mockResolvedValueOnce({ ...SAVED, typingLayout: 'wicki' })
    expect(selectTypingLayout(store.getState())).toBe('piano')
    await actions.load()
    expect(selectTypingLayout(store.getState())).toBe('wicki')
  })

  it('shows a layout pick at once and saves it; ignored before the settings load (#166)', async () => {
    const { main, store, actions } = setup()
    actions.setTypingLayout('fourths')
    expect(main.setSettings).not.toHaveBeenCalled()
    await actions.load()
    actions.setTypingLayout('fourths')
    expect(selectTypingLayout(store.getState())).toBe('fourths')
    expect(main.setSettings.mock.calls).toEqual([[{ typingLayout: 'fourths' }]])
  })

  it('reports a layout main could not save, and keeps playing it (#166)', async () => {
    const { main, store, actions } = setup()
    await actions.load()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    main.setSettings.mockRejectedValueOnce(new Error('settings are read-only'))
    actions.setTypingLayout('wicki')
    await vi.waitFor(() =>
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('typing layout')),
    )
    expect(selectTypingLayout(store.getState())).toBe('wicki')
    errors.mockRestore()
  })

  it('the MIDI input: unknown until the settings load, then the saved one (null = all inputs)', async () => {
    const { store, actions } = setup()
    expect(selectMidiInput(store.getState())).toBeUndefined()
    await actions.load()
    expect(selectMidiInput(store.getState())).toBeNull()
  })

  it('shows a MIDI input choice at once and saves it; ignored before the settings load', async () => {
    const { main, store, actions } = setup()
    actions.setMidiInput('in-early')
    expect(main.setSettings).not.toHaveBeenCalled()
    await actions.load()
    actions.setMidiInput('in-1')
    expect(selectMidiInput(store.getState())).toBe('in-1')
    actions.setMidiInput(null)
    expect(selectMidiInput(store.getState())).toBeNull()
    expect(main.setSettings.mock.calls).toEqual([[{ midiInput: 'in-1' }], [{ midiInput: null }]])
  })

  it('the MIDI clock output (#134): unknown until the settings load, then saved at once; null is off', async () => {
    const { main, store, actions } = setup()
    expect(selectMidiClockOut(store.getState())).toBeUndefined()
    actions.setMidiClockOut('out-early')
    expect(main.setSettings).not.toHaveBeenCalled()
    await actions.load()
    expect(selectMidiClockOut(store.getState())).toBeNull()
    actions.setMidiClockOut('out-1')
    expect(selectMidiClockOut(store.getState())).toBe('out-1')
    actions.setMidiClockOut(null)
    expect(selectMidiClockOut(store.getState())).toBeNull()
    expect(main.setSettings.mock.calls).toEqual([
      [{ midiClockOut: 'out-1' }],
      [{ midiClockOut: null }],
    ])
  })

  it('changes the Xone:K2 setting a part at a time: shown at once, saved whole, nothing before the load', async () => {
    const { main, store, actions } = setup()
    expect(selectXoneK2(store.getState())).toBeUndefined()
    actions.setXoneK2({ on: false })
    expect(main.setSettings).not.toHaveBeenCalled()
    await actions.load()
    expect(selectXoneK2(store.getState())).toEqual({ on: true, channel: 15 })
    actions.setXoneK2({ channel: 3 })
    expect(selectXoneK2(store.getState())).toEqual({ on: true, channel: 3 })
    actions.setXoneK2({ on: false })
    expect(main.setSettings.mock.calls).toEqual([
      [{ xoneK2: { on: true, channel: 3 } }],
      [{ xoneK2: { on: false, channel: 3 } }],
    ])
  })

  it('reports a MIDI input main could not save, and keeps playing it', async () => {
    const { main, store, actions } = setup()
    await actions.load()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    main.setSettings.mockRejectedValueOnce(new Error('settings are read-only'))
    actions.setMidiInput('in-2')
    await vi.waitFor(() =>
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('settings are read-only')),
    )
    expect(selectMidiInput(store.getState())).toBe('in-2')
    errors.mockRestore()
  })

  it('shows the auto-boot main holds: its answer, or a fresh read when it refuses the change', async () => {
    const { main, store, actions } = setup()
    await actions.load()
    await actions.setAutoBoot(false)
    expect(store.getState().settings?.autoBoot).toBe(false)

    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    main.setSettings.mockRejectedValueOnce(new Error('invalid patch'))
    await actions.setAutoBoot(true)
    expect(store.getState().settings?.autoBoot).toBe(false)
    expect(main.getSettings).toHaveBeenCalledTimes(2)
    // Reported like the octave and the MIDI input, not swallowed.
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('invalid patch'))
    errors.mockRestore()
  })

  it('keeps roll locks shown since when an older settings answer lands (#142)', async () => {
    const { main, store, actions } = setup()
    await actions.load()
    let answer: (settings: typeof SAVED) => void = () => {}
    main.setSettings.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    const saving = actions.setAutoBoot(false)
    actions.setRollLocks({ fm: ['tone'] })
    // Main answered the auto-boot patch before it took the locks.
    answer({ ...SAVED, autoBoot: false })
    await saving
    expect(store.getState().settings?.autoBoot).toBe(false)
    expect(store.getState().settings?.rollLocks).toEqual({ fm: ['tone'] })
  })

  it('keeps a velocity, octave, MIDI input and typing layout shown since when an older settings answer lands (#163, #166)', async () => {
    const { main, store, actions } = setup()
    await actions.load()
    let answer: (settings: typeof SAVED) => void = () => {}
    main.setSettings.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    const saving = actions.setAutoBoot(false)
    actions.setVelocity(127)
    actions.setOctave(5)
    actions.setMidiInput('port-1')
    actions.setTypingLayout('wicki')
    // Main answered the auto-boot patch before it took the others.
    answer({ ...SAVED, autoBoot: false })
    await saving
    expect(store.getState().settings?.autoBoot).toBe(false)
    expect(selectTypingLayout(store.getState())).toBe('wicki')
    expect(selectTypingVelocity(store.getState())).toBe(127)
    expect(selectTypingOctave(store.getState())).toBe(5)
    expect(selectMidiInput(store.getState())).toBe('port-1')
  })

  it('shows the audio output main holds once it answers — the pick waits for main (#65)', async () => {
    const { main, store, actions } = setup()
    await actions.load()
    const saving = actions.setAudioOutput('BlackHole 16ch')
    // Not shown before main confirms: main reboots SC onto it.
    expect(store.getState().settings?.audioOutput).toBeNull()
    await saving
    expect(main.setSettings).toHaveBeenCalledWith({ audioOutput: 'BlackHole 16ch' })
    expect(selectAudioOutput(store.getState())).toBe('BlackHole 16ch')
    await actions.setAudioOutput(null)
    expect(selectAudioOutput(store.getState())).toBeNull()
  })

  it('a refused audio output shows what main still holds, and says why', async () => {
    const { main, store, actions } = setup()
    await actions.load()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    main.setSettings.mockRejectedValueOnce(new Error('invalid patch'))
    await actions.setAudioOutput('X')
    expect(selectAudioOutput(store.getState())).toBeNull()
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('invalid patch'))
    errors.mockRestore()
  })

  it('reads no audio output until the settings load', () => {
    const { store } = setup()
    expect(selectAudioOutput(store.getState())).toBeUndefined()
  })
})
