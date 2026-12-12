import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineStore, type EngineStoreOptions, STATE_FILE } from './store.js'

/**
 * What this build does not understand stays in state.json: a block or an
 * engine slot a newer build wrote is kept as it was read, through every write.
 */

let dir: string
let stores: EngineStore[]

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-engine-store-foreign-'))
  stores = []
})

afterEach(async () => {
  for (const store of stores) await store.dispose().catch(() => {})
  await rm(dir, { recursive: true, force: true })
})

async function open(opts: EngineStoreOptions = {}): Promise<EngineStore> {
  const store = await EngineStore.open(dir, { debounceMs: 60_000, ...opts })
  stores.push(store)
  return store
}

async function readState(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(dir, STATE_FILE), 'utf8')) as Record<string, unknown>
}

async function writeState(value: unknown): Promise<void> {
  await writeFile(join(dir, STATE_FILE), JSON.stringify(value), 'utf8')
}

/** A file as a newer build writes it: a block and an engine this build has never heard of. */
const NEWER_BLOCK = { tuning: { cents: [0, 13.7, -5] }, nested: { deep: [1, { two: 2 }, null] } }
const NEWER_SLOT = { params: { rate: 0.5 }, preset: 'Wow', samplePath: '/x.wav', extra: [1, 2] }

function newerFile(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    activeEngine: 'subtractive',
    engines: { subtractive: { params: { cutoff: 900 }, preset: null }, wavefold9: NEWER_SLOT },
    futureBlock: NEWER_BLOCK,
    ...extra,
  }
}

describe('what a newer build wrote in state.json', () => {
  it('survives a write of this build: an extra top-level block and an extra engines slot', async () => {
    await writeState(newerFile())
    const store = await open()
    store.setParams('subtractive', { cutoff: 1500 })
    await store.flush()
    const file = await readState()
    expect(file.futureBlock).toEqual(NEWER_BLOCK)
    const engines = file.engines as Record<string, unknown>
    expect(engines.wavefold9).toEqual(NEWER_SLOT)
    // This build's own change landed beside them, and the version is still 1.
    expect((engines.subtractive as { params: Record<string, number> }).params.cutoff).toBe(1500)
    expect(file.version).toBe(1)
  })

  it('survives a write that changes nothing the file holds of this build, and the parts a store adds', async () => {
    await writeState(newerFile())
    const store = await open()
    store.setTranspose(5)
    store.setClock({ bpm: 90, source: 'internal' })
    await store.flush()
    const file = await readState()
    expect(file.futureBlock).toEqual(NEWER_BLOCK)
    expect((file.engines as Record<string, unknown>).wavefold9).toEqual(NEWER_SLOT)
    expect(file.transpose).toBe(5)
  })

  it('a second store opened on the same file still sees them after both write', async () => {
    await writeState(newerFile())
    const a = await open()
    const b = await open()
    a.setParams('subtractive', { cutoff: 700 })
    await a.flush()
    b.setActiveEngine('fm')
    b.setParams('fm', { index: 9 })
    await b.flush()
    a.setTranspose(-3)
    await a.flush()
    const file = await readState()
    expect(file.futureBlock).toEqual(NEWER_BLOCK)
    const engines = file.engines as Record<string, unknown>
    expect(engines.wavefold9).toEqual(NEWER_SLOT)
    expect(file.activeEngine).toBe('fm')
    const c = await open()
    expect(c.activeEngine).toBe('fm')
    expect(c.params('fm').index).toBe(9)
    expect(c.params('subtractive').cutoff).toBe(700)
  })

  it('is carried from the file as it is when the write runs, not from what this store read at open', async () => {
    await writeState(newerFile())
    const store = await open()
    // Another process (a newer build) rewrites the file after this store opened it.
    const later = newerFile({ futureBlock: { replaced: true }, laterBlock: 'new' })
    ;(later.engines as Record<string, unknown>).wavefold9 = { params: { rate: 2 }, preset: null }
    ;(later.engines as Record<string, unknown>).another = { params: {}, preset: null }
    await writeState(later)
    store.setParams('subtractive', { cutoff: 2000 })
    await store.flush()
    const file = await readState()
    expect(file.futureBlock).toEqual({ replaced: true })
    expect(file.laterBlock).toBe('new')
    const engines = file.engines as Record<string, unknown>
    expect(engines.wavefold9).toEqual({ params: { rate: 2 }, preset: null })
    expect(engines.another).toEqual({ params: {}, preset: null })
  })

  it('is dropped when the file no longer holds it', async () => {
    await writeState(newerFile())
    const store = await open()
    await writeState({ version: 1, activeEngine: 'subtractive', engines: {} })
    store.setTranspose(2)
    await store.flush()
    const file = await readState()
    expect(file.futureBlock).toBeUndefined()
    expect(Object.keys(file.engines as object)).not.toContain('wavefold9')
  })

  it('never shadows a key this build knows: a default clock is absent, not the file’s old one', async () => {
    await writeState(newerFile({ clock: { bpm: 77, source: 'internal' }, transpose: 4 }))
    const store = await open()
    store.setClock({ bpm: 120, source: 'internal' })
    store.setTranspose(0)
    await store.flush()
    const file = await readState()
    expect(file.clock).toBeUndefined()
    expect(file.transpose).toBeUndefined()
    expect(file.futureBlock).toEqual(NEWER_BLOCK)
  })

  it('never shadows an engine this build knows with a raw copy', async () => {
    await writeState(newerFile())
    const store = await open()
    store.setParams('subtractive', { cutoff: 1234 })
    await store.flush()
    const engines = (await readState()).engines as Record<
      string,
      { params: Record<string, number> }
    >
    expect(engines.subtractive?.params.cutoff).toBe(1234)
    expect(Object.keys(engines).filter((id) => id === 'subtractive')).toHaveLength(1)
  })

  it('a key named __proto__ never reaches a prototype, and the write still lands', async () => {
    await writeFile(
      join(dir, STATE_FILE),
      '{"version":1,"__proto__":{"polluted":true},"engines":{"__proto__":{"x":1}}}',
      'utf8',
    )
    const store = await open()
    store.setTranspose(1)
    await store.flush()
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    const file = await readState()
    expect(file.transpose).toBe(1)
    expect(({} as Record<string, unknown>).x).toBeUndefined()
    expect(Object.getPrototypeOf(file)).toBe(Object.prototype)
    expect(Object.getPrototypeOf(file.engines)).toBe(Object.prototype)
    expect((file.polluted as unknown) ?? undefined).toBeUndefined()
  })
})
