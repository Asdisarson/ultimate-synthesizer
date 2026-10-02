import { describe, expect, it, vi } from 'vitest'
import type { AppSettings, AppSettingsPatch } from '../../../shared/ipc-contract.js'
import { createInputActions, INITIAL_INPUT_STATE, selectTypingOctave } from './input.js'
import { createStore } from './store.js'

const SAVED: AppSettings = { version: 1, autoBoot: true, midiInput: null, qwertyOctave: 2 }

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

  it('shows the auto-boot main holds: its answer, or a fresh read when it refuses the change', async () => {
    const { main, store, actions } = setup()
    await actions.load()
    await actions.setAutoBoot(false)
    expect(store.getState().settings?.autoBoot).toBe(false)

    main.setSettings.mockRejectedValueOnce(new Error('invalid patch'))
    await actions.setAutoBoot(true)
    expect(store.getState().settings?.autoBoot).toBe(false)
    expect(main.getSettings).toHaveBeenCalledTimes(2)
  })
})
