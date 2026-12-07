import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HeadlessManager } from './headless.js'
import { mcpPathsUnder } from './paths.js'

/** The headless Bench (#233): built with SC off, booting nothing, let go on dispose; its patch in files (#234). */
let dir: string
let manager: HeadlessManager

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-mcp-headless-bench-'))
  manager = new HeadlessManager(mcpPathsUnder(dir))
})

afterEach(async () => {
  await manager.dispose().catch(() => {})
  await rm(dir, { recursive: true, force: true })
})

describe('headless Bench', () => {
  it('builds a patch with SC off, booting nothing, and is held until disposed', async () => {
    expect(manager.holdsAnything).toBe(false)
    const gen = await manager.bench({ op: 'add', type: 'gen' })
    await manager.bench({ op: 'set', id: gen.id as string, params: { freq: 330 } })
    const { patch } = await manager.bench({ op: 'get' })
    expect(patch.processors).toHaveLength(1)
    expect(patch.processors[0]?.params.freq).toBe(330)
    expect(manager.current()).toBeNull()
    expect(manager.holdsAnything).toBe(true)
    await manager.dispose()
    expect(manager.holdsAnything).toBe(false)
  })

  it('keeps the patch in the support dir: a Bench made after a dispose, or by a second server, comes up with it (#234)', async () => {
    const gen = await manager.bench({ op: 'add', type: 'gen', params: { freq: 330 } })
    const saved = await manager.bench({ op: 'save', name: 'Kept' })
    expect(saved).toMatchObject({ name: 'Kept', patches: ['Kept'] })
    await manager.bench({ op: 'set', id: gen.id as string, params: { freq: 440 } })
    await manager.dispose()
    const after = await manager.bench({ op: 'get' })
    expect(after.patch.processors[0]?.params.freq).toBe(440)
    expect(after).toMatchObject({ name: 'Kept', patches: ['Kept'] })
    await manager.dispose()

    const second = new HeadlessManager(mcpPathsUnder(dir, 4242))
    try {
      const opened = await second.bench({ op: 'open', name: 'Kept' })
      expect(opened.patch.processors[0]?.params.freq).toBe(330)
    } finally {
      await second.dispose()
    }
  })

  it('refuses a malformed command before it makes a Bench', async () => {
    await expect(manager.bench({ op: 'add', type: 'nope' } as never)).rejects.toThrow()
    expect(manager.holdsAnything).toBe(false)
  })
})
