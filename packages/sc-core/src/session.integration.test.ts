import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { analyzeWavFile } from './audio/analyze.js'
import { OscUdpPort } from './osc/udp.js'
import type { MeterFrame } from './server/sc-server.js'
import { isPidAlive, ScSession } from './session.js'

/**
 * Real-SuperCollider integration: gated behind SC_INTEGRATION=1 (see
 * vitest.config.ts). One session boots for the whole file; the last test
 * proves clean teardown.
 */

let dir: string
let session: ScSession
let sclangPid: number | undefined
let scsynthPid: number | null = null
let postsBeforeReady = 0

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-integration-'))
  let posts = 0
  session = await ScSession.create(
    {
      runDir: join(dir, 'run'),
      recordingsDir: join(dir, 'recordings'),
    },
    (booting) => {
      booting.on('post', () => {
        posts += 1
      })
    },
  )
  postsBeforeReady = posts
})

afterAll(async () => {
  await session?.dispose()
  await rm(dir, { recursive: true, force: true })
})

describe('ScSession against real SuperCollider', () => {
  it('boots to ready with a live scsynth', async () => {
    expect(session.state).toBe('ready')
    const status = await session.status()
    expect(status.sampleRate).toBeGreaterThan(22_000)
    // the master synth is running
    expect(status.numSynths).toBeGreaterThanOrEqual(1)
  })

  it('streams boot output to a listener attached before create resolves', () => {
    expect(postsBeforeReady).toBeGreaterThanOrEqual(1)
  })

  it('evaluates sclang and returns the result over OSC', async () => {
    const result = await session.eval('1 + 1')
    expect(result.ok).toBe(true)
    expect(result.result).toBe('2')
  })

  it('returns structured errors for runtime failures', async () => {
    const result = await session.eval('Error("deliberate integration failure").throw')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('deliberate integration failure')
  })

  it('reports syntax errors instead of silently returning nil', async () => {
    const result = await session.eval('1 +')
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/syntax error/i)
  })

  it('streams async posts into the post log', async () => {
    await session.eval('"usyn-post-marker".postln')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(session.postLog(200).some((line) => line.includes('usyn-post-marker'))).toBe(true)
  })

  it('plays a tone, records it, and the analysis hears 440 Hz', async () => {
    const tone = session.playTestTone(440, 0.4)
    try {
      const { analysis, path } = await session.record({ seconds: 2, name: 'tone-test' })
      expect(path).toContain('tone-test')
      expect(analysis.silent).toBe(false)
      expect(analysis.rmsDb).toBeGreaterThan(-40)
      expect(analysis.clipped).toBe(false)
      expect(analysis.f0Hz).not.toBeNull()
      expect(Math.abs((analysis.f0Hz as number) - 440)).toBeLessThan(5)
      // spectral summary: a pure sine through the master chain stays a pure sine
      expect(Math.abs((analysis.spectrum?.centroidHz as number) - 440)).toBeLessThan(10)
      expect(analysis.spectrum?.flatness as number).toBeLessThan(0.01)
      expect(analysis.spectrum?.silentFrameFraction as number).toBeLessThan(0.05)
      const tuned = await analyzeWavFile(path, { f0Hz: 440 })
      expect(tuned.spectrum?.harmonicity as number).toBeGreaterThan(0.95)
    } finally {
      tone.release()
    }
  })

  it('meters flow while sound plays', async () => {
    const frames: MeterFrame[] = []
    const onMeter = (m: MeterFrame) => {
      frames.push(m)
    }
    session.on('meter', onMeter)
    const tone = session.playTestTone(330, 0.3)
    await new Promise((resolve) => setTimeout(resolve, 800))
    tone.release()
    session.off('meter', onMeter)
    expect(frames.length).toBeGreaterThan(5)
    expect(Math.max(...frames.map((f) => f.peaks[0] ?? 0))).toBeGreaterThan(0.01)
  })

  it('stopAll silences everything and the master chain respawns', async () => {
    session.playTestTone(220, 0.3)
    await session.stopAll()
    await new Promise((resolve) => setTimeout(resolve, 700))
    const { analysis } = await session.record({ seconds: 1, name: 'silence-test' })
    expect(analysis.rmsDb).toBeLessThan(-60)
    // a silent clip (< −80 dBFS) carries no spectral summary; the −80…−60 dBFS
    // null-or-finite guarantee is a unit test in audio.test.ts
    expect(analysis.spectrum === undefined).toBe(analysis.silent)
    // master respawned by ServerTree: still at least one synth alive
    const status = await session.status()
    expect(status.numSynths).toBeGreaterThanOrEqual(1)
  })

  it('sets master volume over the direct OSC fast path', async () => {
    const tone = session.playTestTone(440, 0.4)
    session.setMasterVolume(-30)
    await new Promise((resolve) => setTimeout(resolve, 300))
    const quiet = await session.record({ seconds: 1, name: 'quiet-test' })
    session.setMasterVolume(0)
    tone.release()
    expect(quiet.analysis.rmsDb).toBeLessThan(-25)
    expect(quiet.analysis.silent).toBe(false)
  })

  it('survives a garbage datagram and posts a dropped-OSC line', async () => {
    // Raw bytes from sclang's own socket to the session's: no NUL, so not OSC.
    const sent = await session.eval('~usynAddr.sendRaw(Int8Array[1, 2, 3]); "sent"')
    expect(sent.ok).toBe(true)
    // The eval reply rode the same socket after the garbage, so the drop is already handled.
    expect(session.state).toBe('ready')
    expect(session.postLog(50)).toContainEqual(
      expect.stringMatching(
        /^\[usyn\] dropped OSC packet from 127\.0\.0\.1:\d+ \(3 bytes\): unterminated OSC string$/,
      ),
    )
    expect((await session.eval('1 + 1')).result).toBe('2')
  })

  it('ignores forged sclang and scsynth replies from a stranger socket', async () => {
    const bootstrap = await readFile(join(dir, 'run', 'bootstrap.scd'), 'utf8')
    const token = /var token = "([^"]+)";/.exec(bootstrap)?.[1] as string
    const nodePort = Number(/var nodeAddr = NetAddr\("127\.0\.0\.1", (\d+)\);/.exec(bootstrap)?.[1])
    const stranger = new OscUdpPort()
    await stranger.open()
    const tone = session.playTestTone(440, 0.2)
    try {
      // Hijack the master node id — with the token (as if leaked) and without.
      stranger.send({ address: '/usyn/master', args: [token, 999_999] }, { port: nodePort })
      stranger.send({ address: '/usyn/master', args: [999_998] }, { port: nodePort })
      // Race scsynth's genuine reply with a forged one (scsynth answers on its next block).
      const pending = session.status()
      stranger.send(
        { address: '/status.reply', args: [1, 0, 0, 0, 0, 0, 0, 12_345, 12_345] },
        { port: nodePort },
      )
      expect((await pending).sampleRate).toBeGreaterThan(22_000)
      // Still the real master: the fast-path volume still attenuates.
      session.setMasterVolume(-30)
      await new Promise((resolve) => setTimeout(resolve, 300))
      const { analysis } = await session.record({ seconds: 1, name: 'forged-test' })
      expect(analysis.silent).toBe(false)
      expect(analysis.rmsDb).toBeLessThan(-30)
    } finally {
      session.setMasterVolume(0)
      tone.release()
      await stranger.close()
    }
  })

  it('disposes cleanly leaving no SC processes behind', async () => {
    // capture pids before disposal via the session internals we can observe
    const { readFile } = await import('node:fs/promises')
    const pids = JSON.parse(await readFile(join(dir, 'run', 'pids.json'), 'utf8')) as {
      sclang: number | null
      scsynth: number | null
    }
    sclangPid = pids.sclang ?? undefined
    scsynthPid = pids.scsynth
    await session.dispose()
    await new Promise((resolve) => setTimeout(resolve, 1000))
    if (sclangPid) expect(isPidAlive(sclangPid)).toBe(false)
    if (scsynthPid) expect(isPidAlive(scsynthPid)).toBe(false)
  })
})
