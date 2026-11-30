import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EngineStore, STATE_FILE } from '@usyn/sc-core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HeadlessManager } from './headless.js'
import { mcpPathsUnder } from './paths.js'

/**
 * The headless rack and store against the real EngineStore on a temp dir,
 * SC off (engine choice, knobs and presets need none). A second store on the
 * dir stands in for the app: it opens, changes, flushes and goes — all
 * between two MCP calls, so the MCP never sees its lockfile.
 */
let dir: string
let manager: HeadlessManager

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-mcp-headless-store-'))
  manager = new HeadlessManager(mcpPathsUnder(dir))
})

afterEach(async () => {
  await manager.dispose().catch(() => {})
  await rm(dir, { recursive: true, force: true })
})

async function fmOnDisk(): Promise<Record<string, number>> {
  const state = JSON.parse(await readFile(join(dir, STATE_FILE), 'utf8')) as {
    engines: Record<string, { params: Record<string, number> }>
  }
  return state.engines.fm?.params ?? {}
}

/** An app period the MCP never observed: open the dir, change it, flush, quit. */
async function appPeriod(change: (store: EngineStore) => void): Promise<void> {
  const app = await EngineStore.open(dir)
  change(app)
  await app.dispose()
}

describe('headless engines after an app period the MCP never saw (M1)', () => {
  it("re-reads the files first, so its stale slot never writes over the app's knob change", async () => {
    await manager.engine({ op: 'setParams', engine: 'fm', params: { index: 3 } })
    await new Promise((resolve) => setTimeout(resolve, 400)) // past the store's debounce
    expect((await fmOnDisk()).index).toBe(3)

    await appPeriod((app) => app.setParams('fm', { index: 9, feedback: 0.5 }))

    const result = await manager.engine({ op: 'setParams', engine: 'fm', params: { ratio: 2 } })
    // The rack plays what the app left, plus this change.
    expect(result.state.params.fm).toMatchObject({ index: 9, feedback: 0.5, ratio: 2 })
    await manager.dispose()
    expect(await fmOnDisk()).toMatchObject({ index: 9, feedback: 0.5, ratio: 2 })
  })

  it("takes in the app's engine choice and presets too", async () => {
    await manager.engine({ op: 'list' })
    await appPeriod((app) => {
      app.setActiveEngine('additive')
      app.savePreset('fm', 'From The App')
    })
    const { state } = await manager.engine({ op: 'list' })
    expect(state.activeEngine).toBe('additive')
    expect(state.userPresets?.fm).toEqual(['From The App'])
  })

  it('keeps the same rack while nothing else wrote the files', async () => {
    const first = await manager.rack()
    await manager.engine({ op: 'setParams', engine: 'fm', params: { index: 4 } })
    await new Promise((resolve) => setTimeout(resolve, 400))
    await manager.engine({ op: 'setParams', engine: 'fm', params: { index: 5 } })
    expect(await manager.rack()).toBe(first)
  })
})

describe('headless engines and the mappings on CC66/CC67 (#169)', () => {
  it('leaves them in the file, so the app opening after still posts the notice', async () => {
    const pedal = { channel: 1, controller: 66, target: { kind: 'macro', index: 0 } }
    await writeFile(join(dir, STATE_FILE), JSON.stringify({ version: 1, mix: { midi: [pedal] } }))
    await manager.engine({ op: 'setParams', engine: 'fm', params: { index: 3 } })
    await manager.dispose()
    expect((await fmOnDisk()).index).toBe(3)
    const app = await EngineStore.open(dir)
    expect(app.droppedPedalMappings).toBe(1)
    await app.dispose()
  })
})
