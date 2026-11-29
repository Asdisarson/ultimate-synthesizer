import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { OscUdpPort } from '../osc/udp.js'
import { ScServer } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { ENGINE_IDS, type EngineId } from './catalog.js'
import { EngineRack, type RackVoice } from './rack.js'

/**
 * Rolls on real SuperCollider (SC_INTEGRATION=1) (#142): what the safe ranges
 * and the default locks are for. A Randomize of every engine under the
 * default locks (the envelope and the amp stay put), on a handful of seeds:
 * each roll still sounds, and none clips. With the envelope unlocked that is
 * no longer promised: a slow rolled attack on a struck bar opens after the
 * bar has rung out (measured: physical, seed 1). One session for
 * the file; one voice at velocity 64 at a time.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()
let probeSocket: OscUdpPort
let probe: ScServer

const SEEDS = [1, 2, 3, 4, 5]
const C3 = 48

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-roll-'))
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
  await playable()
}, 60_000)

afterAll(async () => {
  rack.dispose()
  probe?.dispose()
  await probeSocket?.close()
  await session?.dispose()
  await rm(dir, { recursive: true, force: true })
})

/** Resolves once every engine can play (the tables built, the samples loaded). */
function playable(timeoutMs = 30_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const blocked = () => ENGINE_IDS.map((id) => rack.snapshot().unavailable[id]).find(Boolean)
    const check = () => {
      if (session.state !== 'ready' || blocked() !== undefined) return
      clearTimeout(timer)
      rack.off('state', check)
      resolve()
    }
    const timer = setTimeout(() => {
      rack.off('state', check)
      reject(new Error(`engines never playable: ${blocked()}`))
    }, timeoutMs)
    rack.on('state', check)
    check()
  })
}

function voicesUntil(done: (voices: readonly RackVoice[]) => boolean, timeoutMs = 30_000) {
  return new Promise<void>((resolve, reject) => {
    const check = () => {
      if (!done(rack.snapshot().voices)) return
      clearTimeout(timer)
      rack.off('voices', check)
      resolve()
    }
    const timer = setTimeout(() => {
      rack.off('voices', check)
      reject(new Error(`voices never settled: ${JSON.stringify(rack.snapshot().voices)}`))
    }, timeoutMs)
    rack.on('voices', check)
    check()
  })
}

describe.each(ENGINE_IDS)(
  'a Randomize of the %s engine (real SuperCollider)',
  (engine: EngineId) => {
    it('still sounds and never clips, on every seed, under the default locks', async () => {
      rack.select(engine)
      const heard: string[] = []
      for (const seed of SEEDS) {
        await rack.execute({ op: 'presets', action: 'init', engine })
        const { rolled } = await rack.execute({
          op: 'randomize',
          mode: 'randomize',
          engine,
          seed,
        })
        expect(Object.keys(rolled?.params ?? {}).length, `seed ${seed}`).toBeGreaterThan(0)
        const source = `roll:${seed}`
        await probe.sync()
        const { analysis } = await session.record({
          seconds: 1.5,
          name: `${engine}-${seed}`,
          onStarted: () => {
            rack.noteOn(C3, 64, source)
          },
        })
        rack.noteOff(C3, source)
        // A rolled release can be long: cut the tail instead of waiting it out.
        rack.allNotesOff()
        await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
        heard.push(
          `seed ${seed}: peak ${analysis.peakDb.toFixed(1)} dB, rms ${analysis.rmsDb.toFixed(1)} dB`,
        )
        expect(analysis.silent, `${engine} seed ${seed}: ${JSON.stringify(rolled?.params)}`).toBe(
          false,
        )
        expect(analysis.clipped, `${engine} seed ${seed}: ${JSON.stringify(rolled?.params)}`).toBe(
          false,
        )
      }
      process.stderr.write(`[roll] ${engine}: ${heard.join(' | ')}\n`)
    })
  },
)
