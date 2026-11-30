import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STATE_FILE } from '@usyn/sc-core'
import { DEFAULT_MODULATION, defaultMixState } from '@usyn/sc-core/engines'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HeadlessManager } from './headless.js'
import { mcpPathsUnder } from './paths.js'

/**
 * Headless mix and mod (#95): the headless rack's mix (strips, inserts,
 * returns, master section) and modulation, on the real EngineStore in a
 * temp dir, SC off — none of it needs SC, and none of it boots it. What is
 * set lands in the same `state.json` the app reads: the effects block with
 * the engine's preset, the rest in the mix.
 */
let dir: string
let manager: HeadlessManager

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-mcp-headless-mix-'))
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

describe('headless mix', () => {
  it('gets the default mix with SC off, booting nothing', async () => {
    expect(await manager.mix({ action: 'get' })).toEqual(defaultMixState())
    expect(manager.current()).toBeNull()
  })

  it('sets part of the mix, and the store keeps it where the app reads it', async () => {
    const after = await manager.mix({
      action: 'set',
      strips: { fm: { levelDb: -6, sendReverb: 0.4 } },
      inserts: { fm: [{ slot: 0, type: 'chorus', params: { rateHz: 0.3 } }] },
      returns: { delay: { division: '1/4' } },
      master: { highDb: -3 },
    })
    expect(after.strips.fm).toMatchObject({ levelDb: -6, sendReverb: 0.4 })
    expect(after.inserts.fm[0]).toMatchObject({ type: 'chorus', params: { rateHz: 0.3 } })
    expect(after.master.highDb).toBe(-3)
    const state = (await onDisk()) as {
      mix: {
        strips: { fm: { levelDb: number } }
        returns: { delay: { division: string } }
        master: { highDb: number }
      }
      engines: {
        fm: { effects: { inserts: ({ type: string } | null)[]; sends: { reverb: number } } }
      }
    }
    expect(state.mix.strips.fm.levelDb).toBe(-6)
    expect(state.mix.returns.delay.division).toBe('1/4')
    expect(state.mix.master.highDb).toBe(-3)
    expect(state.engines.fm.effects.inserts[0]?.type).toBe('chorus')
    expect(state.engines.fm.effects.sends.reverb).toBe(0.4)
  })

  it('a reopened store brings the mix back', async () => {
    await manager.mix({ action: 'set', strips: { physical: { mute: true } }, master: { lowDb: 2 } })
    await manager.dispose()
    const again = new HeadlessManager(mcpPathsUnder(dir))
    try {
      const mix = await again.mix({ action: 'get' })
      expect(mix.strips.physical.mute).toBe(true)
      expect(mix.master.lowDb).toBe(2)
    } finally {
      await again.dispose()
    }
  })

  it('refuses a bad set whole', async () => {
    await expect(
      manager.mix({
        action: 'set',
        strips: { fm: { levelDb: -6 } },
        inserts: { fm: [{ slot: 0, type: 'drive', params: { rateHz: 1 } }] },
      }),
    ).rejects.toThrow()
    expect((await manager.mix({ action: 'get' })).strips.fm.levelDb).toBe(0)
  })

  it('refuses a malformed request before opening the store or building the rack', async () => {
    await expect(manager.mix({ action: 'set', master: { compRatio: 0 } })).rejects.toThrow()
    expect(manager.holdsAnything).toBe(false)
    await expect(readFile(join(dir, STATE_FILE), 'utf8')).rejects.toThrow()
  })
})

describe('headless mod', () => {
  it('gets the default modulation with SC off', async () => {
    expect(await manager.mod({ action: 'get' })).toEqual(DEFAULT_MODULATION)
    expect(manager.current()).toBeNull()
  })

  it('sets LFOs, macros and assignments, and the store keeps them: global ones in the mix, an engine’s with its preset', async () => {
    const after = await manager.mod({
      action: 'set',
      lfos: [{ index: 1, shape: 'saw', rateHz: 0.5 }],
      macros: [{ index: 0, value: 0.75 }],
      assign: [
        {
          source: { kind: 'macro', index: 0 },
          target: { kind: 'strip', engine: 'fm', control: 'levelDb' },
          depth: -1,
        },
        {
          source: { kind: 'lfo', index: 1 },
          target: { kind: 'param', engine: 'subtractive', param: 'cutoff' },
          depth: 0.5,
        },
      ],
    })
    expect(after.lfos[1]).toEqual({ shape: 'saw', rateHz: 0.5, sync: null })
    expect(after.macros[0]).toBe(0.75)
    expect(after.assignments).toHaveLength(2)
    const state = (await onDisk()) as {
      mix: { modulation: { macros: number[]; assignments: unknown[]; lfos: unknown[] } }
      engines: { subtractive: { effects: { assignments: unknown[] } } }
    }
    expect(state.mix.modulation.macros[0]).toBe(0.75)
    expect(state.mix.modulation.assignments).toHaveLength(1)
    expect(state.engines.subtractive.effects.assignments).toHaveLength(1)
  })

  it('refuses a bad set whole, and a malformed one before opening the store', async () => {
    await expect(manager.mod({ action: 'set', macros: [{ index: 0, value: 2 }] })).rejects.toThrow()
    expect(manager.holdsAnything).toBe(false)
    await expect(
      manager.mod({
        action: 'set',
        macros: [{ index: 0, value: 1 }],
        unassign: ['a999'],
      }),
    ).rejects.toThrow()
    expect((await manager.mod({ action: 'get' })).macros[0]).toBe(0)
  })
})
