import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { WavAnalysis } from '../audio/analyze.js'
import type { DecodedMessage } from '../osc/types.js'
import { OscUdpPort } from '../osc/udp.js'
import { ScServer } from '../server/sc-server.js'
import { isPidAlive, ScSession } from '../session.js'
import { EngineRack, type RackVoice } from './rack.js'
import { EngineStore, PRESETS_FILE, STATE_FILE } from './store.js'

/**
 * Engine state survives a restart, on real SuperCollider (SC_INTEGRATION=1).
 * Two boots share one state dir. Boot 1 sets knobs and saves a user preset
 * with SC running, then quits. Boot 2 starts a fresh store and rack from the
 * same dir, and its first voice must carry the restored settings — read back
 * from scsynth itself with `/s_get`, and heard (the restored dark patch
 * against a bright factory preset). Sound: one voice at velocity 64
 * (amp ≈ 0.15) at a time.
 */

let dir: string
let stateDir: string
let session: ScSession | null = null
let rack: EngineRack | null = null
let store: EngineStore | null = null
let probeSocket: OscUdpPort | null = null
let probe: ScServer | null = null

const A3 = 57

/** A plain, steady, dark patch: one saw pair, a fixed 300 Hz filter, full sustain. */
const DARK = {
  shape: 0,
  detune: 0,
  sub: 0,
  noise: 0,
  sync: 0,
  syncRatio: 2,
  syncEnv: 0.5,
  cutoff: 300,
  res: 0.1,
  envAmt: 0,
  keyTrack: 0,
  attack: 0.005,
  decay: 0.05,
  sustain: 1,
  release: 0.05,
  level: 0,
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-engine-store-'))
  stateDir = join(dir, 'state')
})

afterAll(async () => {
  rack?.dispose()
  await store?.dispose().catch(() => {})
  await closeProbe()
  await session?.dispose()
  await rm(dir, { recursive: true, force: true })
})

/** Boot a session; a failed boot reports sclang's last post lines, so its cause is on record. */
async function boot(name: string): Promise<ScSession> {
  const posts: string[] = []
  const onPost = (line: string) => {
    posts.push(line)
  }
  let booted: ScSession | null = null
  try {
    booted = await ScSession.create(
      { runDir: join(dir, `run-${name}`), audioDir: join(dir, 'audio'), stateDir },
      (starting) => starting.on('post', onPost),
    )
    return booted
  } catch (err) {
    const tail = posts.slice(-40).join('\n')
    throw new Error(`boot ${name} failed: ${(err as Error).message}\n--- sclang post ---\n${tail}`)
  } finally {
    booted?.off('post', onPost)
  }
}

async function openProbe(port: number): Promise<ScServer> {
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port })
  return probe
}

async function closeProbe(): Promise<void> {
  probe?.dispose()
  probe = null
  await probeSocket?.close()
  probeSocket = null
}

/** `/s_get` → `/n_set`: the control values scsynth holds for `nodeId`. */
async function controlsOf(
  nodeId: number,
  names: readonly string[],
): Promise<Record<string, number>> {
  const reply: DecodedMessage = await (probe as ScServer).request(
    { address: '/s_get', args: [nodeId, ...names] },
    '/n_set',
    3000,
    (r) => r.args[0]?.value === nodeId,
  )
  const values: Record<string, number> = {}
  for (let i = 1; i + 1 < reply.args.length; i += 2) {
    values[String(reply.args[i]?.value)] = Number(reply.args[i + 1]?.value)
  }
  return values
}

function voicesUntil(done: (voices: readonly RackVoice[]) => boolean): Promise<void> {
  const current = rack as EngineRack
  return new Promise((resolve, reject) => {
    const check = () => {
      if (!done(current.snapshot().voices)) return
      clearTimeout(timer)
      current.off('voices', check)
      resolve()
    }
    const timer = setTimeout(() => {
      current.off('voices', check)
      reject(new Error(`voices never settled: ${JSON.stringify(current.snapshot().voices)}`))
    }, 5000)
    current.on('voices', check)
    check()
  })
}

/** One second of the master output, once every send so far has reached scsynth. */
async function take(name: string): Promise<WavAnalysis> {
  await new Promise((resolve) => setTimeout(resolve, 50)) // a coalesced knob send's trailing edge
  await (probe as ScServer).sync()
  const { analysis } = await (session as ScSession).record({ seconds: 1, name })
  return analysis
}

describe('engine state across a restart (real SuperCollider)', () => {
  it('boot 1: settings and a user preset made while SC runs are on disk after quitting', async () => {
    store = await EngineStore.open(stateDir)
    rack = new EngineRack({ store })
    session = await boot('1')
    expect(session.stateDir).toBe(stateDir)
    rack.attach(session)
    rack.select('fm')
    rack.setParams({ index: 7 })
    rack.select('subtractive')
    rack.setParams(DARK)
    await rack.execute({ op: 'presets', action: 'save', name: 'Dark Steady' })
    rack.setParams({ res: 0.3 }) // off the preset: it reloads dirty

    rack.dispose()
    await store.dispose()
    await session.dispose()
    rack = null
    store = null
    session = null

    const state = JSON.parse(await readFile(join(stateDir, STATE_FILE), 'utf8'))
    expect(state.activeEngine).toBe('subtractive')
    expect(state.engines.subtractive).toMatchObject({
      params: { ...DARK, res: 0.3 },
      preset: 'Dark Steady',
    })
    expect(state.engines.fm.params.index).toBe(7)
    const presets = JSON.parse(await readFile(join(stateDir, PRESETS_FILE), 'utf8'))
    expect(presets.user.subtractive).toEqual([
      expect.objectContaining({ name: 'Dark Steady', params: expect.objectContaining(DARK) }),
    ])
  })

  it('boot 2: a fresh store and rack restore everything before SC is up', async () => {
    store = await EngineStore.open(stateDir)
    expect(store.loadOutcome).toEqual({
      state: { status: 'loaded' },
      presets: { status: 'loaded' },
    })
    rack = new EngineRack({ store })
    const snapshot = rack.snapshot()
    expect(snapshot.activeEngine).toBe('subtractive')
    expect(snapshot.params.subtractive).toEqual({
      ...DARK,
      pw: 0.5,
      res: 0.3,
      unison: 2,
      spread: 0,
      slew: 0.03,
    })
    expect(snapshot.params.fm.index).toBe(7)
    expect(snapshot.presets.subtractive).toEqual({
      name: 'Dark Steady',
      factory: false,
      dirty: true,
    })
  })

  it('boot 2: the first voice on the new scsynth carries the restored params', async () => {
    session = await boot('2')
    ;(rack as EngineRack).attach(session)
    await openProbe(session.scsynthPort)
    const nodeId = (rack as EngineRack).noteOn(A3, 64, 'restored')
    expect(nodeId).not.toBeNull()
    try {
      await (probe as ScServer).sync()
      expect(await controlsOf(nodeId as number, ['cutoff', 'res', 'keyTrack', 'envAmt'])).toEqual({
        cutoff: 300,
        res: expect.closeTo(0.3, 6),
        keyTrack: 0,
        envAmt: 0,
      })
    } finally {
      ;(rack as EngineRack).noteOff(A3, 'restored')
      await voicesUntil((voices) => voices.length === 0)
    }
  })

  it('boot 2: heard — the restored dark patch, a bright factory preset, then boot 1’s preset again', async () => {
    const current = rack as EngineRack
    const nodeId = current.noteOn(A3, 64, 'heard')
    expect(nodeId).not.toBeNull()
    try {
      const dark = await take('store-restored-dark')
      await current.execute({ op: 'presets', action: 'load', name: 'Bright Lead' })
      const bright = await take('store-factory-bright')
      expect(dark.silent).toBe(false)
      expect(bright.silent).toBe(false)
      expect(dark.clipped).toBe(false)
      expect(bright.clipped).toBe(false)
      const darkCentroid = dark.spectrum?.centroidHz as number
      const brightCentroid = bright.spectrum?.centroidHz as number
      expect(darkCentroid).toBeGreaterThan(0)
      expect(brightCentroid / darkCentroid).toBeGreaterThanOrEqual(2)

      // Boot 1's user preset, loaded on the sounding voice through its group.
      await current.execute({ op: 'presets', action: 'load', name: 'Dark Steady' })
      await take('store-user-preset') // also waits for the retune to land
      expect(await controlsOf(nodeId as number, ['cutoff', 'res', 'shape'])).toEqual({
        cutoff: 300,
        res: expect.closeTo(0.1, 6),
        shape: 0,
      })
      expect(current.snapshot().presets.subtractive).toEqual({
        name: 'Dark Steady',
        factory: false,
        dirty: false,
      })
    } finally {
      current.noteOff(A3, 'heard')
      await voicesUntil((voices) => voices.length === 0)
    }
  })

  it('disposes cleanly, leaving no SC processes behind', async () => {
    const pids = JSON.parse(await readFile(join(dir, 'run-2', 'pids.json'), 'utf8')) as {
      sclang: number | null
      scsynth: number | null
    }
    await closeProbe()
    ;(rack as EngineRack).dispose()
    await (store as EngineStore).dispose()
    await (session as ScSession).dispose()
    rack = null
    store = null
    session = null
    await new Promise((resolve) => setTimeout(resolve, 1000))
    if (pids.sclang) expect(isPidAlive(pids.sclang)).toBe(false)
    if (pids.scsynth) expect(isPidAlive(pids.scsynth)).toBe(false)
  })
})
