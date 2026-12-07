import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HeadlessManager } from './headless.js'
import { mcpPathsUnder } from './paths.js'

/**
 * Headless seq (#136): the headless rack's sequencer on the real EngineStore in
 * a temp dir, SC off. Reading and writing steps, the chain, mutes and the sets
 * need no SC and boot none; a play is the one part that does (and is refused
 * here, with the parts beside it not landing).
 */
let dir: string
let manager: HeadlessManager

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-mcp-headless-seq-'))
  manager = new HeadlessManager(mcpPathsUnder(dir))
})

afterEach(async () => {
  await manager.dispose().catch(() => {})
  await rm(dir, { recursive: true, force: true })
})

const KICK = { note: 36, velocity: 110, gate: 0.5 }

describe('headless seq', () => {
  it('answers the state with SC off, stopped on the first slot, booting nothing', async () => {
    const state = await manager.seq({})
    expect(state).toMatchObject({ playing: false, countingIn: false, current: 0, queued: null })
    expect(state.slots).toHaveLength(16)
    expect(state.position).toBeNull()
    expect(manager.current()).toBeNull()
  })

  it('writes steps and mutes, and the state shows them', async () => {
    const after = await manager.seq({
      steps: [0, 4, 8, 12].map((index) => ({
        op: 'step' as const,
        engine: 'drum' as const,
        index,
        notes: [KICK],
      })),
      mutes: { fm: true },
    })
    expect(after.slots[0]?.empty).toBe(false)
    expect(after.mutes.fm).toBe(true)
    expect(after.pattern.tracks.drum.steps[4]?.notes).toEqual([KICK])
    // The same on a second read, and another slot's pattern on request.
    const again = await manager.seq({ pattern: 0 })
    expect(again.read?.pattern.tracks.drum.steps[12]?.notes).toEqual([KICK])
    expect(manager.current()).toBeNull()
  })

  it('refuses a bad request whole: the good part beside it changes nothing', async () => {
    await expect(
      manager.seq({ mutes: { fm: true }, transport: { queue: 20 } } as never),
    ).rejects.toThrow()
    await expect(manager.seq({ mutes: { fm: true }, set: { load: 'nothing' } })).rejects.toThrow()
    expect((await manager.seq({})).mutes.fm).toBe(false)
  })

  it('refuses a play while SC is off, and changes nothing', async () => {
    await expect(manager.seq({ mutes: { fm: true }, transport: { play: true } })).rejects.toThrow()
    const state = await manager.seq({})
    expect(state.playing).toBe(false)
    expect(state.mutes.fm).toBe(false)
  })
})
