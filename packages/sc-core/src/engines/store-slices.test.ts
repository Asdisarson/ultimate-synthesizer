import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SLICE_NONE, type SliceBlock, sliceEqualPoints } from './slices.js'
import { EngineStore, type EngineStoreOptions, PRESETS_FILE, STATE_FILE } from './store.js'

/**
 * The Sampler's slices on disk (#132): an optional `slices` block on the
 * sampler's slot in state.json and on its user presets, additive and tolerant
 * like the performance and effects blocks. Both files stay version 1.
 */

const NOW = new Date('2026-11-19T12:00:00.000Z')
const KIT: SliceBlock = { points: [0, 0.2, 0.55, 0.8], frames: 88_200 }
const EQUAL: SliceBlock = { points: sliceEqualPoints(8), frames: null }

let dir: string
let stores: EngineStore[]

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-engine-store-slices-'))
  stores = []
})

afterEach(async () => {
  for (const store of stores) await store.dispose().catch(() => {})
  await rm(dir, { recursive: true, force: true })
})

async function open(opts: EngineStoreOptions = {}): Promise<EngineStore> {
  const store = await EngineStore.open(dir, { debounceMs: 60_000, now: () => NOW, ...opts })
  stores.push(store)
  return store
}

async function readJson(name: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(dir, name), 'utf8')) as Record<string, unknown>
}

async function writeJson(name: string, value: unknown): Promise<void> {
  await writeFile(join(dir, name), JSON.stringify(value), 'utf8')
}

const samplerSlot = async (): Promise<Record<string, unknown>> =>
  ((await readJson(STATE_FILE)).engines as Record<string, Record<string, unknown>>).sampler ?? {}

const samplerPresets = async (): Promise<Record<string, unknown>[]> =>
  ((await readJson(PRESETS_FILE)).user as Record<string, Record<string, unknown>[]>).sampler ?? []

describe('round trip', () => {
  it('the slices of the slot and of a user preset survive a restart', async () => {
    const first = await open()
    first.setSlices('sampler', KIT)
    first.savePreset('sampler', 'Break Kit')
    await first.dispose()

    const second = await open()
    expect(second.loadOutcome).toEqual({
      state: { status: 'loaded' },
      presets: { status: 'loaded' },
    })
    expect(second.slices('sampler')).toEqual(KIT)
    expect(second.presets('sampler').user[0]?.slices).toEqual(KIT)
    expect(second.status('sampler')).toEqual({ name: 'Break Kit', factory: false, dirty: false })
    // Additive: both files stay version 1.
    expect((await readJson(STATE_FILE)).version).toBe(1)
    expect((await readJson(PRESETS_FILE)).version).toBe(1)
  })

  it('an equal division keeps its null frame count', async () => {
    const first = await open()
    first.setSlices('sampler', EQUAL)
    await first.dispose()
    expect((await open()).slices('sampler')).toEqual(EQUAL)
  })

  it('normalizes what it is given, as a load would', async () => {
    const store = await open()
    store.setSlices('sampler', { points: [0.5, 0, 0.5, 2], frames: 10 })
    expect(store.slices('sampler')).toEqual({ points: [0, 0.5], frames: 10 })
  })
})

describe('written only when there are slices', () => {
  it('a sampler without slices writes no block, in its slot or its preset', async () => {
    const store = await open()
    store.setParams('sampler', { cutoff: 900 })
    store.savePreset('sampler', 'Plain')
    await store.flush()
    expect(Object.keys(await samplerSlot()).sort()).toEqual(['params', 'preset'])
    expect(Object.keys((await samplerPresets())[0] ?? {}).sort()).toEqual([
      'name',
      'params',
      'updatedAt',
    ])
  })

  it('a kit writes it, and clearing the slices takes it out again', async () => {
    const store = await open()
    store.setSlices('sampler', KIT)
    store.savePreset('sampler', 'Break Kit')
    await store.flush()
    expect((await samplerSlot()).slices).toEqual(KIT)
    expect((await samplerPresets())[0]?.slices).toEqual(KIT)

    store.setSlices('sampler', SLICE_NONE)
    await store.flush()
    expect(Object.keys(await samplerSlot()).sort()).toEqual(['params', 'preset'])
  })
})

describe('a file from before loads as it was', () => {
  const OLD_STATE = {
    version: 1,
    activeEngine: 'sampler',
    engines: { sampler: { params: { cutoff: 5000 }, preset: 'Old One' } },
  }
  const OLD_PRESETS = {
    version: 1,
    user: {
      sampler: [{ name: 'Old One', params: { cutoff: 5000 }, updatedAt: NOW.toISOString() }],
    },
  }

  it('reads as no slices, and neither file is rewritten until something changes', async () => {
    await writeJson(STATE_FILE, OLD_STATE)
    await writeJson(PRESETS_FILE, OLD_PRESETS)
    const before = {
      state: await readFile(join(dir, STATE_FILE), 'utf8'),
      presets: await readFile(join(dir, PRESETS_FILE), 'utf8'),
    }
    const store = await open()
    expect(store.slices('sampler')).toEqual(SLICE_NONE)
    expect(store.presets('sampler').user[0]?.slices).toBeUndefined()
    expect(store.status('sampler')).toEqual({ name: 'Old One', factory: false, dirty: false })
    await store.flush()
    expect(await readFile(join(dir, STATE_FILE), 'utf8')).toBe(before.state)
    expect(await readFile(join(dir, PRESETS_FILE), 'utf8')).toBe(before.presets)
  })

  it('gains no slices key when another engine changes', async () => {
    await writeJson(STATE_FILE, OLD_STATE)
    const store = await open()
    store.setParams('fm', { index: 2 })
    await store.flush()
    expect(Object.keys(await samplerSlot()).sort()).toEqual(['params', 'preset'])
  })
})

describe('tolerant load: a bad block never sets a file aside', () => {
  it('a block of the wrong type is no slices; a block with junk in it keeps its good points', async () => {
    await writeJson(STATE_FILE, {
      version: 1,
      engines: {
        sampler: {
          params: {},
          preset: null,
          slices: { points: [0.5, 'x', null, 0.1, 7, -1], frames: 'long', lanes: true },
        },
      },
    })
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: {
        sampler: [
          { name: 'Bad Block', params: {}, slices: 'sixteen', updatedAt: NOW.toISOString() },
          {
            name: 'Too Many',
            params: {},
            slices: { points: Array.from({ length: 40 }, (_, i) => i / 40), frames: 500 },
            updatedAt: NOW.toISOString(),
          },
        ],
      },
    })
    const store = await open()
    expect(store.loadOutcome).toEqual({
      state: { status: 'loaded' },
      presets: { status: 'loaded' },
    })
    expect((await readdir(dir)).filter((name) => name.includes('.corrupt-'))).toEqual([])
    expect(store.slices('sampler')).toEqual({ points: [0, 0.1, 0.5], frames: null })
    const [bad, many] = store.presets('sampler').user
    expect(bad?.slices).toBeUndefined()
    expect(many?.slices?.points).toHaveLength(16)
    expect(many?.slices?.frames).toBe(500)
  })
})

describe('the sampler alone has slices', () => {
  it('no other engine takes them, the granular engine included', async () => {
    const store = await open()
    expect(() => store.setSlices('granular', KIT)).toThrow(/has no slices/)
    expect(() => store.setSlices('subtractive', KIT)).toThrow(/has no slices/)
    expect(store.slices('granular')).toEqual(SLICE_NONE)
    expect(store.slices('subtractive')).toEqual(SLICE_NONE)
  })

  it('a block stored on another engine is not read, and goes at the next write', async () => {
    await writeJson(STATE_FILE, {
      version: 1,
      engines: { granular: { params: {}, preset: null, slices: KIT } },
    })
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: {
        granular: [{ name: 'Mist Bed', params: {}, slices: KIT, updatedAt: NOW.toISOString() }],
      },
    })
    const store = await open()
    expect(store.slices('granular')).toEqual(SLICE_NONE)
    expect(store.presets('granular').user[0]?.slices).toBeUndefined()
    store.setParams('granular', { position: 0.4 })
    store.savePreset('granular', 'Mist Bed')
    await store.flush()
    const engines = (await readJson(STATE_FILE)).engines as Record<string, Record<string, unknown>>
    expect(engines.granular).not.toHaveProperty('slices')
    const user = (await readJson(PRESETS_FILE)).user as Record<string, Record<string, unknown>[]>
    expect(user.granular?.[0]).not.toHaveProperty('slices')
  })
})

describe('presets carry the slices', () => {
  it('loading a user preset brings its slices back; one without slices leaves none', async () => {
    const store = await open()
    store.setSlices('sampler', KIT)
    store.savePreset('sampler', 'Break Kit')
    store.setSlices('sampler', EQUAL)
    store.loadPreset('sampler', 'Break Kit')
    expect(store.slices('sampler')).toEqual(KIT)
    // A factory preset holds no slices: the Sampler plays as one pitched sample again.
    store.loadPreset('sampler', 'Tape Voice')
    expect(store.slices('sampler')).toEqual(SLICE_NONE)
  })

  it('Init clears the slices and keeps the sample', async () => {
    const store = await open()
    store.setSamplePath('sampler', '/samples/break.wav')
    store.setSlices('sampler', KIT)
    store.loadInit('sampler')
    expect(store.slices('sampler')).toEqual(SLICE_NONE)
    expect(store.samplePath('sampler')).toBe('/samples/break.wav')
  })

  it('moving a slice off the preset marks it changed, and back again clears the mark', async () => {
    const store = await open()
    store.setSlices('sampler', KIT)
    store.savePreset('sampler', 'Break Kit')
    expect(store.status('sampler').dirty).toBe(false)
    store.setSlices('sampler', { ...KIT, points: [0, 0.25, 0.55, 0.8] })
    expect(store.status('sampler').dirty).toBe(true)
    store.setSlices('sampler', KIT)
    expect(store.status('sampler').dirty).toBe(false)
    // Slices cut onto a preset that had none: changed too.
    store.loadPreset('sampler', 'Tape Voice')
    store.setSlices('sampler', EQUAL)
    expect(store.status('sampler').dirty).toBe(true)
  })
})
