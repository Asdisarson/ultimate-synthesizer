import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { analyzeWavData } from '../audio/analyze.js'
import { decodeWav } from '../audio/wav.js'
import { OscUdpPort } from '../osc/udp.js'
import { engineGroupId } from '../server/layout.js'
import { ScServer } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { getEngine } from './catalog.js'
import { EngineRack, midiToFreq, type RackVoice } from './rack.js'

/**
 * The Drum engine (#194) through the EngineRack on real SuperCollider
 * (SC_INTEGRATION=1), one boot for the file. Each piece is a one-shot: it
 * sounds and frees itself on a held key. In Kit the key picks the piece; in
 * Pitched a kick plays the note's own pitch; a stolen voice ends at once.
 * Sound: short hits at velocity 64, about 12 s in all.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()
let probeSocket: OscUdpPort
let probe: ScServer

const GROUP = engineGroupId('drum')
const SHORT = {
  map: 0,
  piece: 0,
  punch: 0.5,
  kickDecay: 0.25,
  snareDecay: 0.2,
  hatDecay: 0.05,
  openDecay: 0.3,
  tomDecay: 0.25,
  clapDecay: 0.2,
  level: 0,
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-drum-'))
  rack.select('drum')
  rack.setParams(SHORT)
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
  await probe.notify()
})

afterAll(async () => {
  rack.dispose()
  if (probe) {
    await probe
      .request(
        { address: '/notify', args: [0] },
        '/done',
        3000,
        (r) => r.args[0]?.value === '/notify',
      )
      .catch(() => {})
    probe.dispose()
    await probeSocket.close()
  }
  await session?.dispose()
  await rm(dir, { recursive: true, force: true })
})

function voicesUntil(
  done: (voices: readonly RackVoice[]) => boolean,
  timeoutMs = 5000,
): Promise<readonly RackVoice[]> {
  return new Promise((resolve, reject) => {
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

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const none = (voices: readonly RackVoice[]) => voices.length === 0

describe('the Drum engine through the EngineRack (real SuperCollider)', () => {
  it('installs all six pieces', () => {
    expect(session.state).toBe('ready')
    expect(session.synthDefFailures).toEqual([])
  })

  // C kick, D snare, F♯ closed hat, A♯ open hat, F tom, D♯ clap: one octave of the kit.
  it.each([
    [48, 'usyn-drum-kick'],
    [50, 'usyn-drum-snare'],
    [54, 'usyn-drum-hat'],
    [58, 'usyn-drum-open'],
    [53, 'usyn-drum-tom'],
    [51, 'usyn-drum-clap'],
  ])(
    'Kit: key %i is %s, heard, and ends by itself while the key is still held',
    async (note, def) => {
      await probe.sync()
      const recording = session.record({ seconds: 0.5, name: `drum-${note}` })
      await pause(120)
      expect(rack.noteOn(note, 64, 'test')).not.toBeNull()
      await voicesUntil((voices) => voices.some((voice) => voice.state === 'held'))
      const synths = await probe.synthsIn(GROUP)
      // A closed hat may already be gone (50 ms): when a synth is there, it is the piece.
      if (synths.length > 0) expect(synths.map((synth) => synth.def)).toEqual([def])
      // No noteOff: the piece frees itself.
      await voicesUntil(none, 3000)
      const { path } = await recording
      const buf = await readFile(path)
      const wav = decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
      const analysis = analyzeWavData(wav)
      expect(analysis.silent).toBe(false)
      expect(analysis.clipped).toBe(false)
      expect(analysis.peakDb as number).toBeGreaterThan(-45)
      // The late key-up finds no voice and sends nothing.
      expect(() => rack.noteOff(note, 'test')).not.toThrow()
      expect(rack.snapshot().voices).toEqual([])
    },
  )

  it('a key let go at once still rings out its piece, then ends: a released voice never sticks', async () => {
    rack.setParams({ openDecay: 0.6 })
    await pause(40)
    rack.noteOn(58, 64, 'test')
    rack.noteOff(58, 'test')
    const started = Date.now()
    await voicesUntil((voices) => voices.some((voice) => voice.state === 'released'))
    await voicesUntil(none, 3000)
    // It rang for its own decay, not cut by the key-up (a gated voice would end in a few ms).
    expect(Date.now() - started).toBeGreaterThan(400)
    rack.setParams({ openDecay: 0.3 })
  })

  it('Pitched: the kick plays the key’s own pitch, a bass line in tune', async () => {
    rack.setParams({ map: 1, piece: 0, punch: 0, kickDecay: 3 })
    await pause(40)
    const A2 = 45
    expect(rack.noteOn(A2, 64, 'test')).not.toBeNull()
    await voicesUntil((voices) => voices.some((voice) => voice.state === 'held'))
    const synths = await probe.synthsIn(GROUP)
    expect(synths.map((synth) => synth.def)).toEqual(['usyn-drum-kick'])
    await pause(100)
    await probe.sync()
    const { path } = await session.record({ seconds: 0.5, name: 'drum-kick-a2' })
    const buf = await readFile(path)
    const wav = decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
    const analysis = analyzeWavData(wav, { f0Hz: midiToFreq(A2) })
    expect(analysis.f0Hz as number).toBeGreaterThan(midiToFreq(A2) * 0.97)
    expect(analysis.f0Hz as number).toBeLessThan(midiToFreq(A2) * 1.03)
    rack.noteOff(A2, 'test')
    await voicesUntil(none, 5000)
  })

  it('a stolen voice ends at once: one more long kick than the cap leaves the cap sounding', async () => {
    const cap = getEngine('drum').voiceCap
    rack.setParams({ map: 1, piece: 0, kickDecay: 3 })
    await pause(40)
    for (let i = 0; i <= cap; i++) rack.noteOn(36 + i, 40, 'test')
    // The first one was stolen: gone within its 10 ms fade, long before its 3 s decay.
    await voicesUntil((voices) => voices.length === cap, 1000)
    const synths = await probe.synthsIn(GROUP)
    expect(synths).toHaveLength(cap)
    for (let i = 0; i <= cap; i++) rack.noteOff(36 + i, 'test')
    await voicesUntil(none, 6000)
    expect(await probe.synthsIn(GROUP)).toEqual([])
    rack.setParams(SHORT)
  })
  it('legato: a second key while the first hit rings is its own piece, not a retune of the first', async () => {
    rack.setParams({ ...SHORT, kickDecay: 2 })
    rack.setVoiceModeSettings({ voiceMode: 'legato' }, 'drum')
    await pause(40)
    rack.noteOn(48, 64, 'test')
    await voicesUntil((voices) => voices.some((voice) => voice.state === 'held'))
    rack.noteOn(50, 64, 'test')
    // The kick was cut (20 ms) and the snare sounds.
    await voicesUntil((voices) => voices.length === 1 && voices[0]?.note === 50, 1000)
    expect((await probe.synthsIn(GROUP)).map((synth) => synth.def)).toEqual(['usyn-drum-snare'])
    rack.noteOff(50, 'test')
    // The kick's key is still held: letting the snare go replays nothing.
    await voicesUntil(none, 3000)
    await pause(100)
    expect(await probe.synthsIn(GROUP)).toEqual([])
    rack.noteOff(48, 'test')
    rack.setVoiceModeSettings({ voiceMode: 'poly' }, 'drum')
    rack.setParams(SHORT)
  })

  it('Kit under a glide: the tom keeps its own key’s pitch (it reads the key, not the gliding pitch)', async () => {
    rack.setParams({ ...SHORT, tomDecay: 1.5, punch: 0 })
    rack.setVoiceModeSettings({ glide: 1 }, 'drum')
    await pause(40)
    // C first (a kick), so the next note would glide from C; then F, the low tom: 110 Hz.
    rack.noteOn(48, 64, 'test')
    await voicesUntil(none, 3000)
    rack.noteOn(53, 64, 'test')
    await voicesUntil((voices) => voices.some((voice) => voice.state === 'held'))
    await pause(60)
    await probe.sync()
    const { path } = await session.record({ seconds: 0.4, name: 'drum-tom-glide' })
    const buf = await readFile(path)
    const wav = decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
    const analysis = analyzeWavData(wav, { f0Hz: 110 })
    expect(analysis.f0Hz as number).toBeGreaterThan(110 * 0.97)
    expect(analysis.f0Hz as number).toBeLessThan(110 * 1.03)
    rack.noteOff(48, 'test')
    rack.noteOff(53, 'test')
    await voicesUntil(none, 4000)
    rack.setVoiceModeSettings({ glide: 0 }, 'drum')
    rack.setParams(SHORT)
  })
  it('Kit under a scale lock, a chord and a transpose: a key is still its own piece, one piece', async () => {
    rack.setParams(SHORT)
    // C major would snap F♯ to another key, the triad would add two more, Transpose would move all three.
    rack.setScaleChordSettings(
      { scale: { root: 0, name: 'major' }, chord: { shape: 'triad', spread: 0, user: [0] } },
      'drum',
    )
    rack.setTranspose(1)
    await pause(40)
    try {
      rack.noteOn(58, 64, 'test') // A♯: the open hat, 0.3 s
      await voicesUntil((voices) => voices.some((voice) => voice.state === 'held'))
      expect((await probe.synthsIn(GROUP)).map((synth) => synth.def)).toEqual(['usyn-drum-open'])
      rack.noteOff(58, 'test')
      await voicesUntil(none, 3000)
      // Pitched is a pitch again: the same key goes through the pipeline (three notes of the triad).
      rack.setParams({ map: 1, piece: 0, kickDecay: 0.4 })
      await pause(40)
      rack.noteOn(60, 64, 'test')
      await voicesUntil((voices) => voices.filter((voice) => voice.state === 'held').length === 3)
      rack.noteOff(60, 'test')
      await voicesUntil(none, 3000)
    } finally {
      rack.setTranspose(0)
      rack.setScaleChordSettings(
        { scale: { root: 0, name: 'chromatic' }, chord: { shape: 'none', spread: 0, user: [0] } },
        'drum',
      )
      rack.setParams(SHORT)
    }
  })
})
