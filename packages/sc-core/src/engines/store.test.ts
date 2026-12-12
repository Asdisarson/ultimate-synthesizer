import { existsSync } from 'node:fs'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_EFFECTS, isDefaultEffects } from './mix/effects-block.js'
import { DEFAULT_MIX, DEFAULT_MIX_STRIP, pedalMappingNotice } from './mix/mix-block.js'
import { DEFAULT_PERFORMANCE } from './perform/schema.js'
import { EngineStore, type EngineStoreOptions, PRESETS_FILE, STATE_FILE } from './store.js'

/**
 * EngineStore on a real temp dir. Every store here debounces for a minute, so
 * nothing reaches the disk unless `flush()` or `dispose()` writes it — a test
 * that sees a file proves the flush, not a timer that happened to fire.
 * Expected values are read off catalog.ts by hand.
 */

/**
 * Pass-through fs with hooks (reset after every test): run code just before a
 * rename lands, or before a file is opened — awaited, so it can hold the open.
 */
const fsHooks = vi.hoisted(() => ({
  beforeRename: null as ((from: string, to: string) => void) | null,
  beforeOpen: null as ((path: string) => void | Promise<void>) | null,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      fsHooks.beforeRename?.(String(from), String(to))
      return actual.rename(from, to)
    },
    open: (async (path: string, ...rest: unknown[]) => {
      await fsHooks.beforeOpen?.(String(path))
      return (actual.open as (...args: unknown[]) => unknown)(path, ...rest)
    }) as typeof actual.open,
  }
})

let dir: string
let stores: EngineStore[]
let errors: Error[]
const unlocked: string[] = []

const NOW = new Date('2026-10-01T12:00:00.000Z')

/** The subtractive engine's catalog defaults. */
const SUBTRACTIVE_DEFAULTS = {
  shape: 0,
  pw: 0.5,
  detune: 7,
  unison: 2,
  spread: 0,
  sub: 0.3,
  noise: 0,
  sync: 0,
  syncRatio: 2,
  syncEnv: 0.5,
  cutoff: 2000,
  res: 0.2,
  envAmt: 0.3,
  keyTrack: 0.5,
  attack: 0.01,
  decay: 0.3,
  sustain: 0.7,
  release: 0.4,
  level: 0,
  slew: 0.03,
}

/** "Acid Bass": its overrides on the defaults above. */
const ACID_BASS = {
  ...SUBTRACTIVE_DEFAULTS,
  detune: 0,
  sub: 0.4,
  cutoff: 250,
  res: 0.85,
  envAmt: 0.8,
  keyTrack: 0.2,
  attack: 0.002,
  decay: 0.25,
  sustain: 0.2,
  release: 0.08,
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-engine-store-'))
  stores = []
  errors = []
})

afterEach(async () => {
  fsHooks.beforeRename = null
  fsHooks.beforeOpen = null
  for (const store of stores) await store.dispose().catch(() => {})
  for (const path of unlocked.splice(0)) await chmod(path, 0o644).catch(() => {})
  await rm(dir, { recursive: true, force: true })
})

async function open(opts: EngineStoreOptions = {}): Promise<EngineStore> {
  const store = await EngineStore.open(dir, {
    debounceMs: 60_000,
    onError: (err) => errors.push(err),
    now: () => NOW,
    ...opts,
  })
  stores.push(store)
  return store
}

async function readJson(name: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(dir, name), 'utf8')) as Record<string, unknown>
}

async function writeJson(name: string, value: unknown): Promise<void> {
  await writeFile(join(dir, name), JSON.stringify(value), 'utf8')
}

async function corruptCopies(): Promise<string[]> {
  return (await readdir(dir)).filter((name) => name.includes('.corrupt-'))
}

/** The engine's user preset names, as the store lists them. */
function userNames(
  store: EngineStore,
  engine: 'subtractive' | 'fm' | 'sampler' = 'subtractive',
): string[] {
  return store.presets(engine).user.map((preset) => preset.name)
}

/** Make `name` unreadable (EACCES) until the test ends. */
async function lock(name: string): Promise<void> {
  const path = join(dir, name)
  await chmod(path, 0o000)
  unlocked.push(path)
}

describe('EngineStore.open', () => {
  it('starts from the catalog defaults when there are no files, and writes none on its own', async () => {
    const store = await open()
    expect(store.loadOutcome).toEqual({
      state: { status: 'missing' },
      presets: { status: 'missing' },
    })
    expect(store.activeEngine).toBe('subtractive')
    expect(store.params('subtractive')).toEqual(SUBTRACTIVE_DEFAULTS)
    expect(store.samplePath('sampler')).toBeNull()
    expect(store.status('subtractive')).toEqual({ name: null, factory: false, dirty: false })
    expect(store.readOnly).toBe(false)
    store.setParams('subtractive', { cutoff: 900 })
    expect(existsSync(join(dir, STATE_FILE))).toBe(false)
  })

  it('round-trips the active engine, params, preset and sample through its two files', async () => {
    const first = await open()
    first.setActiveEngine('fm')
    first.setParams('fm', { index: 7 })
    first.setSamplePath('sampler', '/samples/voice.wav')
    first.setParams('subtractive', { cutoff: 900 })
    first.savePreset('subtractive', 'Dark Saw')
    await first.dispose()

    const second = await open()
    expect(second.loadOutcome).toEqual({
      state: { status: 'loaded' },
      presets: { status: 'loaded' },
    })
    expect(second.activeEngine).toBe('fm')
    expect(second.params('fm').index).toBe(7)
    expect(second.params('subtractive')).toEqual({ ...SUBTRACTIVE_DEFAULTS, cutoff: 900 })
    expect(second.samplePath('sampler')).toBe('/samples/voice.wav')
    expect(second.status('subtractive')).toEqual({ name: 'Dark Saw', factory: false, dirty: false })
    expect(second.presets('subtractive').user).toEqual([
      {
        name: 'Dark Saw',
        factory: false,
        params: { ...SUBTRACTIVE_DEFAULTS, cutoff: 900 },
        performance: DEFAULT_PERFORMANCE,
        effects: DEFAULT_EFFECTS,
        updatedAt: NOW.toISOString(),
      },
    ])
  })

  it('dispose writes what the debounce window still held', async () => {
    const store = await open()
    store.setParams('subtractive', { cutoff: 900 })
    store.savePreset('subtractive', 'Held')
    expect(existsSync(join(dir, STATE_FILE))).toBe(false)
    expect(existsSync(join(dir, PRESETS_FILE))).toBe(false)
    await store.dispose()
    const state = await readJson(STATE_FILE)
    expect(state).toMatchObject({
      version: 1,
      activeEngine: 'subtractive',
      engines: { subtractive: { params: { cutoff: 900 }, preset: 'Held' } },
    })
    expect(await readJson(PRESETS_FILE)).toMatchObject({
      version: 1,
      user: { subtractive: [{ name: 'Held', params: { cutoff: 900 } }] },
    })
  })

  it('saves on its own once the debounce window passes', async () => {
    const store = await open({ debounceMs: 10 })
    store.setParams('subtractive', { cutoff: 900 })
    const deadline = Date.now() + 2000
    while (!existsSync(join(dir, STATE_FILE)) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(await readJson(STATE_FILE)).toMatchObject({
      engines: { subtractive: { params: { cutoff: 900 } } },
    })
  })

  it('state.json holds the active engine and each engine’s params, preset and sample — nothing else', async () => {
    const store = await open()
    store.setSamplePath('granular', '/samples/texture.wav')
    await store.flush()
    const state = await readJson(STATE_FILE)
    expect(Object.keys(state).sort()).toEqual(['activeEngine', 'engines', 'version'])
    const engines = state.engines as Record<string, Record<string, unknown>>
    expect(Object.keys(engines)).toEqual([
      'subtractive',
      'fm',
      'wavetable',
      'additive',
      'sampler',
      'granular',
      'physical',
      'vowel',
      'drum',
      'organ',
      'fm4',
    ])
    expect(Object.keys(engines.subtractive ?? {}).sort()).toEqual(['params', 'preset'])
    expect(engines.granular).toEqual({
      params: expect.any(Object),
      preset: null,
      samplePath: '/samples/texture.wav',
    })
  })

  it('an in-memory store never touches the disk', async () => {
    const store = EngineStore.inMemory()
    expect(store.dir).toBeNull()
    store.setParams('subtractive', { cutoff: 900 })
    store.savePreset('subtractive', 'Scratch')
    await store.flush()
    await store.dispose()
    expect(await readdir(dir)).toEqual([])
    expect(store.params('subtractive').cutoff).toBe(900)
  })
})

describe('bad files', () => {
  it('sets a corrupt state.json aside and starts from the defaults', async () => {
    await writeFile(join(dir, STATE_FILE), '{"activeEngine": "fm", ', 'utf8')
    const store = await open()
    expect(store.loadOutcome.state).toMatchObject({ status: 'quarantined', reason: 'corrupt' })
    expect(store.activeEngine).toBe('subtractive')
    const [copy] = await corruptCopies()
    expect(copy).toMatch(/^state\.json\.corrupt-/)
    expect(await readFile(join(dir, copy as string), 'utf8')).toBe('{"activeEngine": "fm", ')
    expect(store.readOnly).toBe(false)
  })

  it('sets a corrupt presets.json aside and starts with no user presets', async () => {
    await writeFile(join(dir, PRESETS_FILE), 'not json', 'utf8')
    const store = await open()
    expect(store.loadOutcome.presets).toMatchObject({ status: 'quarantined', reason: 'corrupt' })
    expect(store.presets('subtractive').user).toEqual([])
    expect(await corruptCopies()).toEqual([expect.stringMatching(/^presets\.json\.corrupt-/)])
  })

  it('sets aside a file whose top level is not a store object, or a newer version', async () => {
    await writeJson(STATE_FILE, [{ activeEngine: 'fm' }])
    await writeJson(PRESETS_FILE, { version: 2, user: {} })
    const store = await open()
    expect(store.loadOutcome.state).toMatchObject({ status: 'quarantined', reason: 'invalid' })
    expect(store.loadOutcome.presets).toMatchObject({ status: 'quarantined', reason: 'invalid' })
    expect((await corruptCopies()).length).toBe(2)
  })

  it('never replaces a state.json it could not read: changes stay in memory and flush rejects', async () => {
    const original = JSON.stringify({ version: 1, activeEngine: 'fm', engines: {} })
    await writeFile(join(dir, STATE_FILE), original, 'utf8')
    await lock(STATE_FILE)
    const store = await open()
    expect(store.loadOutcome.state.status).toBe('unreadable')
    expect(store.readOnly).toBe(true)
    store.setParams('subtractive', { cutoff: 900 })
    expect(store.params('subtractive').cutoff).toBe(900)
    await expect(store.flush()).rejects.toThrow(/not saved/)
    await expect(store.dispose()).rejects.toThrow(/not saved/)
    await chmod(join(dir, STATE_FILE), 0o644)
    expect(await readFile(join(dir, STATE_FILE), 'utf8')).toBe(original)
    expect(errors.length).toBeGreaterThan(0)
  })

  it('refuses to save or delete user presets when presets.json could not be read', async () => {
    const original = JSON.stringify({
      version: 1,
      user: { subtractive: [{ name: 'Kept', params: {}, updatedAt: NOW.toISOString() }] },
    })
    await writeFile(join(dir, PRESETS_FILE), original, 'utf8')
    await lock(PRESETS_FILE)
    const store = await open()
    expect(store.loadOutcome.presets.status).toBe('unreadable')
    expect(() => store.savePreset('subtractive', 'New')).toThrow(
      /presets.*(read-only|could not be read)/i,
    )
    expect(store.presets('subtractive').user).toEqual([])
    expect(store.status('subtractive').name).toBeNull()
    await chmod(join(dir, PRESETS_FILE), 0o644)
    expect(await readFile(join(dir, PRESETS_FILE), 'utf8')).toBe(original)
  })
})

describe('preset references while presets.json cannot be read (#41)', () => {
  it('a slot keeps naming its user preset, and a knob move never writes preset: null', async () => {
    const presets = JSON.stringify({
      version: 1,
      user: { fm: [{ name: 'My Pad', params: { index: 4 }, updatedAt: NOW.toISOString() }] },
    })
    await writeFile(join(dir, PRESETS_FILE), presets, 'utf8')
    await writeJson(STATE_FILE, {
      version: 1,
      activeEngine: 'fm',
      engines: {
        fm: { params: { index: 4 }, preset: 'My Pad' },
        subtractive: { params: {}, preset: 'acid bass' },
        physical: { params: {}, preset: 'Gone Anyway' },
      },
    })
    await lock(PRESETS_FILE)
    const store = await open()
    expect(store.loadOutcome.presets.status).toBe('unreadable')
    store.setParams('fm', { index: 6 })
    store.setParams('subtractive', { cutoff: 900 })
    await store.flush()
    const state = (await readJson(STATE_FILE)) as {
      engines: Record<string, { preset: string | null; params: Record<string, number> }>
    }
    expect(state.engines.fm).toMatchObject({ preset: 'My Pad', params: { index: 6 } })
    // A factory reference is still the factory preset's own name.
    expect(state.engines.subtractive?.preset).toBe('Acid Bass')
    // Unknown, not gone: kept as stored too, for a later launch that can read presets.json.
    expect(state.engines.physical?.preset).toBe('Gone Anyway')

    // A later launch that can read presets.json finds the reference whole.
    await chmod(join(dir, PRESETS_FILE), 0o644)
    const next = await open()
    expect(next.status('fm')).toEqual({ name: 'My Pad', factory: false, dirty: true })
    expect(next.status('physical').name).toBeNull()
  })

  it('a presets.json that was read forgets a reference to a preset it does not hold, as before', async () => {
    await writeJson(PRESETS_FILE, { version: 1, user: {} })
    await writeJson(STATE_FILE, {
      version: 1,
      engines: { fm: { params: {}, preset: 'My Pad' } },
    })
    const store = await open()
    store.setParams('fm', { index: 6 })
    await store.flush()
    const state = (await readJson(STATE_FILE)) as {
      engines: Record<string, { preset: string | null }>
    }
    expect(state.engines.fm?.preset).toBeNull()
  })
})

describe('catalog drift', () => {
  it('drops params the catalog no longer has and gives new ones their defaults, in place', async () => {
    await writeJson(STATE_FILE, {
      version: 1,
      activeEngine: 'subtractive',
      engines: { subtractive: { params: { cutoff: 900, oldKnob: 3 }, preset: null } },
    })
    const store = await open()
    expect(store.loadOutcome.state).toEqual({ status: 'loaded' })
    expect(store.params('subtractive')).toEqual({ ...SUBTRACTIVE_DEFAULTS, cutoff: 900 })
    expect(await corruptCopies()).toEqual([])
    // The next save writes the normalized set back.
    store.setParams('fm', { index: 3 })
    await store.flush()
    const state = await readJson(STATE_FILE)
    const engines = state.engines as Record<string, { params: Record<string, number> }>
    expect(engines.subtractive?.params).toEqual({ ...SUBTRACTIVE_DEFAULTS, cutoff: 900 })
  })

  it('clamps a value whose range changed, and rounds whole-step params', async () => {
    await writeJson(STATE_FILE, {
      version: 1,
      engines: {
        subtractive: { params: { cutoff: 25_000, res: -0.5 } },
        additive: { params: { partials: 40 } },
        physical: { params: { model: 1.6 } },
      },
    })
    const store = await open()
    expect(store.loadOutcome.state).toEqual({ status: 'loaded' })
    expect(store.params('subtractive')).toMatchObject({ cutoff: 18_000, res: 0 })
    expect(store.params('additive').partials).toBe(32)
    expect(store.params('physical').model).toBe(2)
    expect(await corruptCopies()).toEqual([])
  })

  it('ignores an engine the catalog does not have (the file keeps its entry); an unknown active engine falls back to subtractive', async () => {
    await writeJson(STATE_FILE, {
      version: 1,
      activeEngine: 'theremin',
      engines: { theremin: { params: { wobble: 1 } }, fm: { params: { index: 9 } } },
    })
    const store = await open()
    expect(store.activeEngine).toBe('subtractive')
    expect(store.params('fm').index).toBe(9)
    store.setParams('fm', { index: 9 })
    await store.flush()
    // Not played, but not stripped: a newer build's engine survives this build's write (store-foreign.test.ts).
    expect((await readJson(STATE_FILE)).engines).toMatchObject({
      theremin: { params: { wobble: 1 } },
    })
  })

  it('tolerates wrong-typed fields without setting the file aside', async () => {
    await writeJson(STATE_FILE, {
      version: 1,
      activeEngine: 7,
      engines: {
        fm: 'garbage',
        subtractive: { params: [1, 2], preset: 42 },
        sampler: { params: { cutoff: 'bright' }, samplePath: 5 },
      },
    })
    const store = await open()
    expect(store.loadOutcome.state).toEqual({ status: 'loaded' })
    expect(store.activeEngine).toBe('subtractive')
    expect(store.params('subtractive')).toEqual(SUBTRACTIVE_DEFAULTS)
    expect(store.status('subtractive').name).toBeNull()
    expect(store.params('sampler').cutoff).toBe(12_000)
    expect(store.samplePath('sampler')).toBeNull()
  })

  it('keeps a sample path only on engines that play samples', async () => {
    await writeJson(STATE_FILE, {
      version: 1,
      engines: {
        fm: { params: {}, samplePath: '/x.wav' },
        sampler: { params: {}, samplePath: '/y.wav' },
      },
    })
    const store = await open()
    expect(store.samplePath('fm')).toBeNull()
    expect(store.samplePath('sampler')).toBe('/y.wav')
    expect(() => store.setSamplePath('fm', '/x.wav')).toThrow(/does not play samples/)
  })

  it('normalizes user presets the same way', async () => {
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: {
        subtractive: [
          { name: 'Old', params: { cutoff: 99_999, oldKnob: 1 }, updatedAt: NOW.toISOString() },
        ],
        theremin: [{ name: 'Gone', params: {}, updatedAt: NOW.toISOString() }],
      },
    })
    const store = await open()
    expect(store.presets('subtractive').user).toEqual([
      {
        name: 'Old',
        factory: false,
        params: { ...SUBTRACTIVE_DEFAULTS, cutoff: 18_000 },
        performance: DEFAULT_PERFORMANCE,
        effects: DEFAULT_EFFECTS,
        updatedAt: NOW.toISOString(),
      },
    ])
  })

  it('a preset that state.json names but presets.json lacks loads as no preset', async () => {
    await writeJson(STATE_FILE, {
      version: 1,
      engines: { subtractive: { params: { cutoff: 900 }, preset: 'Vanished' } },
    })
    const store = await open()
    expect(store.status('subtractive')).toEqual({ name: null, factory: false, dirty: false })
    // Forgotten, not just hidden: the next save writes no reference to it.
    store.setParams('subtractive', { cutoff: 901 })
    await store.flush()
    const engines = (await readJson(STATE_FILE)).engines as Record<string, { preset: unknown }>
    expect(engines.subtractive?.preset).toBeNull()
  })

  it('renames a user preset that a factory preset now shadows, instead of losing it', async () => {
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: {
        subtractive: [
          { name: 'acid bass', params: { cutoff: 600 }, updatedAt: NOW.toISOString() },
          { name: 'Acid Bass (user)', params: { cutoff: 700 }, updatedAt: NOW.toISOString() },
        ],
      },
    })
    const store = await open()
    const user = store.presets('subtractive').user
    expect(user.map((preset) => [preset.name, preset.params.cutoff])).toEqual([
      ['acid bass (user 2)', 600],
      ['Acid Bass (user)', 700],
    ])
  })

  it('renames a stored user preset that looks like a factory one (Cyrillic \u0410), instead of losing it (#41)', async () => {
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: {
        subtractive: [
          { name: '\u0410cid Bass', params: { cutoff: 600 }, updatedAt: NOW.toISOString() },
        ],
      },
    })
    const store = await open()
    expect(userNames(store)).toEqual(['\u0410cid Bass (user)'])
  })

  it('keeps the newest of two user presets whose names differ only in case', async () => {
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: {
        subtractive: [
          { name: 'Pad', params: { cutoff: 600 }, updatedAt: '2026-09-01T00:00:00.000Z' },
          { name: 'PAD', params: { cutoff: 700 }, updatedAt: '2026-09-02T00:00:00.000Z' },
          { name: 'pad', params: { cutoff: 800 }, updatedAt: '2026-08-01T00:00:00.000Z' },
        ],
      },
    })
    const store = await open()
    expect(store.presets('subtractive').user.map((p) => [p.name, p.params.cutoff])).toEqual([
      ['PAD', 700],
    ])
  })

  it('drops user presets whose name is unusable', async () => {
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: {
        subtractive: [
          { name: '   ', params: {}, updatedAt: NOW.toISOString() },
          { name: 'x'.repeat(65), params: {}, updatedAt: NOW.toISOString() },
          { name: 12, params: {}, updatedAt: NOW.toISOString() },
          'not a preset',
          { name: ' Fine ', params: {} },
        ],
      },
    })
    const store = await open()
    expect(store.presets('subtractive').user).toEqual([
      expect.objectContaining({ name: 'Fine', updatedAt: '1970-01-01T00:00:00.000Z' }),
    ])
  })
})

describe('presets', () => {
  it('lists the engine’s factory presets, then the user’s, with the current status', async () => {
    const store = await open()
    store.savePreset('subtractive', 'Mine')
    const listing = store.presets('subtractive')
    expect(listing.engine).toBe('subtractive')
    expect(listing.factory.map((preset) => preset.name)).toEqual([
      'Warm Pad',
      'Acid Bass',
      'Bright Lead',
    ])
    expect(listing.factory[1]).toEqual({
      name: 'Acid Bass',
      factory: true,
      params: ACID_BASS,
      performance: {
        ...DEFAULT_PERFORMANCE,
        arp: { ...DEFAULT_PERFORMANCE.arp, on: true, mode: 'up', division: '1/16' },
      },
      effects: DEFAULT_EFFECTS,
    })
    expect(listing.user.map((preset) => preset.name)).toEqual(['Mine'])
    expect(listing.current).toEqual({ name: 'Mine', factory: false, dirty: false })
  })

  it('loading a factory preset sets its full params — defaults plus its overrides', async () => {
    const store = await open()
    store.setParams('subtractive', { shape: 0.9, cutoff: 7000 })
    const loaded = store.loadPreset('subtractive', 'acid bass')
    expect(loaded.name).toBe('Acid Bass')
    expect(store.params('subtractive')).toEqual(ACID_BASS)
    expect(store.status('subtractive')).toEqual({ name: 'Acid Bass', factory: true, dirty: false })
  })

  it('loading a user preset replaces the params rather than merging them', async () => {
    const store = await open()
    store.setParams('subtractive', { cutoff: 900 })
    store.savePreset('subtractive', 'Dark')
    store.setParams('subtractive', { shape: 1, cutoff: 5000 })
    store.loadPreset('subtractive', 'Dark')
    expect(store.params('subtractive')).toEqual({ ...SUBTRACTIVE_DEFAULTS, cutoff: 900 })
  })

  it('saving under an existing user name (any case) overwrites that preset', async () => {
    let now = NOW
    const store = await open({ now: () => now })
    store.setParams('subtractive', { cutoff: 900 })
    store.savePreset('subtractive', 'My Pad')
    store.savePreset('subtractive', 'Other')
    store.setParams('subtractive', { cutoff: 1200 })
    now = new Date('2026-10-02T08:00:00.000Z')
    store.savePreset('subtractive', 'MY PAD')
    const user = store.presets('subtractive').user
    expect(user.map((preset) => [preset.name, preset.params.cutoff, preset.updatedAt])).toEqual([
      ['MY PAD', 1200, '2026-10-02T08:00:00.000Z'],
      ['Other', 900, NOW.toISOString()],
    ])
    expect(store.status('subtractive')).toEqual({ name: 'MY PAD', factory: false, dirty: false })
  })

  it('factory names are reserved: save and delete refuse them in any case', async () => {
    const store = await open()
    expect(() => store.savePreset('subtractive', 'warm pad')).toThrow(/factory/)
    expect(() => store.deletePreset('subtractive', 'Warm Pad')).toThrow(/factory/)
    expect(store.presets('subtractive').user).toEqual([])
    expect(store.presets('subtractive').factory.map((preset) => preset.name)).toContain('Warm Pad')
  })

  it('a name that looks like a factory one is refused too — Cyrillic, Greek, fullwidth or padded (#41)', async () => {
    const store = await open()
    for (const name of ['W\u0430rm P\u0430d', '\u0392ell', '\uff37arm Pad', 'Warm\u200b  Pad']) {
      const engine = name.includes('ell') ? 'fm' : 'subtractive'
      expect(() => store.savePreset(engine, name), JSON.stringify(name)).toThrow(
        /looks like .*factory preset '(Warm Pad|Bell)'/,
      )
    }
    expect(store.presets('subtractive').user).toEqual([])
    expect(store.presets('fm').user).toEqual([])
  })

  it('a name saved with invisible characters is stored without them (#41)', async () => {
    const store = await open()
    expect(store.savePreset('subtractive', '\u200bMy\u202e Pad\ufeff').name).toBe('My Pad')
    store.loadPreset('subtractive', 'my\u200b pad')
    expect(store.status('subtractive').name).toBe('My Pad')
  })

  it('a name reserved on one engine is free on another, and user names are per engine', async () => {
    const store = await open()
    store.savePreset('fm', 'Warm Pad')
    store.savePreset('subtractive', 'Shared')
    store.savePreset('fm', 'Shared')
    expect(store.presets('fm').user.map((preset) => preset.name)).toEqual(['Warm Pad', 'Shared'])
    expect(store.presets('subtractive').user.map((preset) => preset.name)).toEqual(['Shared'])
  })

  it('validates and trims the name it saves', async () => {
    const store = await open()
    expect(() => store.savePreset('subtractive', '  ')).toThrow(/name/)
    expect(() => store.savePreset('subtractive', 'x'.repeat(65))).toThrow(/64/)
    expect(store.savePreset('subtractive', '  Trimmed  ').name).toBe('Trimmed')
  })

  it('load and delete refuse a name the engine does not have', async () => {
    const store = await open()
    store.savePreset('fm', 'Only On FM')
    expect(() => store.loadPreset('subtractive', 'Only On FM')).toThrow(/no preset/)
    expect(() => store.loadPreset('subtractive', 'Bell')).toThrow(/no preset/)
    expect(() => store.deletePreset('subtractive', 'Only On FM')).toThrow(/no user preset/)
  })

  it('deleting the loaded preset leaves the params and clears the current preset; it stays deleted', async () => {
    const store = await open()
    store.setParams('subtractive', { cutoff: 900 })
    store.savePreset('subtractive', 'Doomed')
    store.deletePreset('subtractive', 'DOOMED')
    expect(store.presets('subtractive').user).toEqual([])
    expect(store.status('subtractive')).toEqual({ name: null, factory: false, dirty: false })
    expect(store.params('subtractive').cutoff).toBe(900)
    await store.dispose()
    const engines = (await readJson(STATE_FILE)).engines as Record<string, { preset: unknown }>
    expect(engines.subtractive?.preset).toBeNull()
    const reopened = await open()
    expect(reopened.presets('subtractive').user).toEqual([])
    expect(reopened.status('subtractive').name).toBeNull()
  })

  it('Init sets every param to its default and clears the current preset — no stale name for a later save (#27 note)', async () => {
    const store = await open()
    store.loadPreset('subtractive', 'Acid Bass')
    store.loadInit('subtractive')
    expect(store.params('subtractive')).toEqual(SUBTRACTIVE_DEFAULTS)
    expect(store.status('subtractive')).toEqual({ name: null, factory: false, dirty: false })
    // One edit after Init: still no preset, so nothing reads Acid Bass again.
    store.setParams('subtractive', { cutoff: 900 })
    expect(store.status('subtractive')).toEqual({ name: null, factory: false, dirty: false })
    await store.dispose()
    const engines = (await readJson(STATE_FILE)).engines as Record<
      string,
      { preset: unknown; params: Record<string, number> }
    >
    expect(engines.subtractive?.preset).toBeNull()
    expect(engines.subtractive?.params.cutoff).toBe(900)
  })

  it('Init leaves the other engines, the user presets and a sample engine’s sample alone', async () => {
    const store = await open()
    store.loadPreset('fm', 'Bell')
    store.savePreset('sampler', 'Mine')
    store.setSamplePath('sampler', '/tmp/voice.wav')
    store.loadInit('sampler')
    expect(store.status('fm').name).toBe('Bell')
    expect(userNames(store, 'sampler')).toEqual(['Mine'])
    expect(store.samplePath('sampler')).toBe('/tmp/voice.wav')
    expect(store.status('sampler').name).toBeNull()
  })

  it('deleting another preset leaves the current one alone', async () => {
    const store = await open()
    store.savePreset('subtractive', 'Keep')
    store.savePreset('subtractive', 'Drop')
    store.loadPreset('subtractive', 'Keep')
    store.deletePreset('subtractive', 'Drop')
    expect(store.status('subtractive').name).toBe('Keep')
  })
})

describe('dirty', () => {
  it('a knob moved off the loaded preset makes it dirty; moved back, clean again', async () => {
    const store = await open()
    store.loadPreset('subtractive', 'Acid Bass')
    store.setParams('subtractive', { cutoff: 260 })
    expect(store.status('subtractive')).toEqual({ name: 'Acid Bass', factory: true, dirty: true })
    store.setParams('subtractive', { cutoff: 250 })
    expect(store.status('subtractive').dirty).toBe(false)
  })

  it('with no preset loaded nothing is dirty, whatever the knobs say', async () => {
    const store = await open()
    store.setParams('subtractive', { cutoff: 260 })
    expect(store.status('subtractive')).toEqual({ name: null, factory: false, dirty: false })
  })

  it('dirtiness is per engine', async () => {
    const store = await open()
    store.loadPreset('subtractive', 'Acid Bass')
    store.loadPreset('fm', 'Bell')
    store.setParams('fm', { index: 1 })
    expect(store.status('fm').dirty).toBe(true)
    expect(store.status('subtractive').dirty).toBe(false)
  })

  it('survives a restart: a dirty preset reloads dirty', async () => {
    const first = await open()
    first.loadPreset('subtractive', 'Acid Bass')
    first.setParams('subtractive', { cutoff: 260 })
    await first.dispose()
    const second = await open()
    expect(second.status('subtractive')).toEqual({ name: 'Acid Bass', factory: true, dirty: true })
  })
})

describe('samples in presets', () => {
  it('a user preset on a sample engine keeps the sample; loading it brings the sample back', async () => {
    const store = await open()
    store.setSamplePath('sampler', '/samples/a.wav')
    expect(store.savePreset('sampler', 'With A').samplePath).toBe('/samples/a.wav')
    store.setSamplePath('sampler', '/samples/b.wav')
    expect(store.status('sampler')).toEqual({ name: 'With A', factory: false, dirty: true })
    store.loadPreset('sampler', 'With A')
    expect(store.samplePath('sampler')).toBe('/samples/a.wav')
    expect(store.status('sampler').dirty).toBe(false)
  })

  it('a factory preset leaves the loaded sample alone and never counts it as a change', async () => {
    const store = await open()
    store.setSamplePath('sampler', '/samples/a.wav')
    store.loadPreset('sampler', 'Tape Voice')
    expect(store.samplePath('sampler')).toBe('/samples/a.wav')
    store.setSamplePath('sampler', '/samples/b.wav')
    expect(store.status('sampler').dirty).toBe(false)
  })

  it('presets of engines without samples carry none', async () => {
    const store = await open()
    expect(store.savePreset('fm', 'Plain')).not.toHaveProperty('samplePath')
  })
})

describe('two stores on one dir', () => {
  /** A clock the test moves; `open()` pins every store to NOW otherwise. */
  function clock(iso: string): { now: () => Date; set: (iso: string) => void } {
    let current = new Date(iso)
    return {
      now: () => current,
      set: (next) => {
        current = new Date(next)
      },
    }
  }

  it('keeps the presets both saved', async () => {
    const a = await open()
    const b = await open()
    a.savePreset('subtractive', 'From A')
    await a.flush()
    b.savePreset('subtractive', 'From B')
    await b.flush()
    const c = await open()
    expect(userNames(c)).toEqual(['From A', 'From B'])
  })

  it('a preset one deletes stays deleted when the other, which still lists it, saves again', async () => {
    const a = await open()
    const b = await open()
    a.savePreset('subtractive', 'From A')
    await a.flush()
    b.savePreset('subtractive', 'From B')
    await b.flush()
    a.deletePreset('subtractive', 'From A')
    await a.flush()
    expect(userNames(b)).toContain('From A') // b has not looked again
    b.savePreset('subtractive', 'Later')
    await b.flush()
    const c = await open()
    expect(userNames(c)).toEqual(['From B', 'Later'])
    expect(userNames(b)).toEqual(['From B', 'Later'])
  })

  it('writes that overlap both land', async () => {
    const a = await open()
    const b = await open()
    a.setParams('subtractive', { cutoff: 500 })
    a.savePreset('subtractive', 'From A')
    b.setParams('fm', { index: 9 })
    b.savePreset('fm', 'From B')
    await Promise.all([a.flush(), b.flush()])
    const c = await open()
    expect(userNames(c)).toEqual(['From A'])
    expect(userNames(c, 'fm')).toEqual(['From B'])
    expect(c.params('fm').index).toBe(9)
    expect(c.params('subtractive').cutoff).toBe(500)
    expect(c.status('fm')).toEqual({ name: 'From B', factory: false, dirty: false })
    expect(c.status('subtractive')).toEqual({ name: 'From A', factory: false, dirty: false })
  })

  it('two saves of one name (any case) keep the newer, whichever lands last', async () => {
    const aClock = clock('2026-10-01T12:00:02.000Z')
    const bClock = clock('2026-10-01T12:00:01.000Z')
    const a = await open({ now: aClock.now })
    const b = await open({ now: bClock.now })
    a.setParams('subtractive', { cutoff: 900 })
    a.savePreset('subtractive', 'Pad')
    b.setParams('subtractive', { cutoff: 500 })
    b.savePreset('subtractive', 'PAD')
    await a.flush()
    await b.flush()
    const c = await open()
    expect(c.presets('subtractive').user).toEqual([
      expect.objectContaining({
        name: 'Pad',
        params: expect.objectContaining({ cutoff: 900 }),
        updatedAt: '2026-10-01T12:00:02.000Z',
      }),
    ])
  })

  it('a delete never removes a save of that name newer than itself', async () => {
    const aClock = clock('2026-10-01T12:00:01.000Z')
    const bClock = clock('2026-10-01T12:00:03.000Z')
    const a = await open({ now: aClock.now })
    const b = await open({ now: bClock.now })
    a.savePreset('subtractive', 'Shared')
    await a.flush()
    await b.reloadPresets()
    b.setParams('subtractive', { cutoff: 700 })
    b.savePreset('subtractive', 'Shared')
    await b.flush()
    aClock.set('2026-10-01T12:00:02.000Z')
    a.deletePreset('subtractive', 'Shared')
    await a.flush()
    const c = await open()
    expect(c.presets('subtractive').user).toEqual([
      expect.objectContaining({ name: 'Shared', params: expect.objectContaining({ cutoff: 700 }) }),
    ])
  })

  it('a store’s own save replaces the preset it lists, even if its clock reads earlier', async () => {
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: {
        subtractive: [
          { name: 'Pad', params: { cutoff: 600 }, updatedAt: '2027-01-01T00:00:00.000Z' },
        ],
      },
    })
    const store = await open()
    store.setParams('subtractive', { cutoff: 900 })
    const saved = store.savePreset('subtractive', 'Pad')
    expect(saved.updatedAt).toBe('2027-01-01T00:00:00.000Z')
    expect(store.presets('subtractive').user.map((preset) => preset.params.cutoff)).toEqual([900])
    await store.flush()
    const reopened = await open()
    expect(reopened.presets('subtractive').user.map((preset) => preset.params.cutoff)).toEqual([
      900,
    ])
    reopened.deletePreset('subtractive', 'Pad')
    await reopened.flush()
    expect((await open()).presets('subtractive').user).toEqual([])
  })

  it('reloadPresets brings in what the other saved or deleted, keeping its own unsaved changes', async () => {
    const a = await open()
    const b = await open()
    b.savePreset('subtractive', 'Mine')
    a.setParams('subtractive', { cutoff: 900 })
    a.savePreset('subtractive', 'Theirs')
    await a.flush()
    expect(userNames(b)).toEqual(['Mine'])
    expect(await b.reloadPresets()).toEqual({ status: 'loaded' })
    expect(userNames(b)).toEqual(['Theirs', 'Mine'])
    b.loadPreset('subtractive', 'theirs')
    expect(b.params('subtractive').cutoff).toBe(900)
    b.deletePreset('subtractive', 'Theirs')
    await b.flush()
    const c = await open()
    expect(userNames(c)).toEqual(['Mine'])
  })

  it('each store writes back only the engines it changed', async () => {
    const a = await open()
    const b = await open()
    a.setParams('fm', { index: 9 })
    await a.flush()
    b.setParams('subtractive', { cutoff: 500 })
    await b.flush()
    const c = await open()
    expect(c.params('fm').index).toBe(9)
    expect(c.params('subtractive').cutoff).toBe(500)
    // b never adopts a's knobs: its rack plays its own sound.
    expect(b.params('fm').index).toBe(2)
  })

  it('the active engine is written only by the store that chose it', async () => {
    const a = await open()
    const b = await open()
    a.setActiveEngine('fm')
    await a.flush()
    b.setParams('subtractive', { cutoff: 500 })
    await b.flush()
    expect((await open()).activeEngine).toBe('fm')
    b.setActiveEngine('physical')
    await b.flush()
    expect((await open()).activeEngine).toBe('physical')
  })

  it('two stores changing one engine: the last to write holds that engine’s whole slot', async () => {
    const a = await open()
    const b = await open()
    a.setParams('fm', { index: 9 })
    await a.flush()
    b.setParams('fm', { ratio: 3 })
    await b.flush()
    const c = await open()
    expect(c.params('fm')).toMatchObject({ index: 2, ratio: 3 })
  })

  it('a write waits while another process holds the file’s lock', async () => {
    const lockPath = join(dir, `${PRESETS_FILE}.lock`)
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, nonce: 'another-process' }))
    const store = await open()
    store.savePreset('subtractive', 'Waits')
    const flushed = store.flush()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(existsSync(join(dir, PRESETS_FILE))).toBe(false)
    await rm(lockPath)
    await flushed
    expect(await readJson(PRESETS_FILE)).toMatchObject({
      user: { subtractive: [{ name: 'Waits' }] },
    })
    expect(existsSync(lockPath)).toBe(false)
  })

  it('a change already written is never replayed: what the other deleted since stays deleted', async () => {
    const a = await open()
    const b = await open()
    a.savePreset('subtractive', 'Mine')
    await a.flush()
    await b.reloadPresets()
    b.deletePreset('subtractive', 'Mine')
    await b.flush()
    a.savePreset('subtractive', 'Next')
    await a.flush()
    expect(userNames(await open())).toEqual(['Next'])
    expect(userNames(a)).toEqual(['Next'])
  })

  /** Runs `change` once, just before the next write of `file` lands. */
  function whileWriting(file: string, change: () => void): void {
    fsHooks.beforeRename = (_from, to) => {
      if (to !== join(dir, file)) return
      fsHooks.beforeRename = null
      change()
    }
  }

  it('a preset saved while a presets write is landing is written next, not dropped', async () => {
    const store = await open()
    store.savePreset('subtractive', 'First')
    whileWriting(PRESETS_FILE, () => store.savePreset('fm', 'Mid Write'))
    await store.flush()
    expect(fsHooks.beforeRename).toBeNull() // the change did run mid-write
    expect(userNames(store, 'fm')).toEqual(['Mid Write'])
    const reopened = await open()
    expect(userNames(reopened)).toEqual(['First'])
    expect(userNames(reopened, 'fm')).toEqual(['Mid Write'])
  })

  it('a knob or engine choice changed while a state write is landing is written next, not dropped', async () => {
    const store = await open()
    store.setActiveEngine('fm')
    store.setParams('subtractive', { cutoff: 900 })
    // The same engine and the active engine again: the write in flight took in the first change only.
    whileWriting(STATE_FILE, () => {
      store.setParams('subtractive', { res: 0.9 })
      store.setActiveEngine('physical')
    })
    await store.flush()
    expect(fsHooks.beforeRename).toBeNull()
    const reopened = await open()
    expect(reopened.params('subtractive')).toMatchObject({ cutoff: 900, res: 0.9 })
    expect(reopened.activeEngine).toBe('physical')
  })

  it('reloadPresets reads under the file’s lock, so never between another write and its commit', async () => {
    const lockPath = join(dir, `${PRESETS_FILE}.lock`)
    const store = await open()
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, nonce: 'another-process' }))
    let reloaded = false
    const reload = store.reloadPresets().then(() => {
      reloaded = true
    })
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(reloaded).toBe(false)
    await rm(lockPath)
    await reload
    expect(reloaded).toBe(true)
  })
})

describe('presets.json gone bad or missing while a store has it open', () => {
  /** A store that saved X and Y as user presets, and wrote them. */
  async function savedXY(): Promise<EngineStore> {
    const store = await open()
    store.savePreset('subtractive', 'X')
    store.savePreset('subtractive', 'Y')
    await store.flush()
    return store
  }

  it.each([
    ['not JSON', '{ oops'],
    ['of another version', JSON.stringify({ version: 2, user: {} })],
  ])('a write after the file went bad (%s) keeps every preset the store held', async (_, text) => {
    const a = await savedXY()
    await writeFile(join(dir, PRESETS_FILE), text, 'utf8')
    a.savePreset('subtractive', 'Z')
    await a.flush()
    expect(userNames(a)).toEqual(['X', 'Y', 'Z'])
    expect(userNames(await open())).toEqual(['X', 'Y', 'Z'])
    const copies = await corruptCopies()
    expect(copies).toEqual([expect.stringMatching(/^presets\.json\.corrupt-/)])
    expect(await readFile(join(dir, copies[0] as string), 'utf8')).toBe(text)
  })

  it('a reload after the file went bad sets it aside and keeps the presets the store held', async () => {
    const a = await savedXY()
    await writeFile(join(dir, PRESETS_FILE), '{ oops', 'utf8')
    expect(await a.reloadPresets()).toMatchObject({ status: 'quarantined', reason: 'corrupt' })
    expect(userNames(a)).toEqual(['X', 'Y'])
    expect(a.status('subtractive')).toEqual({ name: 'Y', factory: false, dirty: false })
    expect(a.loadPreset('subtractive', 'x').name).toBe('X')
    expect(await corruptCopies()).toHaveLength(1)
  })

  it('a save after that reload writes them all back, though the write finds no file', async () => {
    // The rack's presets op reloads before it saves, so this is the path a user takes.
    const a = await savedXY()
    await writeFile(join(dir, PRESETS_FILE), '{ oops', 'utf8')
    await a.reloadPresets()
    a.savePreset('subtractive', 'Z')
    await a.flush()
    expect(userNames(a)).toEqual(['X', 'Y', 'Z'])
    expect(userNames(await open())).toEqual(['X', 'Y', 'Z'])
    expect(await corruptCopies()).toHaveLength(1)
  })

  it('a deleted presets.json is no reset: a reload keeps the presets, and the next write puts them back', async () => {
    const a = await savedXY()
    await rm(join(dir, PRESETS_FILE))
    expect(await a.reloadPresets()).toEqual({ status: 'missing' })
    expect(userNames(a)).toEqual(['X', 'Y'])
    a.savePreset('subtractive', 'Z')
    await a.flush()
    expect(userNames(a)).toEqual(['X', 'Y', 'Z'])
    expect(userNames(await open())).toEqual(['X', 'Y', 'Z'])
    expect(await corruptCopies()).toEqual([])
  })

  it('a write after another store set the bad file aside keeps the presets this store held', async () => {
    const a = await savedXY()
    await writeFile(join(dir, PRESETS_FILE), '{ oops', 'utf8')
    const b = await open()
    expect(b.loadOutcome.presets).toMatchObject({ status: 'quarantined', reason: 'corrupt' })
    expect(userNames(b)).toEqual([])
    a.savePreset('subtractive', 'Z')
    await a.flush()
    expect(userNames(a)).toEqual(['X', 'Y', 'Z'])
    expect(userNames(await open())).toEqual(['X', 'Y', 'Z'])
    expect(await corruptCopies()).toHaveLength(1)
  })

  it('the rebuild holds what the store last read, presets another store saved included', async () => {
    const a = await open()
    const b = await open()
    b.savePreset('subtractive', 'W')
    await b.flush()
    await a.reloadPresets()
    await writeFile(join(dir, PRESETS_FILE), '{ oops', 'utf8')
    a.savePreset('subtractive', 'Z')
    await a.flush()
    expect(userNames(a)).toEqual(['W', 'Z'])
    expect(userNames(await open())).toEqual(['W', 'Z'])
  })

  it('changes not yet written when the file went bad are replayed onto the rebuild, deletes included', async () => {
    const a = await savedXY()
    a.savePreset('subtractive', 'Unwritten')
    a.deletePreset('subtractive', 'X')
    await writeFile(join(dir, PRESETS_FILE), '{ oops', 'utf8')
    await a.flush()
    expect(userNames(a)).toEqual(['Y', 'Unwritten'])
    expect(userNames(await open())).toEqual(['Y', 'Unwritten'])
  })
})

describe('changedOnDisk: the files moved on since this store last read or wrote them', () => {
  it('is false after the open and after the store’s own writes', async () => {
    await writeJson(STATE_FILE, { version: 1, activeEngine: 'fm' })
    const store = await open()
    expect(await store.changedOnDisk()).toBe(false)
    store.setParams('fm', { index: 4 })
    store.savePreset('fm', 'Mine')
    await store.flush()
    expect(await store.changedOnDisk()).toBe(false)
    store.setParams('fm', { index: 5 })
    await store.flush()
    expect(await store.changedOnDisk()).toBe(false)
  })

  it('is true once another store wrote state.json', async () => {
    const store = await open()
    const other = await open()
    other.setParams('fm', { index: 9 })
    await other.flush()
    expect(await store.changedOnDisk()).toBe(true)
  })

  it('is true once another store wrote presets.json', async () => {
    const store = await open()
    const other = await open()
    other.savePreset('fm', 'Theirs')
    await other.flush()
    expect(await store.changedOnDisk()).toBe(true)
  })

  it('stays true after its own write merged over another’s, until reopened', async () => {
    const store = await open()
    const other = await open()
    other.setParams('fm', { index: 9 })
    await other.flush()
    store.setParams('subtractive', { cutoff: 900 })
    await store.flush()
    expect(await store.changedOnDisk()).toBe(true)
    const reopened = await open()
    expect(await reopened.changedOnDisk()).toBe(false)
    expect(reopened.params('fm').index).toBe(9)
  })

  it('is true when a file was replaced or deleted by hand', async () => {
    const store = await open()
    store.setParams('fm', { index: 4 })
    await store.flush()
    await writeJson(STATE_FILE, { version: 1, activeEngine: 'additive' })
    expect(await store.changedOnDisk()).toBe(true)
    const again = await open()
    expect(await again.changedOnDisk()).toBe(false)
    await rm(join(dir, STATE_FILE))
    expect(await again.changedOnDisk()).toBe(true)
  })

  it('a reload that took in a new presets.json counts as reading it', async () => {
    const store = await open()
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: { fm: [{ name: 'Theirs', params: {}, updatedAt: NOW.toISOString() }] },
    })
    expect(await store.changedOnDisk()).toBe(true)
    await store.reloadPresets()
    expect(userNames(store, 'fm')).toEqual(['Theirs'])
    expect(await store.changedOnDisk()).toBe(false)
  })

  it('is always false for an in-memory store', async () => {
    const store = EngineStore.inMemory()
    store.setParams('fm', { index: 4 })
    expect(await store.changedOnDisk()).toBe(false)
  })

  it('never waits out another process’s lock: it answers at once, unlocked (#41 review)', async () => {
    const store = await open()
    const other = await open()
    other.setParams('fm', { index: 2 })
    await other.flush()
    // Another live process holds state.json's lock (a hung or stopped holder).
    await writeFile(
      join(dir, `${STATE_FILE}.lock`),
      JSON.stringify({ pid: process.pid, nonce: 'another-process' }),
    )
    const started = Date.now()
    expect(await store.changedOnDisk()).toBe(true)
    expect(Date.now() - started).toBeLessThan(1000)
  }, 30_000)
})

describe('dispose', () => {
  it('refuses changes once disposed', async () => {
    const store = await open()
    await store.dispose()
    expect(() => store.setParams('subtractive', { cutoff: 900 })).toThrow(/disposed/)
    expect(() => store.setActiveEngine('fm')).toThrow(/disposed/)
    expect(() => store.savePreset('subtractive', 'Late')).toThrow(/disposed/)
    expect(store.activeEngine).toBe('subtractive')
  })

  it('writes both files even when one of them cannot be saved, then rejects', async () => {
    await writeFile(join(dir, STATE_FILE), '{}', 'utf8')
    await lock(STATE_FILE)
    const store = await open()
    store.setParams('subtractive', { cutoff: 900 })
    store.savePreset('subtractive', 'Lands')
    await expect(store.dispose()).rejects.toThrow(/not saved/)
    expect(await readJson(PRESETS_FILE)).toMatchObject({
      user: { subtractive: [{ name: 'Lands' }] },
    })
  })
})

describe('the quit flush and a lock another process holds (#41)', () => {
  /**
   * Fake setTimeout and Date only — fs I/O and setImmediate stay real. Pumps
   * the clock 50 ms at a time, letting real I/O land between steps (a few turns
   * of the event loop), until `promise` settles or `limitMs` passes.
   */
  async function settleWithin<T>(
    promise: Promise<T>,
    limitMs: number,
  ): Promise<{ settled: 'resolved' | 'rejected' | 'pending'; error?: unknown; atMs: number }> {
    let settled: 'resolved' | 'rejected' | 'pending' = 'pending'
    let error: unknown
    promise.then(
      () => {
        settled = 'resolved'
      },
      (err: unknown) => {
        settled = 'rejected'
        error = err
      },
    )
    let atMs = 0
    while (settled === 'pending' && atMs < limitMs) {
      for (let turn = 0; turn < 8; turn++) await new Promise((resolve) => setImmediate(resolve))
      await vi.advanceTimersByTimeAsync(50)
      atMs += 50
    }
    return { settled, error, atMs }
  }

  /** A lock on state.json naming a holder that never lets go: this live process, as another one would. */
  async function hungHolder(body: string): Promise<string> {
    const lockPath = join(dir, `${STATE_FILE}.lock`)
    await writeFile(lockPath, body)
    return lockPath
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('a live holder that hangs delays the quit flush past the stale age, then the flush writes the last knob', async () => {
    const store = await open()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    await hungHolder(JSON.stringify({ pid: process.pid, nonce: 'hung-holder' }))
    store.setParams('fm', { index: 9 })
    const outcome = await settleWithin(store.dispose(), 30_000)
    expect(outcome).toMatchObject({ settled: 'resolved' })
    // Not before the lock went stale (10 s): a live holder is waited on, never judged gone.
    expect(outcome.atMs).toBeGreaterThan(10_000)
    const state = (await readJson(STATE_FILE)) as { engines: { fm: { params: { index: number } } } }
    expect(state.engines.fm.params.index).toBe(9)
  })

  it('a lock a crash left without a holder written in it delays the quit flush, never fails it', async () => {
    const store = await open()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    await hungHolder('')
    store.setParams('fm', { index: 7 })
    expect(await settleWithin(store.dispose(), 30_000)).toMatchObject({ settled: 'resolved' })
    const state = (await readJson(STATE_FILE)) as { engines: { fm: { params: { index: number } } } }
    expect(state.engines.fm.params.index).toBe(7)
  })

  it('a flush that cannot write rejects, never resolves with the change unsaved', async () => {
    const store = await open()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    // A directory where the lock goes: it reads as a holder that never wrote
    // itself in, ages out after 10 s, and then can't be removed (EISDIR) — a
    // write that can never land. A regression guard: the old code rejected too.
    await mkdir(join(dir, `${STATE_FILE}.lock`), { recursive: true })
    await writeFile(join(dir, `${STATE_FILE}.lock`, 'x'), '')
    store.setParams('fm', { index: 5 })
    const outcome = await settleWithin(store.dispose(), 30_000)
    expect(outcome.settled).toBe('rejected')
    expect(existsSync(join(dir, STATE_FILE))).toBe(false)
  })
})

describe('names that only match once canonical, and renamed presets (#41 review)', () => {
  /** "WarmPad Two" with a zero-width space, and "Café" decomposed: two presets each before #41. */
  const TWINS = [
    { name: 'Warm\u{200b}Pad Two', params: { cutoff: 600 }, updatedAt: '2026-09-01T00:00:00.000Z' },
    { name: 'WarmPad Two', params: { cutoff: 700 }, updatedAt: '2026-09-02T00:00:00.000Z' },
    { name: 'Cafe\u{0301}', params: { cutoff: 800 }, updatedAt: '2026-09-03T00:00:00.000Z' },
    { name: 'Caf\u{00e9}', params: { cutoff: 900 }, updatedAt: '2026-08-01T00:00:00.000Z' },
  ]

  function cutoffs(store: EngineStore): [string, number | undefined][] {
    return store.presets('subtractive').user.map((p) => [p.name, p.params.cutoff])
  }

  it('keeps both of each pair, renaming the later one, through a load and a Save', async () => {
    await writeJson(PRESETS_FILE, { version: 1, user: { subtractive: TWINS } })
    const expected = [
      ['WarmPad Two', 600],
      ['WarmPad Two (2)', 700],
      ['Caf\u{00e9}', 800],
      ['Caf\u{00e9} (2)', 900],
    ]
    const store = await open()
    expect(cutoffs(store)).toEqual(expected)
    // One unrelated Save writes presets.json: nothing of the pairs is lost.
    store.savePreset('fm', 'Something Else')
    await store.dispose()
    const user = (await readJson(PRESETS_FILE)).user as Record<string, { name: string }[]>
    expect(user.subtractive?.map((preset) => preset.name)).toEqual(expected.map(([name]) => name))
    expect(cutoffs(await open())).toEqual(expected)
  })

  it('still merges names that matched before #41 (case only) into the newest', async () => {
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: {
        subtractive: [
          { name: 'Pad', params: { cutoff: 600 }, updatedAt: '2026-09-01T00:00:00.000Z' },
          { name: 'PAD', params: { cutoff: 700 }, updatedAt: '2026-09-02T00:00:00.000Z' },
          { name: 'P\u{200b}AD', params: { cutoff: 800 }, updatedAt: '2026-08-01T00:00:00.000Z' },
        ],
      },
    })
    expect(cutoffs(await open())).toEqual([
      ['PAD', 700],
      ['PAD (2)', 800],
    ])
  })

  it('a rename never takes a name a later preset holds', async () => {
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: {
        subtractive: [
          { name: 'Warm\u{200b}Pad', params: { cutoff: 600 }, updatedAt: NOW.toISOString() },
          { name: 'WarmPad', params: { cutoff: 700 }, updatedAt: NOW.toISOString() },
          { name: 'WarmPad (2)', params: { cutoff: 800 }, updatedAt: NOW.toISOString() },
        ],
      },
    })
    expect(cutoffs(await open())).toEqual([
      ['WarmPad', 600],
      ['WarmPad (3)', 700],
      ['WarmPad (2)', 800],
    ])
  })

  it('a slot naming a renamed preset follows it, after the load and after a knob move', async () => {
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: {
        subtractive: [
          {
            name: '\u{0410}\u{0441}id Bass',
            params: { cutoff: 600 },
            updatedAt: NOW.toISOString(),
          },
        ],
        fm: TWINS.slice(0, 2),
      },
    })
    await writeJson(STATE_FILE, {
      version: 1,
      engines: {
        subtractive: { params: { cutoff: 600 }, preset: '\u{0410}\u{0441}id Bass' },
        fm: { params: {}, preset: 'WarmPad Two' },
      },
    })
    const store = await open()
    expect(store.status('subtractive').name).toBe('\u{0410}\u{0441}id Bass (user)')
    expect(store.status('fm').name).toBe('WarmPad Two (2)')
    store.setParams('subtractive', { cutoff: 900 })
    store.setParams('fm', { index: 3 })
    await store.dispose()
    const state = (await readJson(STATE_FILE)) as {
      engines: Record<string, { preset: string | null }>
    }
    expect(state.engines.subtractive?.preset).toBe('\u{0410}\u{0441}id Bass (user)')
    expect(state.engines.fm?.preset).toBe('WarmPad Two (2)')
    const next = await open()
    expect(next.status('subtractive')).toMatchObject({
      name: '\u{0410}\u{0441}id Bass (user)',
      dirty: true,
    })
  })

  it('a slot naming the older of two case-only twins follows the one kept', async () => {
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: {
        subtractive: [
          { name: 'Pad', params: { cutoff: 600 }, updatedAt: '2026-09-01T00:00:00.000Z' },
          { name: 'PAD', params: { cutoff: 700 }, updatedAt: '2026-09-02T00:00:00.000Z' },
        ],
      },
    })
    await writeJson(STATE_FILE, {
      version: 1,
      engines: { subtractive: { params: { cutoff: 600 }, preset: 'Pad' } },
    })
    expect((await open()).status('subtractive').name).toBe('PAD')
  })

  it('a renamed lookalike never looks like another name: Cyrillic "\u{0410}cid Bass" beside "Acid Bass (user)"', async () => {
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: {
        subtractive: [
          { name: 'Acid Bass (user)', params: { cutoff: 600 }, updatedAt: NOW.toISOString() },
          { name: '\u{0410}cid Bass', params: { cutoff: 700 }, updatedAt: NOW.toISOString() },
        ],
      },
    })
    expect(userNames(await open())).toEqual(['Acid Bass (user)', '\u{0410}cid Bass (user 2)'])
  })

  it('a rename cuts a long name on a character boundary: an emoji at the cut is never split', async () => {
    const long = `${'x'.repeat(59)}\u{1f3b9}\u{1f3b9}` // 63 UTF-16 units
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: {
        subtractive: [
          { name: long, params: { cutoff: 600 }, updatedAt: NOW.toISOString() },
          { name: `\u{200b}${long}`, params: { cutoff: 700 }, updatedAt: NOW.toISOString() },
        ],
      },
    })
    const store = await open()
    const renamed = userNames(store)[1] as string
    expect(renamed).toBe(`${'x'.repeat(59)} (2)`)
    expect(renamed).not.toMatch(/\p{Cs}/u) // no lone surrogate
    store.savePreset('fm', 'Something Else')
    await store.dispose()
    // Still a valid name: the next load lists it, not drops it.
    expect(userNames(await open())).toEqual([long, `${'x'.repeat(59)} (2)`])
  })
})

describe('saving a name that looks like another user preset (#41 review)', () => {
  it('is refused, unless it is that preset itself (any case) being saved over', async () => {
    const store = await open()
    store.savePreset('fm', 'Warm Thing')
    // Cyrillic \u{0456} for i, a doubled space, a zero-width joiner the name would keep.
    for (const name of ['Warm Th\u{0456}ng', 'Warm  Thing', 'Warm\u{200d} Thing']) {
      expect(() => store.savePreset('fm', name)).toThrow(/looks like your preset 'Warm Thing'/)
    }
    store.savePreset('fm', 'BeIl Pad')
    expect(() => store.savePreset('fm', 'Bell Pad')).toThrow(/looks like your preset 'BeIl Pad'/)
    store.savePreset('fm', 'warm thing') // the same preset, saved over
    expect(userNames(store, 'fm')).toEqual(['warm thing', 'BeIl Pad'])
  })
})

describe('a presets.json set aside at the load keeps the references to it (#41 review)', () => {
  it('a slot keeps naming its user preset, and a knob move never writes preset: null', async () => {
    await writeFile(join(dir, PRESETS_FILE), 'not json', 'utf8')
    await writeJson(STATE_FILE, {
      version: 1,
      engines: { fm: { params: { index: 4 }, preset: 'My Pad' } },
    })
    const store = await open()
    expect(store.loadOutcome.presets).toMatchObject({ status: 'quarantined', reason: 'corrupt' })
    expect(store.readOnly).toBe(false)
    store.setParams('fm', { index: 6 })
    await store.flush()
    const state = (await readJson(STATE_FILE)) as {
      engines: Record<string, { preset: string | null }>
    }
    expect(state.engines.fm?.preset).toBe('My Pad')
  })
})

describe('a store stalled past the stale age while it held the lock (#41 review)', () => {
  it('its stale merge is refused once another took the lock over and wrote; the retry keeps both changes', async () => {
    const a = await open()
    // B is another process: the same files, reached by another path so this
    // process's lock queue never orders it behind A.
    const elsewhere = join(dir, 'elsewhere')
    await symlink(dir, elsewhere)
    const b = await EngineStore.open(elsewhere, { debounceMs: 60_000, now: () => NOW })
    stores.push(b)

    let release!: () => void
    const paused = new Promise<void>((resolve) => {
      release = resolve
    })
    let stalled!: () => void
    const reached = new Promise<void>((resolve) => {
      stalled = resolve
    })
    // A stops after its read, as it opens its temp file (SIGSTOP, a closed lid).
    fsHooks.beforeOpen = async (path) => {
      if (!path.startsWith(join(dir, `${STATE_FILE}.`)) || !path.endsWith('.tmp')) return
      fsHooks.beforeOpen = null
      stalled()
      await paused
    }
    a.setParams('fm', { index: 9 })
    const aFlush = a.flush()
    aFlush.catch(() => {})
    await reached
    // Stopped longer than the stale age: B takes the lock over and writes.
    const then = new Date(Date.now() - 60_000)
    await utimes(join(dir, `${STATE_FILE}.lock`), then, then)
    b.setParams('subtractive', { cutoff: 321 })
    await b.flush()

    release()
    await expect(aFlush).rejects.toThrow(/no longer this process's/)
    const afterRefusal = (await readJson(STATE_FILE)) as {
      engines: Record<string, { params: Record<string, number> }>
    }
    expect(afterRefusal.engines.subtractive?.params.cutoff).toBe(321)
    // A's change is still unsaved, not lost: the next flush merges it onto B's write.
    await a.flush()
    const state = (await readJson(STATE_FILE)) as {
      engines: Record<string, { params: Record<string, number> }>
    }
    expect(state.engines.subtractive?.params.cutoff).toBe(321)
    expect(state.engines.fm?.params.index).toBe(9)
  })
})

describe('a slot naming a user preset whose canonical name is a factory one (#41 review)', () => {
  it.each([
    ['a braille blank for the space (saved before #41 review)', 'Acid\u{2800}Bass'],
    ['a trailing zero-width space (saved before #41)', 'Acid Bass\u{200b}'],
    ['a combining grapheme joiner', 'Acid Ba\u{034f}ss'],
  ])(
    '%s: the slot follows the renamed user preset, never the factory one',
    async (_why, stored) => {
      await writeJson(PRESETS_FILE, {
        version: 1,
        user: {
          subtractive: [{ name: stored, params: { cutoff: 600 }, updatedAt: NOW.toISOString() }],
        },
      })
      await writeJson(STATE_FILE, {
        version: 1,
        engines: { subtractive: { params: { cutoff: 600 }, preset: stored } },
      })
      const store = await open()
      expect(userNames(store)).toEqual(['Acid Bass (user)'])
      expect(store.status('subtractive')).toEqual({
        name: 'Acid Bass (user)',
        factory: false,
        dirty: false,
      })
      store.setParams('subtractive', { cutoff: 900 })
      await store.dispose()
      const next = await open()
      expect(next.status('subtractive')).toEqual({
        name: 'Acid Bass (user)',
        factory: false,
        dirty: true,
      })
    },
  )

  it('a slot naming the factory preset by its own name still loads the factory one beside a renamed lookalike', async () => {
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: {
        subtractive: [
          { name: 'Acid\u{2800}Bass', params: { cutoff: 600 }, updatedAt: NOW.toISOString() },
        ],
      },
    })
    await writeJson(STATE_FILE, {
      version: 1,
      engines: { subtractive: { params: {}, preset: 'Acid Bass' } },
    })
    expect((await open()).status('subtractive')).toMatchObject({ name: 'Acid Bass', factory: true })
  })
})

describe('saving over a preset that a stored lookalike sits beside (#41 review)', () => {
  it('is allowed: overwriting makes no new lookalike — only a new name that looks like another is refused', async () => {
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: {
        fm: [
          { name: 'Bell Pad', params: { index: 2 }, updatedAt: NOW.toISOString() },
          { name: 'BeIl Pad', params: { index: 3 }, updatedAt: NOW.toISOString() },
        ],
      },
    })
    const store = await open()
    store.loadPreset('fm', 'Bell Pad')
    store.setParams('fm', { index: 5 })
    expect(() => store.savePreset('fm', 'Bell Pad')).not.toThrow()
    expect(() => store.savePreset('fm', 'beil pad')).not.toThrow()
    expect(() => store.savePreset('fm', 'Be1l Pad')).toThrow(/looks like your preset/)
    expect(userNames(store, 'fm')).toEqual(['Bell Pad', 'beil pad'])
  })
})

describe('the effects block and the mix (#94)', () => {
  const CHORUS = {
    type: 'chorus',
    bypass: false,
    params: { rateHz: 0.3, depthMs: 3, delayMs: 8, feedback: 0, mix: 0.5 },
  } as const
  const EFFECTS = {
    inserts: [CHORUS, null, null, null],
    sends: { reverb: 0.3, delay: 0, drive: 0 },
    assignments: [
      {
        source: { kind: 'lfo', index: 0 },
        target: { kind: 'param', engine: 'subtractive', param: 'cutoff' },
        depth: 0.4,
      },
    ],
  } as const

  it('starts empty and at the default mix, and a file from before the blocks loads as it was', async () => {
    await writeJson(STATE_FILE, { version: 1, engines: { fm: { params: { index: 4 } } } })
    const store = await open()
    expect(store.effects('fm')).toEqual(DEFAULT_EFFECTS)
    expect(store.effects('subtractive')).toEqual(DEFAULT_EFFECTS)
    expect(store.mix()).toEqual(DEFAULT_MIX)
    expect(store.params('fm').index).toBe(4)
    expect(store.loadOutcome.state).toEqual({ status: 'loaded' })
    expect(await corruptCopies()).toEqual([])
  })

  it('round-trips an engine’s effects block and every part of the mix through state.json', async () => {
    const first = await open()
    first.setEffects('subtractive', EFFECTS)
    first.setMixStrip('fm', { levelDb: -6, pan: 0.25, mute: true, solo: false })
    first.setReturns({
      reverb: { type: 'gverb', size: 0.8, damp: 0.5, levelDb: -3 },
      delay: { division: '1/4', feedback: 0.5, pingPong: true, dampHz: 4000, levelDb: 0 },
    })
    first.setMasterSection({ ...DEFAULT_MIX.master, highDb: -2, compRatio: 3 })
    first.setModulation({
      ...DEFAULT_MIX.modulation,
      lfos: [{ shape: 'square', rateHz: 2, sync: '1/8' }, ...DEFAULT_MIX.modulation.lfos.slice(1)],
      macros: [0.5, 0, 0, 0, 0, 0, 0, 0],
      assignments: [
        {
          source: { kind: 'macro', index: 0 },
          target: { kind: 'strip', engine: 'fm', control: 'levelDb' },
          depth: 0.5,
        },
      ],
    })
    first.setMidiMappings([
      {
        channel: 1,
        controller: 74,
        target: { kind: 'param', engine: 'subtractive', param: 'cutoff' },
      },
    ])
    await first.dispose()

    const second = await open()
    expect(second.effects('subtractive')).toEqual(EFFECTS)
    expect(second.effects('fm')).toEqual(DEFAULT_EFFECTS)
    expect(second.mix()).toEqual(first.mix())
    expect(second.mix().strips.fm).toEqual({
      levelDb: -6,
      pan: 0.25,
      mute: true,
      solo: false,
      toBench: 0,
    })
    expect(second.mix().returns.reverb.type).toBe('gverb')
    expect(second.mix().master.compRatio).toBe(3)
    expect(second.mix().modulation.lfos[0]).toEqual({ shape: 'square', rateHz: 2, sync: '1/8' })
    expect(second.mix().midi).toHaveLength(1)
  })

  it('keeps the velocity curve as a mix part of its own, merged apart from the mappings (#168)', async () => {
    const first = await open()
    first.setVelocityCurve({ curve: 'fixed', fixed: 90, softDepth: 0.6 })
    await first.flush()
    expect((await readJson(STATE_FILE)).mix).toEqual({ velocity: { curve: 'fixed', fixed: 90 } })

    // Another store learning a mapping never overwrites the curve, nor the curve its mappings.
    const other = await open()
    other.setMidiMappings([{ channel: 1, controller: 74, target: { kind: 'macro', index: 0 } }])
    await other.flush()
    first.setVelocityCurve({ curve: 'hard', fixed: 90, softDepth: 0.6 })
    await first.dispose()
    await other.dispose()

    const second = await open()
    expect(second.mix().velocity).toEqual({ curve: 'hard', fixed: 90, softDepth: 0.6 })
    expect(second.mix().midi).toHaveLength(1)
    await second.dispose()

    // Back at the default, the part leaves the file.
    const third = await open()
    third.setMidiMappings([])
    third.setVelocityCurve({ curve: 'linear', fixed: 100, softDepth: 0.6 })
    await third.flush()
    expect(await readJson(STATE_FILE)).not.toHaveProperty('mix')
  })

  it('loads a bad velocity curve tolerantly, each field on its own (#168)', async () => {
    await writeJson(STATE_FILE, {
      version: 1,
      mix: { velocity: { curve: 'steep', fixed: 12.4 } },
    })
    const store = await open()
    expect(store.loadOutcome.state).toEqual({ status: 'loaded' })
    expect(store.mix().velocity).toEqual({ curve: 'linear', fixed: 12, softDepth: 0.6 })
    expect(await corruptCopies()).toEqual([])
  })

  it('keeps the soft depth beside the curve only off its default (#169)', async () => {
    const first = await open()
    first.setVelocityCurve({ curve: 'linear', fixed: 100, softDepth: 0.4 })
    await first.flush()
    expect((await readJson(STATE_FILE)).mix).toEqual({
      velocity: { curve: 'linear', fixed: 100, softDepth: 0.4 },
    })
    first.setVelocityCurve({ curve: 'hard', fixed: 100, softDepth: 0.6 })
    await first.dispose()
    expect((await readJson(STATE_FILE)).mix).toEqual({ velocity: { curve: 'hard', fixed: 100 } })
    const second = await open()
    expect(second.mix().velocity).toEqual({ curve: 'hard', fixed: 100, softDepth: 0.6 })
    expect(second.droppedPedalMappings).toBe(0)
    await second.dispose()
  })

  it('counts the mappings it drops on the sostenuto and soft pedals, for the notice (#169)', async () => {
    await writeJson(STATE_FILE, {
      version: 1,
      mix: {
        midi: [
          { channel: 1, controller: 66, target: { kind: 'macro', index: 0 } },
          { channel: 1, controller: 74, target: { kind: 'macro', index: 1 } },
        ],
      },
    })
    const store = await open()
    expect(store.droppedPedalMappings).toBe(1)
    expect(store.mix().midi).toEqual([
      { channel: 1, controller: 74, target: { kind: 'macro', index: 1 } },
    ])
    expect(pedalMappingNotice(1)).toMatch(/1 MIDI mapping .*CC66.*sostenuto/)
    expect(pedalMappingNotice(2)).toMatch(/2 MIDI mappings /)
    await store.dispose()
    // The open wrote them out of the file: the next one has nothing to say.
    expect((await readJson(STATE_FILE)).mix).toEqual({
      midi: [{ channel: 1, controller: 74, target: { kind: 'macro', index: 1 } }],
    })
    const again = await open()
    expect(again.droppedPedalMappings).toBe(0)
    await again.dispose()
  })

  it('cleans the pedal mappings out without taking over the midi part another store saves (#169)', async () => {
    await writeJson(STATE_FILE, {
      version: 1,
      mix: { midi: [{ channel: 1, controller: 66, target: { kind: 'macro', index: 0 } }] },
    })
    const app = await open()
    const other = await open()
    other.setMidiMappings([{ channel: 1, controller: 20, target: { kind: 'macro', index: 2 } }])
    await other.flush()
    // The app's write-on-open lands after: the mapping the other learned stays.
    await app.flush()
    expect((await readJson(STATE_FILE)).mix).toEqual({
      midi: [{ channel: 1, controller: 20, target: { kind: 'macro', index: 2 } }],
    })
  })

  it('leaves the pedal mappings in the file for the app with keepPedalMappings (#169)', async () => {
    await writeJson(STATE_FILE, {
      version: 1,
      mix: {
        midi: [
          { channel: 1, controller: 66, target: { kind: 'macro', index: 0 } },
          { channel: 1, controller: 74, target: { kind: 'macro', index: 1 } },
        ],
      },
    })
    const headless = await open({ keepPedalMappings: true })
    expect(headless.droppedPedalMappings).toBe(1)
    expect(headless.mix().midi).toEqual([
      { channel: 1, controller: 74, target: { kind: 'macro', index: 1 } },
    ])
    // An unrelated write, then one of its own mappings: the pedal one rides along each time.
    headless.setMixStrip('fm', { levelDb: -6, pan: 0, mute: false, solo: false })
    await headless.flush()
    expect((await readJson(STATE_FILE)).mix).toMatchObject({
      midi: [
        { channel: 1, controller: 74, target: { kind: 'macro', index: 1 } },
        { channel: 1, controller: 66, target: { kind: 'macro', index: 0 } },
      ],
    })
    headless.setMidiMappings([{ channel: 1, controller: 20, target: { kind: 'macro', index: 2 } }])
    await headless.dispose()
    expect((await readJson(STATE_FILE)).mix).toMatchObject({
      midi: [
        { channel: 1, controller: 20, target: { kind: 'macro', index: 2 } },
        { channel: 1, controller: 66, target: { kind: 'macro', index: 0 } },
      ],
    })
    // The app still finds it, says so, and cleans it out.
    const app = await open()
    expect(app.droppedPedalMappings).toBe(1)
    await app.dispose()
    expect((await readJson(STATE_FILE)).mix).toMatchObject({
      midi: [{ channel: 1, controller: 20, target: { kind: 'macro', index: 2 } }],
    })
  })

  it('counts only the pedal mappings a load would have kept (#169)', async () => {
    await writeJson(STATE_FILE, {
      version: 1,
      mix: {
        midi: [
          { channel: 0, controller: 66, target: { kind: 'macro', index: 0 } },
          { channel: 1, controller: 66, target: { kind: 'nope' } },
          { channel: 2, controller: 67, target: { kind: 'macro', index: 3 } },
          { channel: 2, controller: 67, target: { kind: 'macro', index: 3 } },
        ],
      },
    })
    const store = await open()
    expect(store.droppedPedalMappings).toBe(1)
  })

  it('writes an effects block only where there is one, and each part of the mix only off its defaults', async () => {
    const store = await open()
    store.setEffects('subtractive', EFFECTS)
    store.setEffects('fm', DEFAULT_EFFECTS)
    store.setMixStrip('fm', { levelDb: -6, pan: 0, mute: false, solo: false })
    store.setReturns(DEFAULT_MIX.returns)
    await store.flush()
    const state = await readJson(STATE_FILE)
    expect(Object.keys(state).sort()).toEqual(['activeEngine', 'engines', 'mix', 'version'])
    const engines = state.engines as Record<string, Record<string, unknown>>
    expect(engines.subtractive?.effects).toEqual(EFFECTS)
    expect(engines.fm).not.toHaveProperty('effects')
    // Only fm's strip, and no other part.
    expect(state.mix).toEqual(
      { mix: { strips: { fm: { levelDb: -6, pan: 0, mute: false, solo: false, toBench: 0 } } } }
        .mix,
    )

    store.setMixStrip('fm', DEFAULT_MIX_STRIP)
    await store.flush()
    expect(await readJson(STATE_FILE)).not.toHaveProperty('mix')
  })

  it('tolerates a bad block or mix without setting the file aside: each slot and field on its own', async () => {
    await writeJson(STATE_FILE, {
      version: 1,
      engines: {
        subtractive: {
          params: {},
          effects: {
            inserts: [{ type: 'reverb' }, { type: 'drive', params: { driveDb: 99 } }],
            sends: { reverb: 7 },
            assignments: 'none',
          },
        },
        fm: { params: {}, effects: 12 },
      },
      mix: {
        strips: { fm: { levelDb: -200 } },
        returns: null,
        master: { compRatio: 'x', highDb: 3 },
        midi: 'no',
      },
    })
    const store = await open()
    expect(store.loadOutcome.state).toEqual({ status: 'loaded' })
    expect(store.effects('subtractive').inserts.map((insert) => insert?.type ?? null)).toEqual([
      null,
      'drive',
      null,
      null,
    ])
    expect(store.effects('subtractive').inserts[1]?.params.driveDb).toBe(36)
    expect(store.effects('subtractive').sends).toEqual({ reverb: 1, delay: 0, drive: 0 })
    expect(store.effects('fm')).toEqual(DEFAULT_EFFECTS)
    expect(store.mix().strips.fm.levelDb).toBe(-90)
    expect(store.mix().returns).toEqual(DEFAULT_MIX.returns)
    expect(store.mix().master).toEqual({ ...DEFAULT_MIX.master, highDb: 3 })
    expect(store.mix().midi).toEqual([])
    expect(await corruptCopies()).toEqual([])
  })

  it('an effects change marks the preset dirty; loading it brings its block back and clean', async () => {
    const store = await open()
    store.loadPreset('subtractive', 'Acid Bass')
    expect(store.status('subtractive').dirty).toBe(false)
    store.setEffects('subtractive', EFFECTS)
    expect(store.status('subtractive')).toEqual({ name: 'Acid Bass', factory: true, dirty: true })
    store.loadPreset('subtractive', 'Acid Bass')
    expect(store.effects('subtractive')).toEqual(DEFAULT_EFFECTS)
    expect(store.status('subtractive').dirty).toBe(false)
  })

  it('a factory preset with an effects block loads it; Warm Pad has a chorus and a reverb send', async () => {
    const store = await open()
    const entry = store.loadPreset('subtractive', 'Warm Pad')
    expect(entry.effects.inserts[0]?.type).toBe('chorus')
    expect(entry.effects.sends.reverb).toBe(0.35)
    expect(store.effects('subtractive')).toEqual(entry.effects)
    expect(isDefaultEffects(store.effects('subtractive'))).toBe(false)
    expect(store.status('subtractive').dirty).toBe(false)
    store.setEffects('subtractive', {
      ...entry.effects,
      sends: { reverb: 0.5, delay: 0, drive: 0 },
    })
    expect(store.status('subtractive').dirty).toBe(true)
  })

  it('a user preset keeps the block it was saved with, in presets.json only where there is one', async () => {
    const first = await open()
    first.setEffects('subtractive', EFFECTS)
    first.savePreset('subtractive', 'Chorused')
    first.savePreset('fm', 'Plain')
    expect(first.status('subtractive').dirty).toBe(false)
    first.setEffects('subtractive', DEFAULT_EFFECTS)
    expect(first.status('subtractive').dirty).toBe(true)
    await first.dispose()

    const presets = await readJson(PRESETS_FILE)
    const user = presets.user as Record<string, Record<string, unknown>[]>
    expect(user.subtractive?.[0]?.effects).toEqual(EFFECTS)
    expect(user.fm?.[0]).not.toHaveProperty('effects')

    const second = await open()
    expect(second.status('subtractive').dirty).toBe(true)
    const entry = second.loadPreset('subtractive', 'Chorused')
    expect(entry.effects).toEqual(EFFECTS)
    expect(second.effects('subtractive')).toEqual(EFFECTS)
    expect(second.status('subtractive').dirty).toBe(false)
  })

  it('Init empties the block too', async () => {
    const store = await open()
    store.setEffects('subtractive', EFFECTS)
    store.loadInit('subtractive')
    expect(store.effects('subtractive')).toEqual(DEFAULT_EFFECTS)
  })

  it('the mix never moves with a preset: a load leaves every part as it was', async () => {
    const store = await open()
    store.setMixStrip('subtractive', { levelDb: -12, pan: 0, mute: false, solo: true })
    store.setMasterSection({ ...DEFAULT_MIX.master, lowDb: 3 })
    const before = store.mix()
    store.loadPreset('subtractive', 'Warm Pad')
    store.loadInit('subtractive')
    expect(store.mix()).toBe(before)
  })

  it('two stores: each part of the mix, and each strip, is written only by the store that changed it', async () => {
    const a = await open()
    const b = await open()
    a.setMasterSection({ ...DEFAULT_MIX.master, lowDb: 3 })
    await a.flush()
    b.setMixStrip('fm', { levelDb: -6, pan: 0, mute: false, solo: false })
    b.setEffects('fm', EFFECTS)
    await b.flush()
    const c = await open()
    expect(c.mix().master.lowDb).toBe(3)
    expect(c.mix().strips.fm.levelDb).toBe(-6)
    // (The block's assignment is onto subtractive, so on fm only the chorus and the send stay.)
    expect(c.effects('fm')).toEqual({ ...EFFECTS, assignments: [] })
    // b never adopts a's master, nor a b's strip: each plays its own mix.
    expect(b.mix().master.lowDb).toBe(0)
    expect(a.mix().strips.fm.levelDb).toBe(0)
    // A strip from each: both land, a's write never reverts b's strip.
    a.setMixStrip('subtractive', { levelDb: -3, pan: 0, mute: false, solo: false })
    await a.flush()
    const d = await open()
    expect(d.mix().strips.subtractive.levelDb).toBe(-3)
    expect(d.mix().strips.fm.levelDb).toBe(-6)
    // The same strip from both: the last to write holds it whole.
    b.setMixStrip('subtractive', { levelDb: 0, pan: 0.5, mute: false, solo: false })
    await b.flush()
    expect((await open()).mix().strips.subtractive).toEqual({
      levelDb: 0,
      pan: 0.5,
      mute: false,
      solo: false,
      toBench: 0,
    })
  })

  it('a mix part changed while a state write is landing is written next, not dropped', async () => {
    const store = await open()
    store.setMasterSection({ ...DEFAULT_MIX.master, lowDb: 3 })
    // The same part again: the write in flight took in the first change only.
    fsHooks.beforeRename = (_from, to) => {
      if (to !== join(dir, STATE_FILE)) return
      fsHooks.beforeRename = null
      store.setMasterSection({ ...DEFAULT_MIX.master, lowDb: 6 })
      store.setEffects('fm', EFFECTS)
    }
    await store.flush()
    expect(fsHooks.beforeRename).toBeNull()
    const reopened = await open()
    expect(reopened.mix().master.lowDb).toBe(6)
    expect(reopened.effects('fm').inserts[0]?.type).toBe('chorus')
  })
})
