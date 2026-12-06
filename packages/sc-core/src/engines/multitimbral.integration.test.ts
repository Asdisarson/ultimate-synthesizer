import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { channelRmsDb } from '../audio/analyze.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import { LOOKAHEAD_MS, wallClockMs } from '../perform/scheduler.js'
import { ScSession } from '../session.js'
import { ENGINE_IDS } from './catalog.js'
import { DEFAULT_STRIP } from './mix/strip.js'
import { EngineRack, type RackVoice } from './rack.js'
import { trackSource } from './track-source.js'

/**
 * Multitimbral play (#126) on real SuperCollider (SC_INTEGRATION=1, BlackHole
 * 16ch): a live key on the active engine (subtractive) and a scheduled note of
 * FM's track sound at once, each through its own channel strip, and the key-up
 * never cuts the track's note. The strips are panned apart, subtractive hard
 * left and FM hard right, so each channel of a take is one engine.
 * Sound: one subtractive and one FM voice at velocity 40 (amp ≈ 0.09), about a
 * second per take.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()

const KEYS = 'keys'
const FM_TRACK = trackSource('fm')
const A3 = 57
const E4 = 64
/** Below this a channel carries nothing: a panned-away or released engine. */
const SILENT_DB = -70
/** Above this an engine at velocity 40 is plainly sounding. */
const SOUNDING_DB = -45

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-multitimbral-'))
  rack.setParams({ envAmt: 0, attack: 0.005, sustain: 1, release: 0.05, level: 0 })
  rack.setParams({ attack: 0.005, sustain: 1, release: 0.05 }, 'fm')
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
})

afterEach(async () => {
  rack.releaseSource(KEYS)
  rack.scheduleNoteOff('fm', E4, FM_TRACK, wallClockMs())
  await voicesUntil((voices) => voices.length === 0)
  for (const engine of ENGINE_IDS) rack.setStrip(engine, DEFAULT_STRIP)
})

afterAll(async () => {
  rack.dispose()
  await session?.dispose()
  await rm(dir, { recursive: true, force: true })
})

function voicesUntil(done: (voices: readonly RackVoice[]) => boolean, timeoutMs = 5000) {
  return new Promise<readonly RackVoice[]>((resolve, reject) => {
    const check = () => {
      const { voices } = rack.snapshot()
      if (!done(voices)) return
      clearTimeout(timer)
      rack.off('voices', check)
      resolve(voices)
    }
    const timer = setTimeout(() => {
      rack.off('voices', check)
      reject(new Error(`voices never settled: ${JSON.stringify(rack.snapshot().voices)}`))
    }, timeoutMs)
    rack.on('voices', check)
    check()
  })
}

/** [left, right] RMS in dB of the take between two times (seconds from its start). */
function channelsBetween(take: WavData, from: number, to: number): [number, number] {
  const first = Math.floor(from * take.sampleRate)
  const frames = Math.min(take.frames, Math.floor(to * take.sampleRate)) - first
  const samples = take.samples.subarray(first * take.channels, (first + frames) * take.channels)
  const [left = -Infinity, right = -Infinity] = channelRmsDb({ ...take, frames, samples })
  return [left, right]
}

/**
 * A take with the key down on the active engine and FM's track note scheduled
 * LOOKAHEAD_MS after the recorder starts. `keyUpMs` lifts the key that long
 * into the take; the track's note sounds until the take ends either way.
 */
async function take(name: string, seconds: number, keyUpMs?: number) {
  let keyUp: NodeJS.Timeout | undefined
  /** The voices right after the key-up (or at the take's end without one). */
  let afterKeyUp: readonly RackVoice[] = []
  try {
    const { path } = await session.record({
      seconds,
      name,
      onStarted: () => {
        rack.noteOn(A3, 40, KEYS)
        rack.scheduleNoteOn('fm', E4, 40, FM_TRACK, wallClockMs() + LOOKAHEAD_MS)
        if (keyUpMs === undefined) return
        keyUp = setTimeout(() => {
          rack.noteOff(A3, KEYS)
          afterKeyUp = rack.snapshot().voices
        }, keyUpMs)
      },
    })
    if (keyUpMs === undefined) afterKeyUp = rack.snapshot().voices
    const bytes = await readFile(path)
    const wav = decodeWav(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
    return { wav, voices: afterKeyUp }
  } finally {
    clearTimeout(keyUp)
  }
}

describe('multitimbral play (#126, real SuperCollider)', () => {
  it('two engines sound at once, each through its own channel strip', async () => {
    expect(rack.activeEngine).toBe('subtractive')
    rack.setStrip('subtractive', { pan: -1 })
    rack.setStrip('fm', { pan: 1 })

    const both = await take('multitimbral-both', 1)
    // Both voices are on the server together: the key's on the active engine, the track's on FM.
    expect(both.voices.map((voice) => [voice.engine, voice.source, voice.state])).toEqual([
      ['subtractive', KEYS, 'held'],
      ['fm', FM_TRACK, 'held'],
    ])
    const [left, right] = channelsBetween(both.wav, 0.3, 0.9)
    expect(left).toBeGreaterThan(SOUNDING_DB)
    expect(right).toBeGreaterThan(SOUNDING_DB)
    await endTake()

    // FM's strip alone carries the track's note: muting it empties the right channel only.
    rack.setStrip('fm', { mute: true })
    const fmMuted = await take('multitimbral-fm-muted', 1)
    const [leftAlone, rightMuted] = channelsBetween(fmMuted.wav, 0.3, 0.9)
    expect(Math.abs(leftAlone - left)).toBeLessThan(1)
    expect(rightMuted).toBeLessThan(SILENT_DB)
    await endTake()

    // And the subtractive strip alone carries the key: muting it empties the left channel only.
    rack.setStrip('fm', { mute: false })
    rack.setStrip('subtractive', { mute: true })
    const keysMuted = await take('multitimbral-keys-muted', 1)
    const [leftMuted, rightAlone] = channelsBetween(keysMuted.wav, 0.3, 0.9)
    expect(leftMuted).toBeLessThan(SILENT_DB)
    expect(Math.abs(rightAlone - right)).toBeLessThan(1)
  })

  it("a key-up on the active engine never cuts another engine's scheduled note", async () => {
    rack.setStrip('subtractive', { pan: -1 })
    rack.setStrip('fm', { pan: 1 })
    const { wav, voices } = await take('multitimbral-key-up', 1.2, 400)
    // The key-up released the key's voice and left the track's alone.
    expect(voices.map((voice) => [voice.engine, voice.source, voice.state])).toEqual([
      ['subtractive', KEYS, 'released'],
      ['fm', FM_TRACK, 'held'],
    ])
    const [leftBefore, rightBefore] = channelsBetween(wav, 0.15, 0.35)
    expect(leftBefore).toBeGreaterThan(SOUNDING_DB)
    expect(rightBefore).toBeGreaterThan(SOUNDING_DB)
    // Well after the key's 50 ms release: the key is gone, the track's note sounds on at its level.
    const [leftAfter, rightAfter] = channelsBetween(wav, 0.7, 1.1)
    expect(leftAfter).toBeLessThan(SILENT_DB)
    expect(Math.abs(rightAfter - rightBefore)).toBeLessThan(3)
  })
})

/** End both notes and wait for their voices to go, between takes of one test. */
async function endTake(): Promise<void> {
  rack.releaseSource(KEYS)
  rack.scheduleNoteOff('fm', E4, FM_TRACK, wallClockMs())
  await voicesUntil((voices) => voices.length === 0)
}
