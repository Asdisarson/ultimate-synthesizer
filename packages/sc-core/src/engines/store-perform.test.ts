import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_PERFORMANCE, type PerformanceBlock } from './perform/schema.js'
import { EngineStore, type EngineStoreOptions, PRESETS_FILE, STATE_FILE } from './store.js'

/**
 * The performance layer on disk (#57, #50 50.1-50.6): an optional
 * `performance` block per engine slot and per user preset, and `clock` +
 * `transpose` in state.json — additive, both files stay version 1.
 */

const NOW = new Date('2026-10-25T12:00:00.000Z')

let dir: string
let stores: EngineStore[]
let errors: Error[]

/** A block with every field off its default. */
const FULL: PerformanceBlock = {
  voiceMode: 'legato',
  glide: 0.35,
  scale: { root: 2, name: 'dorian' },
  stepWheel: true,
  chord: { shape: 'user', spread: 2, user: [0, 2, 4, -7] },
  arp: {
    on: true,
    mode: 'downUp',
    octaves: 3,
    division: '1/8t',
    gate: 0.8,
    swing: 0.62,
    latch: true,
    pattern: [
      { kind: 'play', accent: true },
      { kind: 'tie', accent: false },
      { kind: 'rest', accent: false },
    ],
  },
}

const ARP_ON: PerformanceBlock = {
  ...DEFAULT_PERFORMANCE,
  arp: { ...DEFAULT_PERFORMANCE.arp, on: true },
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-engine-store-perform-'))
  stores = []
  errors = []
})

afterEach(async () => {
  for (const store of stores) await store.dispose().catch(() => {})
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

describe('round-trip', () => {
  it('every field of the block, the clock and transpose survive a restart', async () => {
    const first = await open()
    first.setPerformance('subtractive', FULL)
    first.setPerformance('fm', { ...FULL, scale: { root: 7, mask: 0b101010110101 } })
    first.setClock({ bpm: 98.5, source: 'midi' })
    first.setTranspose(-7)
    first.savePreset('subtractive', 'Arp Line')
    await first.dispose()

    const second = await open()
    expect(second.loadOutcome).toEqual({
      state: { status: 'loaded' },
      presets: { status: 'loaded' },
    })
    expect(second.performance('subtractive')).toEqual(FULL)
    expect(second.performance('fm')).toEqual({ ...FULL, scale: { root: 7, mask: 0b101010110101 } })
    expect(second.performance('wavetable')).toEqual(DEFAULT_PERFORMANCE)
    expect(second.clock()).toEqual({ bpm: 98.5, source: 'midi' })
    expect(second.transpose).toBe(-7)
    expect(second.presets('subtractive').user[0]?.performance).toEqual(FULL)
    expect(second.status('subtractive')).toEqual({ name: 'Arp Line', factory: false, dirty: false })
    // Additive: both files stay version 1.
    expect((await readJson(STATE_FILE)).version).toBe(1)
    expect((await readJson(PRESETS_FILE)).version).toBe(1)
  })

  it('writes the block only where it differs from the defaults, and clock/transpose only once set', async () => {
    const store = await open()
    store.setPerformance('fm', ARP_ON)
    store.setParams('subtractive', { cutoff: 900 })
    store.savePreset('subtractive', 'Plain')
    await store.flush()
    const state = await readJson(STATE_FILE)
    expect(Object.keys(state).sort()).toEqual(['activeEngine', 'engines', 'version'])
    const engines = state.engines as Record<string, Record<string, unknown>>
    expect(Object.keys(engines.subtractive ?? {}).sort()).toEqual(['params', 'preset'])
    expect(engines.fm?.performance).toEqual(ARP_ON)
    const presets = await readJson(PRESETS_FILE)
    const plain = (presets.user as Record<string, Record<string, unknown>[]>).subtractive?.[0]
    expect(Object.keys(plain ?? {}).sort()).toEqual(['name', 'params', 'updatedAt'])

    store.setClock({ bpm: 140, source: 'internal' })
    store.setTranspose(5)
    await store.flush()
    expect(await readJson(STATE_FILE)).toMatchObject({
      clock: { bpm: 140, source: 'internal' },
      transpose: 5,
    })
  })

  it('an in-memory store holds the block, the clock and transpose too', () => {
    const store = EngineStore.inMemory()
    expect(store.performance('subtractive')).toEqual(DEFAULT_PERFORMANCE)
    expect(store.clock()).toEqual({ bpm: 120, source: 'internal' })
    expect(store.transpose).toBe(0)
    store.setPerformance('subtractive', FULL)
    store.setClock({ bpm: 90, source: 'internal' })
    store.setTranspose(12)
    expect(store.performance('subtractive')).toEqual(FULL)
    expect(store.clock()).toEqual({ bpm: 90, source: 'internal' })
    expect(store.transpose).toBe(12)
  })
})

describe('a v1 file from before the performance layer', () => {
  const OLD_STATE = {
    version: 1,
    activeEngine: 'fm',
    engines: { fm: { params: { index: 4 }, preset: 'Bell' } },
  }
  const OLD_PRESETS = {
    version: 1,
    user: {
      subtractive: [{ name: 'Old One', params: { cutoff: 700 }, updatedAt: NOW.toISOString() }],
    },
  }

  it('loads the defaults and is not rewritten until a change', async () => {
    await writeJson(STATE_FILE, OLD_STATE)
    await writeJson(PRESETS_FILE, OLD_PRESETS)
    const before = {
      state: await readFile(join(dir, STATE_FILE), 'utf8'),
      presets: await readFile(join(dir, PRESETS_FILE), 'utf8'),
      stateMtime: (await stat(join(dir, STATE_FILE))).mtimeMs,
    }
    const store = await open()
    expect(store.loadOutcome.state).toEqual({ status: 'loaded' })
    for (const engine of ['subtractive', 'fm', 'granular'] as const) {
      expect(store.performance(engine)).toEqual(DEFAULT_PERFORMANCE)
    }
    expect(store.clock()).toEqual({ bpm: 120, source: 'internal' })
    expect(store.transpose).toBe(0)
    expect(store.presets('subtractive').user[0]?.performance).toEqual(DEFAULT_PERFORMANCE)
    expect(store.status('fm').name).toBe('Bell')
    await store.dispose()
    expect(await readFile(join(dir, STATE_FILE), 'utf8')).toBe(before.state)
    expect(await readFile(join(dir, PRESETS_FILE), 'utf8')).toBe(before.presets)
    expect((await stat(join(dir, STATE_FILE))).mtimeMs).toBe(before.stateMtime)

    const changed = await open()
    changed.setPerformance('fm', ARP_ON)
    await changed.flush()
    expect(await readJson(STATE_FILE)).toMatchObject({
      version: 1,
      activeEngine: 'fm',
      engines: { fm: { params: { index: 4 }, preset: 'Bell', performance: ARP_ON } },
    })
  })
})

describe('tolerant load: drift never sets a file aside', () => {
  it('a preset or slot with an unknown performance field is kept, not quarantined; its known fields stay', async () => {
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: {
        subtractive: [
          {
            name: 'Future',
            params: {},
            performance: {
              ...FULL,
              ratchet: 4,
              arp: { ...FULL.arp, mode: 'spiral', probability: 0.5 },
            },
            updatedAt: NOW.toISOString(),
          },
        ],
      },
    })
    await writeJson(STATE_FILE, {
      version: 1,
      activeEngine: 'subtractive',
      engines: {
        subtractive: { params: {}, preset: 'Future', performance: { ...FULL, morph: true } },
      },
      clock: { bpm: 999, source: 'smpte', swingFeel: 'mpc' },
      transpose: 30.4,
    })
    const store = await open()
    expect(store.loadOutcome).toEqual({
      state: { status: 'loaded' },
      presets: { status: 'loaded' },
    })
    expect((await readdir(dir)).filter((name) => name.includes('.corrupt-'))).toEqual([])
    expect(store.presets('subtractive').user[0]?.performance).toEqual({
      ...FULL,
      arp: { ...FULL.arp, mode: 'up' },
    })
    expect(store.performance('subtractive')).toEqual(FULL)
    expect(store.clock()).toEqual({ bpm: 300, source: 'internal' })
    expect(store.transpose).toBe(24)
  })

  it('a block, clock or transpose of the wrong type falls back to the defaults', async () => {
    await writeJson(STATE_FILE, {
      version: 1,
      engines: { fm: { params: {}, preset: null, performance: 'arp please' } },
      clock: [120],
      transpose: 'up',
    })
    const store = await open()
    expect(store.loadOutcome.state).toEqual({ status: 'loaded' })
    expect(store.performance('fm')).toEqual(DEFAULT_PERFORMANCE)
    expect(store.clock()).toEqual({ bpm: 120, source: 'internal' })
    expect(store.transpose).toBe(0)
  })
})

describe('presets carry the block (50.3, 50.6)', () => {
  it('loading a factory preset applies its block; Init resets the block to the defaults', async () => {
    const store = await open()
    store.setPerformance('subtractive', FULL)
    store.loadPreset('subtractive', 'Acid Bass')
    expect(store.performance('subtractive').arp).toMatchObject({
      on: true,
      mode: 'up',
      division: '1/16',
    })
    expect(store.performance('subtractive').voiceMode).toBe('poly')
    store.loadInit('subtractive')
    expect(store.performance('subtractive')).toEqual(DEFAULT_PERFORMANCE)
    store.loadPreset('subtractive', 'Warm Pad')
    expect(store.performance('subtractive')).toEqual(DEFAULT_PERFORMANCE)
  })

  it('saving writes the block; loading the user preset brings it back whole', async () => {
    const store = await open()
    store.setPerformance('subtractive', FULL)
    store.savePreset('subtractive', 'Mine')
    store.setPerformance('subtractive', ARP_ON)
    store.loadPreset('subtractive', 'Mine')
    expect(store.performance('subtractive')).toEqual(FULL)
  })

  it('the block is per engine: one engine’s change leaves the others alone', () => {
    const store = EngineStore.inMemory()
    store.setPerformance('fm', FULL)
    expect(store.performance('subtractive')).toEqual(DEFAULT_PERFORMANCE)
    store.loadInit('subtractive')
    expect(store.performance('fm')).toEqual(FULL)
  })
})

describe('the arp pattern on disk (#135, 74.11)', () => {
  const ROW = FULL.arp.pattern ?? []
  const { pattern: _row, ...ARP_NO_ROW } = FULL.arp
  /** FULL as a file from before the arp pattern held it. */
  const OLD_FULL = { ...FULL, arp: ARP_NO_ROW }

  it('an old slot and an old user preset with no row load with no row, and are not rewritten', async () => {
    await writeJson(STATE_FILE, {
      version: 1,
      activeEngine: 'subtractive',
      engines: { subtractive: { params: {}, preset: 'Old Arp', performance: OLD_FULL } },
    })
    await writeJson(PRESETS_FILE, {
      version: 1,
      user: {
        subtractive: [
          { name: 'Old Arp', params: {}, performance: OLD_FULL, updatedAt: NOW.toISOString() },
        ],
      },
    })
    const before = {
      state: await readFile(join(dir, STATE_FILE), 'utf8'),
      presets: await readFile(join(dir, PRESETS_FILE), 'utf8'),
    }
    const store = await open()
    expect(store.loadOutcome).toEqual({
      state: { status: 'loaded' },
      presets: { status: 'loaded' },
    })
    expect(store.performance('subtractive')).toEqual(OLD_FULL)
    expect('pattern' in store.performance('subtractive').arp).toBe(false)
    expect(store.presets('subtractive').user[0]?.performance).toEqual(OLD_FULL)
    expect(store.status('subtractive')).toEqual({ name: 'Old Arp', factory: false, dirty: false })
    await store.dispose()
    expect(await readFile(join(dir, STATE_FILE), 'utf8')).toBe(before.state)
    expect(await readFile(join(dir, PRESETS_FILE), 'utf8')).toBe(before.presets)
  })

  it('a row is written with its block and no field is written without one', async () => {
    const store = await open()
    store.setPerformance('subtractive', FULL)
    store.setPerformance('fm', ARP_ON)
    await store.flush()
    const engines = (await readJson(STATE_FILE)).engines as Record<
      string,
      { performance: PerformanceBlock }
    >
    expect(engines.subtractive?.performance.arp.pattern).toEqual(ROW)
    expect(engines.fm?.performance.arp).not.toHaveProperty('pattern')
  })

  it('a row alone is a block worth writing; cleared, the block is the default again and is left out', async () => {
    const store = await open()
    const rowOnly = { ...DEFAULT_PERFORMANCE, arp: { ...DEFAULT_PERFORMANCE.arp, pattern: ROW } }
    store.setPerformance('fm', rowOnly)
    await store.flush()
    const withRow = (await readJson(STATE_FILE)).engines as Record<string, Record<string, unknown>>
    expect(withRow.fm?.performance).toEqual(rowOnly)
    store.setPerformance('fm', {
      ...DEFAULT_PERFORMANCE,
      arp: { ...DEFAULT_PERFORMANCE.arp, pattern: [] },
    })
    expect(store.performance('fm')).toEqual(DEFAULT_PERFORMANCE)
    expect('pattern' in store.performance('fm').arp).toBe(false)
    await store.flush()
    const cleared = (await readJson(STATE_FILE)).engines as Record<string, Record<string, unknown>>
    expect(cleared.fm).not.toHaveProperty('performance')
  })

  it('a row makes the preset dirty; a cell changed makes a saved one dirty; Init clears the row', async () => {
    const store = await open()
    store.loadPreset('subtractive', 'Warm Pad')
    const rowOnly = { ...DEFAULT_PERFORMANCE, arp: { ...DEFAULT_PERFORMANCE.arp, pattern: ROW } }
    store.setPerformance('subtractive', rowOnly)
    expect(store.status('subtractive').dirty).toBe(true)
    store.savePreset('subtractive', 'Warm Row')
    expect(store.status('subtractive')).toEqual({ name: 'Warm Row', factory: false, dirty: false })
    store.setPerformance('subtractive', {
      ...rowOnly,
      arp: { ...rowOnly.arp, pattern: [...ROW.slice(0, 2), { kind: 'rest', accent: true }] },
    })
    expect(store.status('subtractive').dirty).toBe(true)
    store.loadPreset('subtractive', 'Warm Row')
    expect(store.performance('subtractive').arp.pattern).toEqual(ROW)
    store.loadInit('subtractive')
    expect(store.performance('subtractive')).toEqual(DEFAULT_PERFORMANCE)
    expect('pattern' in store.performance('subtractive').arp).toBe(false)
  })

  it('a damaged row in a file loads cell by cell and never sets the file aside', async () => {
    await writeJson(STATE_FILE, {
      version: 1,
      engines: {
        subtractive: {
          params: {},
          preset: null,
          performance: {
            ...FULL,
            arp: { ...FULL.arp, pattern: [{ kind: 'glide' }, { kind: 'rest', accent: 3 }, null] },
          },
        },
        fm: {
          params: {},
          preset: null,
          performance: { ...FULL, arp: { ...FULL.arp, pattern: 'x.-X' } },
        },
      },
    })
    const store = await open()
    expect(store.loadOutcome.state).toEqual({ status: 'loaded' })
    expect((await readdir(dir)).filter((name) => name.includes('.corrupt-'))).toEqual([])
    expect(store.performance('subtractive').arp.pattern).toEqual([
      { kind: 'play', accent: false },
      { kind: 'rest', accent: false },
      { kind: 'play', accent: false },
    ])
    expect(store.performance('fm')).toEqual(OLD_FULL)
  })
})

describe('dirty covers the block (50.3)', () => {
  it('an arp change makes the preset dirty, a save clears it; moved back, clean again', async () => {
    const store = await open()
    store.loadPreset('subtractive', 'Warm Pad')
    expect(store.status('subtractive').dirty).toBe(false)
    store.setPerformance('subtractive', ARP_ON)
    expect(store.status('subtractive')).toEqual({ name: 'Warm Pad', factory: true, dirty: true })
    store.setPerformance('subtractive', DEFAULT_PERFORMANCE)
    expect(store.status('subtractive').dirty).toBe(false)

    store.setPerformance('subtractive', ARP_ON)
    store.savePreset('subtractive', 'Warm Arp')
    expect(store.status('subtractive')).toEqual({ name: 'Warm Arp', factory: false, dirty: false })
    store.setPerformance('subtractive', {
      ...ARP_ON,
      arp: { ...ARP_ON.arp, gate: 0.25 },
    })
    expect(store.status('subtractive').dirty).toBe(true)
  })

  it('a factory preset with a block is clean as loaded and dirty once its arp moves', async () => {
    const store = await open()
    store.loadPreset('granular', 'Stutter')
    expect(store.status('granular').dirty).toBe(false)
    const block = store.performance('granular')
    store.setPerformance('granular', { ...block, arp: { ...block.arp, octaves: 2 } })
    expect(store.status('granular').dirty).toBe(true)
  })

  it('a dirty block survives a restart dirty', async () => {
    const first = await open()
    first.loadPreset('subtractive', 'Acid Bass')
    first.setPerformance('subtractive', DEFAULT_PERFORMANCE)
    await first.dispose()
    const second = await open()
    expect(second.status('subtractive')).toEqual({ name: 'Acid Bass', factory: true, dirty: true })
  })

  it('the clock and transpose are global, never part of a preset or its dirtiness', async () => {
    const store = await open()
    store.loadPreset('subtractive', 'Warm Pad')
    store.setClock({ bpm: 80, source: 'midi' })
    store.setTranspose(3)
    expect(store.status('subtractive').dirty).toBe(false)
    store.savePreset('subtractive', 'Saved')
    await store.flush()
    const presets = await readJson(PRESETS_FILE)
    const saved = (presets.user as Record<string, Record<string, unknown>[]>).subtractive?.[0]
    expect(saved).not.toHaveProperty('clock')
    expect(saved).not.toHaveProperty('transpose')
  })
})

describe('two stores on one dir', () => {
  it('a knob write from an idle store never puts back the tempo, transpose or block it loaded', async () => {
    const app = await open()
    const mcp = await open()
    app.setClock({ bpm: 150, source: 'internal' })
    app.setTranspose(-5)
    app.setPerformance('fm', FULL)
    await app.flush()
    mcp.setParams('subtractive', { cutoff: 1234 })
    await mcp.flush()
    const state = await readJson(STATE_FILE)
    expect(state).toMatchObject({
      clock: { bpm: 150, source: 'internal' },
      transpose: -5,
      engines: { fm: { performance: FULL }, subtractive: { params: { cutoff: 1234 } } },
    })
  })

  it('the last store to change the clock holds it', async () => {
    const a = await open()
    const b = await open()
    a.setClock({ bpm: 100, source: 'internal' })
    await a.flush()
    b.setClock({ bpm: 120, source: 'internal' })
    await b.flush()
    expect((await readJson(STATE_FILE)).clock).toBeUndefined()
    const fresh = await open()
    expect(fresh.clock()).toEqual({ bpm: 120, source: 'internal' })
  })
})
