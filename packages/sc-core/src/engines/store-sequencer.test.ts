import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type Bank, emptyBank, isEmptyBank, type Pattern, parseBank } from './perform/index.js'
import { EngineStore, type EngineStoreOptions, PRESETS_FILE, STATE_FILE } from './store.js'

/**
 * The sequencer's bank on disk (#131): one global, additive `sequencer` block in
 * state.json beside `mix`, and named pattern sets (`patternSets`) in
 * presets.json beside the user presets. Both files stay version 1.
 */

let now = new Date('2026-12-07T12:00:00.000Z')
let dir: string
let stores: EngineStore[]

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-engine-store-seq-'))
  stores = []
  now = new Date('2026-12-07T12:00:00.000Z')
})

afterEach(async () => {
  for (const store of stores) await store.dispose().catch(() => {})
  await rm(dir, { recursive: true, force: true })
})

async function open(opts: EngineStoreOptions = {}): Promise<EngineStore> {
  const store = await EngineStore.open(dir, { debounceMs: 60_000, now: () => now, ...opts })
  stores.push(store)
  return store
}

async function readJson(name: string) {
  return JSON.parse(await readFile(join(dir, name), 'utf8'))
}

/** A bank with one note on the subtractive track of slot `slot` (and a lock), and a chain. */
function bankWith(slot: number, note: number): Bank {
  const bank = emptyBank()
  const pattern = bank.patterns[slot] as Pattern
  const track = pattern.tracks.subtractive
  const patterns = bank.patterns.map((held, at) =>
    at === slot
      ? {
          ...pattern,
          tracks: {
            ...pattern.tracks,
            subtractive: {
              ...track,
              steps: [
                {
                  notes: [{ note, velocity: 100, gate: 0.5 }],
                  probability: 1,
                  nudge: 0,
                  locks: [{ param: 'cutoff', value: 900 }],
                },
              ],
            },
          },
        }
      : held,
  )
  return { patterns, chain: { links: [{ pattern: slot, repeats: 2 }], loop: false } }
}

describe('the sequencer block in state.json', () => {
  it('an empty bank writes no block, and a bank round-trips through the file', async () => {
    const store = await open()
    expect(store.sequencer()).toEqual(emptyBank())
    store.setSequencer(emptyBank())
    await store.flush()
    expect((await readJson(STATE_FILE)).sequencer).toBeUndefined()
    store.setSequencer(bankWith(3, 64))
    await store.flush()
    const disk = await readJson(STATE_FILE)
    expect(disk.version).toBe(1)
    expect(disk.sequencer.chain).toEqual({ links: [{ pattern: 3, repeats: 2 }], loop: false })
    const second = await open()
    expect(second.sequencer()).toEqual(bankWith(3, 64))
  })

  it('a state.json from before loads untouched and is not rewritten', async () => {
    const stored = JSON.stringify({ version: 1, activeEngine: 'fm', engines: {} })
    await writeFile(join(dir, STATE_FILE), stored, 'utf8')
    const store = await open()
    expect(store.sequencer()).toEqual(emptyBank())
    await store.flush()
    expect(await readFile(join(dir, STATE_FILE), 'utf8')).toBe(stored)
  })

  it('a lock on a param the catalog no longer has is dropped, its step kept', async () => {
    const bank = bankWith(0, 60)
    const raw = JSON.parse(JSON.stringify(bank))
    raw.patterns[0].tracks.subtractive.steps[0].locks.push({ param: 'noSuchParam', value: 1 })
    await writeFile(join(dir, STATE_FILE), JSON.stringify({ version: 1, sequencer: raw }), 'utf8')
    const store = await open()
    const step = store.sequencer().patterns[0]?.tracks.subtractive.steps[0]
    expect(step?.notes).toEqual([{ note: 60, velocity: 100, gate: 0.5 }])
    expect(step?.locks).toEqual([{ param: 'cutoff', value: 900 }])
  })

  it('a broken block falls back part by part', async () => {
    const good = JSON.parse(JSON.stringify(bankWith(2, 62)))
    good.patterns[1] = 'junk'
    good.patterns[4].tracks.fm = { steps: 7 }
    good.chain.links.push({ pattern: 99, repeats: 1 })
    await writeFile(join(dir, STATE_FILE), JSON.stringify({ version: 1, sequencer: good }), 'utf8')
    const store = await open()
    const bank = store.sequencer()
    expect(bank.patterns).toHaveLength(16)
    expect(bank.patterns[1]).toEqual(emptyBank().patterns[1])
    expect(bank.patterns[2]?.tracks.subtractive.steps[0]?.notes[0]?.note).toBe(62)
    expect(bank.chain.links).toEqual([{ pattern: 2, repeats: 2 }])
    expect(store.loadOutcome.state.status).toBe('loaded')
    // Not an object at all: the empty bank, the file stays where it is.
    await writeFile(join(dir, STATE_FILE), JSON.stringify({ version: 1, sequencer: 5 }), 'utf8')
    expect((await open()).sequencer()).toEqual(emptyBank())
  })

  it('two stores merge on their own parts: one writes the mix, the other the bank, neither loses the other’s', async () => {
    const a = await open()
    const b = await open()
    a.setReturns({ ...a.mix().returns, reverb: { ...a.mix().returns.reverb, type: 'gverb' } })
    b.setSequencer(bankWith(5, 67))
    await a.flush()
    await b.flush()
    const disk = await readJson(STATE_FILE)
    expect(disk.mix.returns.reverb.type).toBe('gverb')
    expect(parseBank(disk.sequencer)).toEqual(bankWith(5, 67))
    // The other way round: a store that never touched the bank keeps the file's.
    const c = await open()
    c.setMidiMappings([])
    c.setVelocityCurve(c.mix().velocity)
    c.setReturns({ ...c.mix().returns, reverb: { ...c.mix().returns.reverb, type: 'freeverb' } })
    await c.flush()
    expect(parseBank((await readJson(STATE_FILE)).sequencer)).toEqual(bankWith(5, 67))
  })

  it('changes coalesce into one debounced write', async () => {
    const store = await open({ debounceMs: 20 })
    for (let note = 40; note < 60; note++) store.setSequencer(bankWith(0, note))
    await store.flush()
    expect(parseBank((await readJson(STATE_FILE)).sequencer)).toEqual(bankWith(0, 59))
  })
})

describe('named pattern sets in presets.json', () => {
  it('save, list, load, overwrite and delete, and they survive a reopen', async () => {
    const store = await open()
    expect(store.patternSets()).toEqual([])
    store.savePatternSet('Verse', bankWith(0, 60))
    store.savePatternSet('Chorus', bankWith(1, 62))
    expect(store.patternSets().map((set) => set.name)).toEqual(['Verse', 'Chorus'])
    expect(store.patternSet('verse')).toEqual(bankWith(0, 60))
    now = new Date('2026-12-07T12:05:00.000Z')
    store.savePatternSet('VERSE', bankWith(0, 72))
    expect(store.patternSets().map((set) => set.name)).toEqual(['VERSE', 'Chorus'])
    expect(store.patternSet('Verse')).toEqual(bankWith(0, 72))
    await store.flush()
    const disk = await readJson(PRESETS_FILE)
    expect(disk.version).toBe(1)
    expect(disk.patternSets.map((set: { name: string }) => set.name)).toEqual(['VERSE', 'Chorus'])
    const second = await open()
    expect(second.patternSet('Chorus')).toEqual(bankWith(1, 62))
    second.deletePatternSet('chorus')
    expect(second.patternSets().map((set) => set.name)).toEqual(['VERSE'])
    await second.flush()
    expect((await readJson(PRESETS_FILE)).patternSets).toHaveLength(1)
    second.deletePatternSet('Verse')
    await second.flush()
    expect((await readJson(PRESETS_FILE)).patternSets).toBeUndefined()
  })

  it('follows the user presets’ name rules and refuses what they refuse', async () => {
    const store = await open()
    expect(() => store.savePatternSet('   ', emptyBank())).toThrow(/needs a name/)
    expect(() => store.savePatternSet('a\nb', emptyBank())).toThrow(/line breaks/)
    expect(() => store.savePatternSet('x'.repeat(65), emptyBank())).toThrow(/at most 64/)
    store.savePatternSet('Bell', emptyBank())
    expect(() => store.savePatternSet('BeII', emptyBank())).toThrow(/looks like your pattern set/)
    expect(() => store.patternSet('nope')).toThrow(/no pattern set/)
    expect(() => store.deletePatternSet('nope')).toThrow(/no pattern set/)
  })

  it('a presets.json from before has no sets and is not rewritten; a set with no usable name or bank is dropped', async () => {
    const stored = JSON.stringify({ version: 1, user: {} })
    await writeFile(join(dir, PRESETS_FILE), stored, 'utf8')
    const store = await open()
    expect(store.patternSets()).toEqual([])
    await store.flush()
    expect(await readFile(join(dir, PRESETS_FILE), 'utf8')).toBe(stored)
    await writeFile(
      join(dir, PRESETS_FILE),
      JSON.stringify({
        version: 1,
        patternSets: [
          { name: 'Keep', bank: bankWith(0, 60), updatedAt: 'not a date' },
          { name: '', bank: {} },
          { name: 'NoBank' },
          'junk',
        ],
      }),
      'utf8',
    )
    expect((await open()).patternSets().map((set) => set.name)).toEqual(['Keep'])
  })

  it('two stores saving different sets keep both; user presets are untouched', async () => {
    const a = await open()
    const b = await open()
    a.savePatternSet('Alpha', bankWith(0, 60))
    b.savePatternSet('Beta', bankWith(1, 61))
    b.savePreset('fm', 'My FM')
    await a.flush()
    await b.flush()
    const disk = await readJson(PRESETS_FILE)
    expect(disk.patternSets.map((set: { name: string }) => set.name).sort()).toEqual([
      'Alpha',
      'Beta',
    ])
    expect(disk.user.fm).toHaveLength(1)
    await a.reloadPresets()
    expect(
      a
        .patternSets()
        .map((set) => set.name)
        .sort(),
    ).toEqual(['Alpha', 'Beta'])
  })

  it('a set is a copy: later bank changes never move it', async () => {
    const store = await open()
    store.savePatternSet('Fixed', bankWith(0, 60))
    store.setSequencer(bankWith(0, 90))
    expect(store.patternSet('Fixed')).toEqual(bankWith(0, 60))
  })
})

describe('a store that did not change the bank leaves the file’s block as it is', () => {
  it('an unrelated write keeps a block with a stale lock and an unknown field byte-identical', async () => {
    const raw = JSON.parse(JSON.stringify(bankWith(0, 60)))
    raw.patterns[0].tracks.subtractive.steps[0].locks.push({ param: 'noSuchParam', value: 1 })
    raw.futureField = { a: 1 }
    await writeFile(join(dir, STATE_FILE), JSON.stringify({ version: 1, sequencer: raw }), 'utf8')
    const store = await open()
    store.setParams('fm', { index: 3 })
    await store.flush()
    const disk = await readJson(STATE_FILE)
    expect(disk.engines.fm.params.index).toBe(3)
    expect(JSON.stringify(disk.sequencer)).toBe(JSON.stringify(raw))
  })

  it('a garbage sequencer value survives an unrelated write', async () => {
    await writeFile(
      join(dir, STATE_FILE),
      JSON.stringify({ version: 1, sequencer: 'junk' }),
      'utf8',
    )
    const store = await open()
    store.setParams('fm', { index: 3 })
    await store.flush()
    expect((await readJson(STATE_FILE)).sequencer).toBe('junk')
  })
})

describe('isEmptyBank', () => {
  it('is true for the empty bank and false at the first step, link, bars or division', () => {
    expect(isEmptyBank(emptyBank())).toBe(true)
    expect(isEmptyBank(bankWith(15, 60))).toBe(false)
    const withBars = emptyBank()
    withBars.patterns[9] = { ...withBars.patterns[9], bars: 2 } as Pattern
    expect(isEmptyBank(withBars)).toBe(false)
    expect(isEmptyBank({ ...emptyBank(), chain: { links: [], loop: false } })).toBe(false)
    const track = emptyBank().patterns[0] as Pattern
    expect(
      isEmptyBank({
        ...emptyBank(),
        patterns: [
          { tracks: { ...track.tracks, fm: { ...track.tracks.fm, length: 8 } } },
          ...emptyBank().patterns.slice(1),
        ],
      }),
    ).toBe(false)
  })
})
