import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { DebouncedJsonWriter, readJsonFile, writeJsonFileAtomic } from './json-file.js'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-json-file-'))
})

afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

const schema = z.object({ count: z.number().int(), label: z.string().default('none') })
const defaults = () => ({ count: 0, label: 'default' })

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8'))
}

describe('readJsonFile', () => {
  it('returns the defaults, and creates nothing, when the file does not exist', async () => {
    const path = join(dir, 'settings.json')

    const result = await readJsonFile(path, schema, defaults)

    expect(result).toEqual({
      value: { count: 0, label: 'default' },
      outcome: { status: 'missing' },
    })
    expect(await readdir(dir)).toEqual([])
  })

  it('returns the schema-parsed value of a valid file', async () => {
    const path = join(dir, 'settings.json')
    await writeFile(path, '{"count": 3}')

    const result = await readJsonFile(path, schema, defaults)

    expect(result).toEqual({ value: { count: 3, label: 'none' }, outcome: { status: 'loaded' } })
  })

  it('quarantines a corrupt file to .corrupt-<ts> and returns the defaults', async () => {
    const path = join(dir, 'settings.json')
    await writeFile(path, '{"count": 3,')

    const result = await readJsonFile(path, schema, defaults)

    expect(result.value).toEqual({ count: 0, label: 'default' })
    expect(result.outcome).toMatchObject({ status: 'quarantined', reason: 'corrupt' })
    const movedTo = result.outcome.status === 'quarantined' ? result.outcome.movedTo : null
    expect(movedTo).toMatch(/[/\\]settings\.json\.corrupt-\d{4}-\d\d-\d\dT[\d-]+Z$/)
    expect(await readFile(movedTo as string, 'utf8')).toBe('{"count": 3,')
    expect(existsSync(path)).toBe(false)
  })

  it('quarantines a file that is JSON but fails the schema', async () => {
    const path = join(dir, 'settings.json')
    await writeFile(path, '{"count": "three"}')

    const result = await readJsonFile(path, schema, defaults)

    expect(result.value).toEqual({ count: 0, label: 'default' })
    expect(result.outcome).toMatchObject({ status: 'quarantined', reason: 'invalid' })
    expect(await readdir(dir)).toEqual([expect.stringMatching(/^settings\.json\.corrupt-/)])
  })

  it('reports an unreadable path without moving it', async () => {
    const path = join(dir, 'settings.json')
    await mkdir(path)

    const result = await readJsonFile(path, schema, defaults)

    expect(result.value).toEqual({ count: 0, label: 'default' })
    expect(result.outcome.status).toBe('unreadable')
    expect(await readdir(dir)).toEqual(['settings.json'])
  })
})

describe('writeJsonFileAtomic', () => {
  it('writes the value as JSON, creating missing parent dirs', async () => {
    const path = join(dir, 'a', 'b', 'state.json')

    await writeJsonFileAtomic(path, { count: 7 })

    expect(await readJson(path)).toEqual({ count: 7 })
  })

  it('replaces the file by rename instead of rewriting it in place', async () => {
    const path = join(dir, 'state.json')
    await writeJsonFileAtomic(path, { count: 1 })
    const before = await stat(path)

    await writeJsonFileAtomic(path, { count: 2 })

    expect((await stat(path)).ino).not.toBe(before.ino)
    expect(await readJson(path)).toEqual({ count: 2 })
    expect(await readdir(dir)).toEqual(['state.json'])
  })

  it('removes its temp file when the final rename fails', async () => {
    const path = join(dir, 'state.json')
    await mkdir(path) // a directory where the file should go — rename fails
    await writeFile(join(path, 'keep'), 'x')

    await expect(writeJsonFileAtomic(path, { count: 1 })).rejects.toThrow()

    expect(await readdir(dir)).toEqual(['state.json'])
  })
})

describe('DebouncedJsonWriter', () => {
  it('coalesces saves inside the debounce window into one write of the latest value', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const path = join(dir, 'state.json')
    const writer = new DebouncedJsonWriter(path, { debounceMs: 100 })

    writer.save({ count: 1 })
    vi.advanceTimersByTime(99)
    writer.save({ count: 2 }) // restarts the window
    vi.advanceTimersByTime(99)
    expect(writer.pending).toBe(true)

    vi.advanceTimersByTime(1)
    expect(writer.pending).toBe(false)
    await writer.flush()
    expect(await readJson(path)).toEqual({ count: 2 })
  })

  it('flush writes a pending value at once', async () => {
    const path = join(dir, 'state.json')
    const writer = new DebouncedJsonWriter(path, { debounceMs: 60_000 })

    writer.save({ count: 5 })
    await writer.flush()

    expect(writer.pending).toBe(false)
    expect(await readJson(path)).toEqual({ count: 5 })
  })

  it('flush with nothing pending writes nothing', async () => {
    const path = join(dir, 'state.json')
    const writer = new DebouncedJsonWriter(path, { debounceMs: 10 })

    await writer.flush()

    expect(existsSync(path)).toBe(false)
  })

  it('flush waits for a write already in flight', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const path = join(dir, 'state.json')
    const writer = new DebouncedJsonWriter(path, { debounceMs: 100 })

    writer.save({ count: 9 })
    vi.advanceTimersByTime(100) // the write starts; nothing is on disk until it completes
    expect(existsSync(path)).toBe(false)

    await writer.flush()
    expect(await readJson(path)).toEqual({ count: 9 })
  })

  it('reports a failed background write through onError, and a later save still lands', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const path = join(dir, 'state.json')
    await mkdir(path)
    await writeFile(join(path, 'keep'), 'x')
    const onError = vi.fn()
    const writer = new DebouncedJsonWriter(path, { debounceMs: 100, onError })

    writer.save({ count: 1 })
    vi.advanceTimersByTime(100)
    await writer.flush()
    expect(onError).toHaveBeenCalledOnce()
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error)

    await rm(path, { recursive: true })
    writer.save({ count: 2 })
    await writer.flush()
    expect(await readJson(path)).toEqual({ count: 2 })
  })

  it('flush rejects when the write it starts fails', async () => {
    const path = join(dir, 'state.json')
    await mkdir(path)
    await writeFile(join(path, 'keep'), 'x')
    const onError = vi.fn()
    const writer = new DebouncedJsonWriter(path, { debounceMs: 60_000, onError })

    writer.save({ count: 1 })

    await expect(writer.flush()).rejects.toThrow()
    expect(onError).not.toHaveBeenCalled()
  })
})
