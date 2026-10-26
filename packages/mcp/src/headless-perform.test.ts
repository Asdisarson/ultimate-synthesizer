import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STATE_FILE } from '@usyn/sc-core'
import { DEFAULT_PERFORMANCE } from '@usyn/sc-core/engines'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HeadlessManager } from './headless.js'
import { mcpPathsUnder } from './paths.js'

/**
 * Headless perform and clock (#58, 50.8): the headless rack's performance
 * block, transpose and its own clock, on the real EngineStore in a temp dir,
 * SC off (none of it needs SC, and none of it boots it).
 */
let dir: string
let manager: HeadlessManager

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-mcp-headless-perform-'))
  manager = new HeadlessManager(mcpPathsUnder(dir))
})

afterEach(async () => {
  await manager.dispose().catch(() => {})
  await rm(dir, { recursive: true, force: true })
})

async function onDisk(): Promise<Record<string, unknown>> {
  await manager.dispose()
  return JSON.parse(await readFile(join(dir, STATE_FILE), 'utf8'))
}

describe('headless perform', () => {
  it('gets the active engine’s block and the transpose, with SC off', async () => {
    expect(await manager.perform({ action: 'get' })).toEqual({
      engine: 'subtractive',
      performance: DEFAULT_PERFORMANCE,
      transpose: 0,
    })
    expect(manager.current()).toBeNull()
  })

  it('sets part of a named engine’s block and the transpose, and the store keeps both', async () => {
    const after = await manager.perform({
      action: 'set',
      engine: 'fm',
      performance: { arp: { on: true, division: '1/8' } },
      transpose: 12,
    })
    expect(after).toMatchObject({ engine: 'fm', transpose: 12 })
    expect(after.performance.arp).toMatchObject({ on: true, division: '1/8' })
    const state = (await onDisk()) as {
      transpose: number
      engines: { fm: { performance: { arp: { on: boolean } } } }
    }
    expect(state.transpose).toBe(12)
    expect(state.engines.fm.performance.arp.on).toBe(true)
  })

  it('refuses a bad set whole', async () => {
    await expect(
      manager.perform({ action: 'set', transpose: 2, performance: { voiceMode: 'duo' } } as never),
    ).rejects.toThrow()
    expect((await manager.perform({ action: 'get' })).transpose).toBe(0)
  })

  it('refuses a malformed request before opening the store or building the rack', async () => {
    await expect(manager.perform({ action: 'set', transpose: 'up' } as never)).rejects.toThrow()
    expect(manager.holdsAnything).toBe(false)
    await expect(readFile(join(dir, STATE_FILE), 'utf8')).rejects.toThrow()
  })
})

describe('headless clock', () => {
  it('gets the internal clock at 120 BPM, with SC off', async () => {
    expect(await manager.clock({ action: 'get' })).toEqual({
      bpm: 120,
      source: 'internal',
      locked: true,
      running: true,
      sync: 'internal',
    })
    expect(manager.current()).toBeNull()
  })

  it('sets the tempo, and the store keeps it', async () => {
    expect((await manager.clock({ action: 'set', bpm: 97.5 })).bpm).toBe(97.5)
    expect((await onDisk()).clock).toEqual({ bpm: 97.5, source: 'internal' })
  })

  it('taps: a run of taps sets a tempo', async () => {
    let status = await manager.clock({ action: 'tap' })
    for (let tap = 0; tap < 3; tap++) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      status = await manager.clock({ action: 'tap' })
    }
    // 250 ms taps: 240 BPM, a little under with the timers' slack.
    expect(status.bpm).toBeGreaterThan(180)
    expect(status.bpm).toBeLessThanOrEqual(240)
  })

  it('refuses MIDI clock: headless has no MIDI input, so the arp would wait for ticks forever (50.8)', async () => {
    await expect(manager.clock({ action: 'set', source: 'midi' })).rejects.toThrow(/MIDI/)
    expect((await manager.clock({ action: 'get' })).source).toBe('internal')
  })

  it.each([
    ['MIDI clock', { action: 'set', source: 'midi' }],
    ['an empty set', { action: 'set' }],
    ['a tempo out of range', { action: 'set', bpm: 400 }],
  ])('refuses %s before opening the store or building the rack', async (_what, params) => {
    await expect(manager.clock(params as never)).rejects.toThrow()
    expect(manager.holdsAnything).toBe(false)
    await expect(readFile(join(dir, STATE_FILE), 'utf8')).rejects.toThrow()
  })

  it('a MIDI source the app stored stays as it is, waiting; set internal runs it again', async () => {
    await writeFile(
      join(dir, STATE_FILE),
      JSON.stringify({ version: 1, clock: { bpm: 88, source: 'midi' } }),
      'utf8',
    )
    expect(await manager.clock({ action: 'get' })).toMatchObject({
      bpm: 88,
      source: 'midi',
      running: false,
      sync: 'waiting',
    })
    expect(await manager.clock({ action: 'set', source: 'internal' })).toMatchObject({
      source: 'internal',
      running: true,
    })
  })
})
