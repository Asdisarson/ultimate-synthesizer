import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EngineStore } from '@usyn/sc-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openEngineStore, saveFailedNotice } from './engine-store-open.js'

/**
 * How main opens the engine store at launch, and what it tells the window
 * (#41): a temp dir stands in for the instance's support dir.
 */

let dir: string
let opened: EngineStore[]
const logged: string[] = []
/** Dirs a test made unwritable: writable again before the teardown removes them. */
const unwritable: string[] = []
const log = (line: string) => logged.push(line)

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-store-open-'))
  opened = []
  logged.length = 0
})

afterEach(async () => {
  for (const path of unwritable.splice(0)) await chmod(path, 0o755).catch(() => {})
  for (const store of opened) await store.dispose().catch(() => {})
  await chmod(join(dir, 'presets.json'), 0o644).catch(() => {})
  await chmod(join(dir, 'state.json'), 0o644).catch(() => {})
  await rm(dir, { recursive: true, force: true })
})

async function openIn(at: string, open?: (dir: string) => Promise<EngineStore>) {
  const result = await openEngineStore(at, { open, log })
  if (result.store) opened.push(result.store)
  return result
}

describe('openEngineStore', () => {
  it('a store that saves: no notice, and nothing logged', async () => {
    const { store, storage } = await openIn(dir)
    expect(store).toBeInstanceOf(EngineStore)
    expect(storage).toBeNull()
    expect(logged).toEqual([])
  })

  it('a store that cannot open: no store (the session runs in memory), and a memory notice naming the dir and why', async () => {
    const { store, storage } = await openIn(dir, async () => {
      throw new Error('EACCES: permission denied')
    })
    expect(store).toBeUndefined()
    expect(storage?.kind).toBe('memory')
    expect(storage?.detail).toContain(dir)
    expect(storage?.detail).toContain('EACCES: permission denied')
    expect(storage?.detail).toMatch(/nothing is saved/)
    expect(logged.join('\n')).toMatch(/could not open the engine store/)
  })

  it('a presets.json it cannot read: the store opens read-only, with a notice naming the file and why', async () => {
    await writeFile(join(dir, 'presets.json'), '{"version":1}', 'utf8')
    await chmod(join(dir, 'presets.json'), 0o000)
    const { store, storage } = await openIn(dir)
    expect(store?.readOnly).toBe(true)
    expect(storage?.kind).toBe('readOnly')
    expect(storage?.detail).toMatch(/the presets file could not be read \(EACCES/)
    expect(storage?.detail).toMatch(/not saved/)
  })

  it('a state.json it cannot read: read-only too, naming the state file', async () => {
    await writeFile(join(dir, 'state.json'), '{"version":1}', 'utf8')
    await chmod(join(dir, 'state.json'), 0o000)
    const { storage } = await openIn(dir)
    expect(storage?.kind).toBe('readOnly')
    expect(storage?.detail).toMatch(/the state file could not be read/)
  })

  it('opens the store with the debounce it is given (the app smoke sets it long, #41)', async () => {
    const { store } = await openEngineStore(dir, { debounceMs: 60_000, log })
    if (store) opened.push(store)
    store?.setParams('fm', { index: 3 })
    await new Promise((resolve) => setTimeout(resolve, 400)) // past the default 250 ms
    expect(existsSync(join(dir, 'state.json'))).toBe(false)
    await store?.flush()
    expect(existsSync(join(dir, 'state.json'))).toBe(true)
  })

  it('a support dir it cannot write: the open finds nothing wrong, but the first failed save is handed on (#41)', async () => {
    await writeFile(join(dir, 'state.json'), '{"version":1}', 'utf8')
    await chmod(dir, 0o555)
    unwritable.push(dir)
    const failures: Error[] = []
    const { store, storage } = await openEngineStore(dir, {
      debounceMs: 5,
      log,
      onSaveError: (err) => failures.push(err),
    })
    if (store) opened.push(store)
    // Nothing at the open says so: the files read fine.
    expect(storage).toBeNull()
    expect(store?.readOnly).toBe(false)
    store?.setParams('fm', { index: 3 })
    await vi.waitFor(() => expect(failures.length).toBeGreaterThan(0), { timeout: 2000 })
    expect(failures[0]?.message).toMatch(/EACCES|permission/i)
    expect(logged.join('\n')).toMatch(/could not save engine state/)
    await expect(store?.flush()).rejects.toThrow()
    expect(saveFailedNotice(failures[0] as Error)).toMatchObject({ kind: 'unsaved' })
  })

  it('a read-only (0444) state.json in a writable dir still saves: the write replaces it by rename', async () => {
    await writeFile(join(dir, 'state.json'), '{"version":1}', 'utf8')
    await chmod(join(dir, 'state.json'), 0o444)
    const { store, storage } = await openIn(dir)
    expect(storage).toBeNull()
    store?.setParams('fm', { index: 3 })
    await expect(store?.flush()).resolves.toBeUndefined()
    expect(await readFile(join(dir, 'state.json'), 'utf8')).toMatch(/"index": 3/)
  })

  it('a bad file it could set aside is no notice: saving works, onto a fresh file', async () => {
    await writeFile(join(dir, 'presets.json'), 'not json', 'utf8')
    const { store, storage } = await openIn(dir)
    expect(store?.readOnly).toBe(false)
    expect(storage).toBeNull()
    expect(logged.join('\n')).toMatch(/was corrupt \(moved to/)
  })
})
