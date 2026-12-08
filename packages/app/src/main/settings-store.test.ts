import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_UI_PREFS } from '../shared/ui-prefs.js'
import { autoBootEnabled, SettingsStore, settingsPath } from './settings-store.js'

let dir: string
let path: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-settings-'))
  path = join(dir, 'settings.json')
})

afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

describe('SettingsStore', () => {
  it('starts a first launch from the defaults: auto-boot on, all MIDI inputs, octave 4', async () => {
    const store = await SettingsStore.open(path)

    expect(store.get()).toEqual({
      version: 1,
      autoBoot: true,
      midiInput: null,
      qwertyOctave: 4,
      typingVelocity: 100,
      typingLayout: 'piano',
      audioOutput: null,
      midiClockOut: null,
      xoneK2: { on: true, channel: 15 },
      rollLocks: {},
      ui: DEFAULT_UI_PREFS,
    })
    expect(store.loadOutcome).toEqual({ status: 'missing' })
  })

  it('reads saved settings back', async () => {
    await writeFile(
      path,
      JSON.stringify({ version: 1, autoBoot: false, midiInput: 'IAC Bus 1', qwertyOctave: 2 }),
    )

    const store = await SettingsStore.open(path)

    expect(store.get()).toEqual({
      version: 1,
      autoBoot: false,
      midiInput: 'IAC Bus 1',
      qwertyOctave: 2,
      typingVelocity: 100,
      typingLayout: 'piano',
      audioOutput: null,
      midiClockOut: null,
      xoneK2: { on: true, channel: 15 },
      rollLocks: {},
      ui: DEFAULT_UI_PREFS,
    })
  })

  it('round-trips a pinned audio output, and null for the system default (#65)', async () => {
    const store = await SettingsStore.open(path)

    expect(store.update({ audioOutput: 'BlackHole 16ch' }).audioOutput).toBe('BlackHole 16ch')
    await store.flush()
    expect((await SettingsStore.open(path)).get().audioOutput).toBe('BlackHole 16ch')

    expect(store.update({ audioOutput: null }).audioOutput).toBeNull()
    await store.flush()
    expect((await SettingsStore.open(path)).get().audioOutput).toBeNull()
  })

  it('loads a file from before the audio output setting as the system default (#65)', async () => {
    await writeFile(
      path,
      JSON.stringify({ version: 1, autoBoot: false, midiInput: 'IAC Bus 1', qwertyOctave: 2 }),
    )

    const store = await SettingsStore.open(path)

    expect(store.get().audioOutput).toBeNull()
    expect(store.loadOutcome.status).not.toBe('quarantined')
  })

  it('fills fields an older file lacks with their defaults', async () => {
    await writeFile(path, JSON.stringify({ version: 1, autoBoot: false }))

    const store = await SettingsStore.open(path)

    expect(store.get()).toEqual({
      version: 1,
      autoBoot: false,
      midiInput: null,
      qwertyOctave: 4,
      typingVelocity: 100,
      typingLayout: 'piano',
      audioOutput: null,
      midiClockOut: null,
      xoneK2: { on: true, channel: 15 },
      rollLocks: {},
      ui: DEFAULT_UI_PREFS,
    })
  })

  it('sets a corrupt settings file aside and starts from the defaults', async () => {
    await writeFile(path, '{"version": 1, "autoBoot": fal')

    const store = await SettingsStore.open(path)

    expect(store.get().autoBoot).toBe(true)
    expect(store.loadOutcome).toMatchObject({ status: 'quarantined', reason: 'corrupt' })
    expect(await readdir(dir)).toEqual([expect.stringMatching(/^settings\.json\.corrupt-/)])
  })

  it('sets aside a file whose values are out of range', async () => {
    await writeFile(path, JSON.stringify({ version: 1, autoBoot: true, qwertyOctave: 40 }))

    const store = await SettingsStore.open(path)

    expect(store.get().qwertyOctave).toBe(4)
    expect(store.loadOutcome).toMatchObject({ status: 'quarantined', reason: 'invalid' })
  })

  it('merges an update, returns the result, and persists it on flush', async () => {
    const store = await SettingsStore.open(path)

    const next = store.update({ autoBoot: false, qwertyOctave: 3 })
    await store.flush()

    expect(next).toEqual({
      version: 1,
      autoBoot: false,
      midiInput: null,
      qwertyOctave: 3,
      typingVelocity: 100,
      typingLayout: 'piano',
      audioOutput: null,
      midiClockOut: null,
      xoneK2: { on: true, channel: 15 },
      rollLocks: {},
      ui: DEFAULT_UI_PREFS,
    })
    expect(store.get()).toEqual(next)
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(next)
    expect((await SettingsStore.open(path)).get()).toEqual(next)
  })

  it('clears the MIDI input back to all inputs with null', async () => {
    const store = await SettingsStore.open(path)
    store.update({ midiInput: 'IAC Bus 1' })

    expect(store.update({ midiInput: null }).midiInput).toBeNull()
  })

  it('keeps the Xone:K2 layout’s setting: on, channel 15 by default, replaced whole, read tolerantly', async () => {
    const store = await SettingsStore.open(path)
    expect(store.get().xoneK2).toEqual({ on: true, channel: 15 })
    store.update({ xoneK2: { on: false, channel: 3 } })
    await store.flush()
    expect((await SettingsStore.open(path)).get().xoneK2).toEqual({ on: false, channel: 3 })
    for (const bad of [
      { on: true },
      { on: true, channel: 0 },
      { on: 1, channel: 3 },
      { on: true, channel: 3, port: 'x' },
    ]) {
      expect(() => store.update({ xoneK2: bad as never })).toThrow()
    }
    // A hand-edited file is never set aside for it: what can't be read takes its default.
    await store.flush()
    const raw = JSON.parse(await readFile(path, 'utf8'))
    await writeFile(path, JSON.stringify({ ...raw, xoneK2: { on: false, channel: 99 } }))
    expect((await SettingsStore.open(path)).get().xoneK2).toEqual({ on: false, channel: 15 })
  })

  it('keeps the MIDI clock output (#134) apart from the input: off by default, an id, back to off with null', async () => {
    const store = await SettingsStore.open(path)
    expect(store.get().midiClockOut).toBeNull()
    store.update({ midiClockOut: 'IAC Bus 1 out' })
    await store.flush()
    expect((await SettingsStore.open(path)).get()).toMatchObject({
      midiClockOut: 'IAC Bus 1 out',
      midiInput: null,
    })
    expect(store.update({ midiClockOut: null }).midiClockOut).toBeNull()
  })

  it.each([
    ['a wrong type', { autoBoot: 'yes' }],
    ['a fractional octave', { qwertyOctave: 3.5 }],
    ['an octave above the MIDI range', { qwertyOctave: 9 }],
    ['an octave below the MIDI range', { qwertyOctave: -2 }],
    ['an empty MIDI input name', { midiInput: '' }],
    ['an empty MIDI clock output id', { midiClockOut: '' }],
    ['a non-string MIDI clock output', { midiClockOut: 3 }],
    ['an explicit undefined MIDI clock output', structuredClone({ midiClockOut: undefined })],
    ['an empty audio output name', { audioOutput: '' }],
    ['a non-string audio output', { audioOutput: 3 }],
    ['an explicit undefined audio output', structuredClone({ audioOutput: undefined })],
    ['an unknown key', { theme: 'light' }],
    ['the version', { version: 2 }],
    ['a non-object', 'autoBoot=false'],
    // IPC structured-clones the patch, which keeps a key whose value is undefined.
    ['an explicit undefined autoBoot', structuredClone({ autoBoot: undefined })],
    ['an explicit undefined MIDI input', structuredClone({ midiInput: undefined })],
    ['an explicit undefined octave', structuredClone({ qwertyOctave: undefined })],
    [
      'one good field beside an undefined one',
      structuredClone({ autoBoot: false, qwertyOctave: undefined }),
    ],
  ])('rejects an update with %s and keeps the current settings', async (_label, patch) => {
    const store = await SettingsStore.open(path)

    expect(() => store.update(patch)).toThrow()
    await store.flush()

    expect(store.get()).toEqual({
      version: 1,
      autoBoot: true,
      midiInput: null,
      qwertyOctave: 4,
      typingVelocity: 100,
      typingLayout: 'piano',
      audioOutput: null,
      midiClockOut: null,
      xoneK2: { on: true, channel: 15 },
      rollLocks: {},
      ui: DEFAULT_UI_PREFS,
    })
    expect(existsSync(path)).toBe(false)
  })

  it('keeps a saved auto-boot off when an update sends it as undefined', async () => {
    const store = await SettingsStore.open(path)
    store.update({ autoBoot: false })
    await store.flush()

    expect(() => store.update(structuredClone({ autoBoot: undefined }))).toThrow()
    await store.flush()

    expect(store.get().autoBoot).toBe(false)
    expect((await SettingsStore.open(path)).get().autoBoot).toBe(false)
  })

  // root reads a 000 file anyway, so the load would succeed and prove nothing.
  it.skipIf(process.getuid?.() === 0)(
    'never overwrites a settings file it could not read (EACCES on the file, the dir writable)',
    async () => {
      const saved = `${JSON.stringify({ version: 1, autoBoot: false, midiInput: 'IAC Bus 1', qwertyOctave: 2 })}\n`
      await writeFile(path, saved)
      await chmod(path, 0o000)
      const { ino } = await stat(path) // a rename over the file would change it

      try {
        const store = await SettingsStore.open(path)
        expect(store.loadOutcome.status).toBe('unreadable')
        expect(store.readOnly).toBe(true)
        // The session still works from memory…
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        expect(store.update({ qwertyOctave: 6 }).qwertyOctave).toBe(6)
        // …past the writer's 250 ms debounce window, the change is still held, unwritten…
        vi.advanceTimersByTime(250 + 1)
        // (A real wait: a write the timer started does its I/O — mkdir, open, write,
        // sync, close — before its rename, so a check one turn later is too soon.)
        vi.useRealTimers()
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(await readdir(dir)).toEqual(['settings.json'])
        expect((await stat(path)).ino).toBe(ino)
        // …so quitting says it was not saved, and the user's file survives.
        await expect(store.flush()).rejects.toThrow(/not saved/)
      } finally {
        await chmod(path, 0o644)
      }
      expect(await readFile(path, 'utf8')).toBe(saved)
    },
  )
})

describe('settingsPath', () => {
  it('lives in USYN_APP_SUPPORT_DIR when it is set', () => {
    expect(settingsPath({ USYN_APP_SUPPORT_DIR: '/tmp/usyn-hermetic' })).toBe(
      '/tmp/usyn-hermetic/settings.json',
    )
  })

  it('resolves a relative USYN_APP_SUPPORT_DIR against the working directory', () => {
    expect(settingsPath({ USYN_APP_SUPPORT_DIR: '.run/app' })).toBe(
      join(process.cwd(), '.run/app/settings.json'),
    )
  })

  it.each([
    ['unset', {}],
    ['empty', { USYN_APP_SUPPORT_DIR: '' }],
  ])('falls back to the default app-support dir when the override is %s', (_label, env) => {
    expect(settingsPath(env)).toBe(
      join(homedir(), 'Library', 'Application Support', 'ultimate-synthesizer', 'settings.json'),
    )
  })
})

describe('autoBootEnabled', () => {
  const on = {
    version: 1,
    autoBoot: true,
    midiInput: null,
    qwertyOctave: 4,
    typingVelocity: 100,
    typingLayout: 'piano',
    audioOutput: null,
    midiClockOut: null,
    xoneK2: { on: true, channel: 15 },
    rollLocks: {},
    ui: DEFAULT_UI_PREFS,
  } as const
  const off = { ...on, autoBoot: false }

  it.each([
    ['boots: on in settings, no override', on, {}, true],
    ['stays off: off in settings', off, {}, false],
    ['stays off: USYN_NO_AUTOBOOT=1', on, { USYN_NO_AUTOBOOT: '1' }, false],
    ['stays off: USYN_NO_AUTOBOOT=true', on, { USYN_NO_AUTOBOOT: 'true' }, false],
    ['stays off: USYN_NO_AUTOBOOT=TRUE', on, { USYN_NO_AUTOBOOT: 'TRUE' }, false],
    ['boots: USYN_NO_AUTOBOOT=0', on, { USYN_NO_AUTOBOOT: '0' }, true],
    ['boots: USYN_NO_AUTOBOOT empty', on, { USYN_NO_AUTOBOOT: '' }, true],
  ])('%s', (_label, settings, env, expected) => {
    expect(autoBootEnabled(settings, env)).toBe(expected)
  })
})

describe('rollLocks (#142)', () => {
  it('an older file has none; a patch replaces the whole record and is kept across a reopen', async () => {
    await writeFile(path, JSON.stringify({ version: 1, autoBoot: false }))
    const store = await SettingsStore.open(path)
    expect(store.get().rollLocks).toEqual({})
    store.update({ rollLocks: { fm: ['tone'], physical: [] } })
    store.update({ rollLocks: { fm: ['tone', 'env'] } })
    await store.flush()
    expect((await SettingsStore.open(path)).get().rollLocks).toEqual({ fm: ['tone', 'env'] })
  })

  it('reads locks tolerantly, never setting the file aside for them; a patch is checked strictly', async () => {
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        autoBoot: false,
        rollLocks: { fm: ['amp', 'fx'], kazoo: ['tone'] },
        ui: DEFAULT_UI_PREFS,
      }),
    )
    const store = await SettingsStore.open(path)
    expect(store.get()).toMatchObject({ autoBoot: false, rollLocks: { fm: ['amp'] } })
    expect(() => store.update({ rollLocks: { fm: ['fx'] } })).toThrow()
    expect(() => store.update({ rollLocks: { kazoo: ['tone'] } })).toThrow()
    expect(store.get().rollLocks).toEqual({ fm: ['amp'] })
  })
})

describe('typingVelocity (#163)', () => {
  it('an older file plays at 100; a patch moves it and is kept across a reopen', async () => {
    await writeFile(path, JSON.stringify({ version: 1, autoBoot: false }))
    const store = await SettingsStore.open(path)
    expect(store.get().typingVelocity).toBe(100)
    expect(store.update({ typingVelocity: 40 }).typingVelocity).toBe(40)
    await store.flush()
    expect((await SettingsStore.open(path)).get().typingVelocity).toBe(40)
  })

  it.each([
    ['off the ladder', 90],
    ['above MIDI', 200],
    ['not a number', 'loud'],
    ['null', null],
  ])('reads a velocity %s as 100, never setting the file aside for it', async (_name, value) => {
    await writeFile(
      path,
      JSON.stringify({ version: 1, autoBoot: false, qwertyOctave: 2, typingVelocity: value }),
    )
    const store = await SettingsStore.open(path)
    expect(store.get()).toMatchObject({ autoBoot: false, qwertyOctave: 2, typingVelocity: 100 })
    expect(store.loadOutcome).not.toMatchObject({ status: 'quarantined' })
  })

  it.each([[90], [0], [128], [100.5], ['100']])(
    'a patch takes only a rung of the ladder (refuses %s)',
    async (value) => {
      const store = await SettingsStore.open(path)
      expect(() => store.update({ typingVelocity: value })).toThrow()
      expect(store.get().typingVelocity).toBe(100)
    },
  )
})

describe('typingLayout (#166)', () => {
  it('an older file plays Piano; a patch moves it and is kept across a reopen', async () => {
    await writeFile(path, JSON.stringify({ version: 1, autoBoot: false }))
    const store = await SettingsStore.open(path)
    expect(store.get().typingLayout).toBe('piano')
    expect(store.update({ typingLayout: 'wicki' }).typingLayout).toBe('wicki')
    await store.flush()
    expect((await SettingsStore.open(path)).get().typingLayout).toBe('wicki')
    store.update({ typingLayout: 'fourths' })
    await store.flush()
    expect((await SettingsStore.open(path)).get().typingLayout).toBe('fourths')
  })

  it.each([
    ['unknown', 'dvorak'],
    ['not a string', 3],
    ['null', null],
  ])('reads a layout %s as Piano, never setting the file aside for it', async (_name, value) => {
    await writeFile(
      path,
      JSON.stringify({ version: 1, autoBoot: false, qwertyOctave: 2, typingLayout: value }),
    )
    const store = await SettingsStore.open(path)
    expect(store.get()).toMatchObject({ autoBoot: false, qwertyOctave: 2, typingLayout: 'piano' })
    expect(store.loadOutcome).not.toMatchObject({ status: 'quarantined' })
  })

  it.each([['dvorak'], ['Piano'], [0], [null]])(
    'a patch takes only a known layout (refuses %s)',
    async (value) => {
      const store = await SettingsStore.open(path)
      expect(() => store.update({ typingLayout: value })).toThrow()
      expect(() => store.update(structuredClone({ typingLayout: undefined }))).toThrow()
      expect(store.get().typingLayout).toBe('piano')
    },
  )
})
