import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { WavAnalysis } from '../audio/analyze.js'
import { encodeWav16, sineWav } from '../audio/wav.js'
import { OscUdpPort } from '../osc/udp.js'
import { ScServer } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { EngineRack, midiToFreq, type RackVoice } from './rack.js'
import { SAMPLES_DIR } from './samples.js'
import { trackSource } from './track-source.js'

/**
 * The sampler engine through the EngineRack on real SuperCollider
 * (SC_INTEGRATION=1). One session for the file. Sound: one voice at a time,
 * velocity 64 (amp ≈ 0.15) on samples at half scale.
 *
 * The fixtures are written OUTSIDE the audio dir and at 32 kHz — a rate no
 * server here runs at — so a loader that skipped the copy (#37: scsynth reads
 * only under `-P`) or a SynthDef without `BufRateScale` would fail the pitch
 * checks (220 Hz would read ≈ 147 Hz at 48 kHz).
 */

let dir: string
let audioDir: string
let session: ScSession
const rack = new EngineRack({ installers: [] })
/** A second scsynth client: answers /b_query and buffer commands without touching the session. */
let probeSocket: OscUdpPort
let probe: ScServer

const A3 = 57
const FIXTURE_RATE = 32_000
const fixtures: Record<string, string> = {}

/** Plain playback: the root at A3 so A3 plays the file as recorded, the filter wide open. */
const STEADY = {
  root: A3,
  tune: 0,
  start: 0,
  end: 1,
  loop: 0,
  cutoff: 18_000,
  res: 0,
  attack: 0.005,
  decay: 0.05,
  sustain: 1,
  release: 0.05,
  level: 0,
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-sampler-it-'))
  audioDir = join(dir, 'audio')
  const files = join(dir, 'my samples')
  await mkdir(files)
  const write = async (name: string, bytes: Uint8Array | string) => {
    fixtures[name] = join(files, name)
    await writeFile(fixtures[name], bytes)
  }
  await write('tone-220.wav', sineWav({ freq: 220, seconds: 3, sampleRate: FIXTURE_RATE }))
  await write('tone-330.wav', sineWav({ freq: 330, seconds: 3, sampleRate: FIXTURE_RATE }))
  // One second: 220 Hz for its first half, 330 Hz for its second. Each half is a whole
  // number of cycles, so a loop over either half is seamless.
  const half = FIXTURE_RATE / 2
  const twoTone = new Float32Array(FIXTURE_RATE)
  for (let i = 0; i < twoTone.length; i++) {
    twoTone[i] = 0.5 * Math.sin((2 * Math.PI * (i < half ? 220 : 330) * i) / FIXTURE_RATE)
  }
  await write('two-tone.wav', encodeWav16(twoTone, FIXTURE_RATE))
  await write('not-audio.wav', 'this is a text file, not a sound file\n')
  const long = encodeWav16(new Float32Array(100), FIXTURE_RATE)
  new DataView(long.buffer).setUint32(40, 11 * 60 * FIXTURE_RATE * 2, true) // claims 11 min
  await write('claims-11-min.wav', long)

  rack.select('sampler')
  rack.setParams(STEADY)
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir })
  rack.attach(session)
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
  await vi.waitFor(() => expect(rack.snapshot().unavailable.sampler).toBeUndefined(), {
    timeout: 20_000,
    interval: 50,
  })
})

afterAll(async () => {
  rack.dispose()
  probe?.dispose()
  await probeSocket?.close()
  await session?.dispose()
  await rm(dir, { recursive: true, force: true })
})

function voicesUntil(done: (voices: readonly RackVoice[]) => boolean, timeoutMs = 5000) {
  return vi.waitFor(
    () => {
      const { voices } = rack.snapshot()
      if (!done(voices)) throw new Error(`voices never settled: ${JSON.stringify(voices)}`)
      return voices
    },
    { timeout: timeoutMs, interval: 20 },
  )
}

/** Hold `note` at velocity 64 with `params`, record it, release it and wait for its /n_end. */
async function hear(
  name: string,
  note: number,
  params: Record<string, number> = {},
): Promise<WavAnalysis> {
  rack.setParams({ ...STEADY, ...params })
  const source = `hear:${name}`
  expect(rack.noteOn(note, 64, source)).not.toBeNull()
  try {
    await probe.sync() // the /s_new reached scsynth before the recorder starts (via sclang)
    return (await session.record({ seconds: 1, name })).analysis
  } finally {
    rack.noteOff(note, source)
    await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
  }
}

function within(actual: number | null, expected: number, tolerance: number): void {
  expect(actual).not.toBeNull()
  expect(Math.abs((actual as number) / expected - 1)).toBeLessThanOrEqual(tolerance)
}

describe('sampler engine (real SC)', () => {
  it('plays SuperCollider’s bundled a11wlk01.wav by default, from a copy in the audio dir', async () => {
    const loaded = rack.snapshot().samples.sampler
    expect(loaded).toMatchObject({
      name: 'a11wlk01.wav',
      isDefault: true,
      frames: 188_893,
      sampleRate: 44_100,
      channels: 1,
    })
    expect(loaded?.path).toBe(join(session.resourceDir as string, 'sounds', 'a11wlk01.wav'))
    expect(await probe.bufferInfo(loaded?.bufnum as number)).toMatchObject({
      frames: 188_893,
      channels: 1,
    })
    const copies = await readdir(join(audioDir, SAMPLES_DIR))
    expect(copies).toHaveLength(1)
    expect(copies[0]).toMatch(/^[0-9a-f]{64}\.wav$/)

    const analysis = await hear('default-sample', 60, { root: 60 })
    expect(analysis.silent).toBe(false)
    expect(analysis.clipped).toBe(false)
  })

  it('a 220 Hz sample plays 220 Hz at its root and 440 Hz an octave up (±3 %)', async () => {
    const { sample } = await rack.execute({ op: 'loadSample', path: fixtures['tone-220.wav'] })
    expect(sample).toMatchObject({ name: 'tone-220.wav', sampleRate: FIXTURE_RATE, frames: 96_000 })

    const atRoot = await hear('root', A3)
    expect(atRoot.silent).toBe(false)
    within(atRoot.f0Hz, 220, 0.03)
    const octaveUp = await hear('root-plus-12', A3 + 12)
    within(octaveUp.f0Hz, 440, 0.03)
    // And the tune knob: +7 st at the root is a fifth up.
    within((await hear('tune-fifth', A3, { tune: 7 })).f0Hz, 220 * 2 ** (7 / 12), 0.03)
  })

  it('looped, the stretch from Start to End repeats and nothing outside it sounds (#114)', async () => {
    await rack.execute({ op: 'loadSample', path: fixtures['two-tone.wav'] })
    // Each half is 0.5 s. The recording starts after 0.7 s, so the stretch has already come
    // round: a voice that did not loop is over (silence), one that ran past End is in the
    // other half (the other tone).
    const later = async (name: string, params: Record<string, number>) => {
      rack.setParams({ ...STEADY, loop: 1, ...params })
      const source = `hear:${name}`
      expect(rack.noteOn(A3, 64, source)).not.toBeNull()
      try {
        await probe.sync()
        await new Promise((resolve) => setTimeout(resolve, 700))
        return (await session.record({ seconds: 0.5, name })).analysis
      } finally {
        rack.noteOff(A3, source)
        await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
      }
    }
    const first = await later('loop-first-half', { start: 0, end: 0.5 })
    expect(first.silent).toBe(false)
    within(first.f0Hz, 220, 0.03)
    const second = await later('loop-second-half', { start: 0.5, end: 1 })
    expect(second.silent).toBe(false)
    within(second.f0Hz, 330, 0.03)
  })

  it('a kit: two notes play two different slices of one buffer, at the speed it was recorded (#132)', async () => {
    await rack.execute({ op: 'loadSample', path: fixtures['two-tone.wav'] })
    await rack.execute({ op: 'slices', action: 'equal', count: 2 })
    try {
      // Loop on, so a half-second slice still sounds through the one-second recording. The
      // root stays at A3: only a slice voice's own root (its note) can play C1 at 220 Hz.
      // Start and End point at the other half: the knobs do not reach a slice voice.
      const first = await hear('slice-c1', 24, { loop: 1, start: 0.5, end: 1 })
      expect(first.silent).toBe(false)
      within(first.f0Hz, 220, 0.03)
      const second = await hear('slice-c-sharp-1', 25, { loop: 1, start: 0, end: 0.5 })
      expect(second.silent).toBe(false)
      within(second.f0Hz, 330, 0.03)

      // A knob moved while the slice sounds leaves it where it is.
      rack.setParams({ ...STEADY, loop: 1 })
      expect(rack.noteOn(24, 64, 'hear:slice-knob')).not.toBeNull()
      try {
        await probe.sync()
        rack.setParams({ start: 0.5, end: 1, root: 81 })
        await probe.sync()
        await new Promise((resolve) => setTimeout(resolve, 100))
        const held = (await session.record({ seconds: 0.5, name: 'slice-knob' })).analysis
        within(held.f0Hz, 220, 0.03)
      } finally {
        rack.noteOff(24, 'hear:slice-knob')
        await voicesUntil((voices) => voices.every((voice) => voice.source !== 'hear:slice-knob'))
      }

      // A scheduled note, as a track plays it: the same slice by the same rule.
      const track = trackSource('sampler')
      rack.setParams({ ...STEADY, loop: 1 })
      expect(rack.scheduleNoteOn('sampler', 25, 64, track, rack.clock.now() + 30)).not.toBeNull()
      try {
        await new Promise((resolve) => setTimeout(resolve, 150))
        const scheduled = (await session.record({ seconds: 0.5, name: 'slice-scheduled' })).analysis
        expect(scheduled.silent).toBe(false)
        within(scheduled.f0Hz, 330, 0.03)
      } finally {
        rack.scheduleNoteOff('sampler', 25, track, rack.clock.now() + 10)
        await voicesUntil((voices) => voices.every((voice) => voice.source !== track))
      }

      // A note outside the kit plays nothing.
      expect(rack.noteOn(A3, 64, 'hear:outside')).toBeNull()
      expect(rack.snapshot().voices).toEqual([])

      // Its onsets, read from the file outside the audio dir: where the tone changes.
      const { state } = await rack.execute({ op: 'slices', action: 'detect' })
      expect(state.slices.sampler?.frames).toBe(FIXTURE_RATE)
      expect(state.slices.sampler?.points).toHaveLength(2)
      expect(state.slices.sampler?.points[0]).toBe(0)
      expect(Math.abs((state.slices.sampler?.points[1] as number) - 0.5)).toBeLessThan(0.02)
    } finally {
      await rack.execute({ op: 'slices', action: 'clear' })
    }
    // Without slices the Sampler is the pitched sample it was: A3 at the root plays the start.
    within((await hear('slices-cleared', A3, { loop: 1, end: 0.5 })).f0Hz, 220, 0.03)
  })

  it('a loop switched off mid-note plays on to End and stops there; Start at End still ends (#114)', async () => {
    await rack.execute({ op: 'loadSample', path: fixtures['two-tone.wav'] })
    const source = 'hear:loop-off'
    rack.setParams({ ...STEADY, loop: 1, start: 0, end: 0.5 })
    expect(rack.noteOn(A3, 64, source)).not.toBeNull()
    try {
      await probe.sync()
      await new Promise((resolve) => setTimeout(resolve, 700)) // round at least once
      expect(rack.snapshot().voices.some((voice) => voice.source === source)).toBe(true)
      rack.setParams({ loop: 0 })
      // Still held: it ends by itself within the half-second stretch it is in.
      await voicesUntil((voices) => voices.every((voice) => voice.source !== source), 1500)
    } finally {
      rack.noteOff(A3, source)
    }
    // Start at End, once through: a sliver, and the held voice still ends by itself.
    rack.setParams({ ...STEADY, start: 0.5, end: 0.5 })
    expect(rack.noteOn(A3, 64, source)).not.toBeNull()
    try {
      await probe.sync()
      await voicesUntil((voices) => voices.every((voice) => voice.source !== source), 1500)
    } finally {
      rack.noteOff(A3, source)
    }
  })

  it('once through, a held voice ends by itself at End, long before the sample does (#114)', async () => {
    await rack.execute({ op: 'loadSample', path: fixtures['tone-220.wav'] }) // 3 s
    rack.setParams({ ...STEADY, start: 0, end: 0.1 }) // 0.3 s of it
    const source = 'hear:one-shot-end'
    expect(rack.noteOn(A3, 64, source)).not.toBeNull()
    try {
      await probe.sync()
      // Still held: only the end of its stretch can have ended it.
      await voicesUntil((voices) => voices.every((voice) => voice.source !== source), 1500)
    } finally {
      rack.noteOff(A3, source)
    }
    // And at End 1 the same held note is still sounding after that long.
    rack.setParams({ ...STEADY, start: 0, end: 1 })
    expect(rack.noteOn(A3, 64, source)).not.toBeNull()
    try {
      await probe.sync()
      await new Promise((resolve) => setTimeout(resolve, 1500))
      expect(rack.snapshot().voices.some((voice) => voice.source === source)).toBe(true)
    } finally {
      rack.noteOff(A3, source)
      await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
    }
  })

  it('a bad file is refused with an error, and the old buffer still plays', async () => {
    const before = rack.snapshot().samples.sampler
    expect(before?.name).toBe('tone-220.wav')

    await expect(
      rack.execute({ op: 'loadSample', path: fixtures['not-audio.wav'] }),
    ).rejects.toThrow(/not-audio\.wav: not a WAV, RF64, AIFF, AIFC or FLAC file/)
    await expect(
      rack.execute({ op: 'loadSample', path: fixtures['claims-11-min.wav'] }),
    ).rejects.toThrow(/claims-11-min\.wav: .*longer than 10 min/)
    await expect(
      rack.execute({ op: 'loadSample', path: join(dir, 'missing.wav') }),
    ).rejects.toThrow(/ENOENT/)

    expect(rack.snapshot().samples.sampler).toEqual(before)
    expect((await probe.bufferInfo(before?.bufnum as number)).frames).toBe(96_000)
    within((await hear('after-bad-file', A3)).f0Hz, 220, 0.03)
  })

  it('scsynth itself: a file it cannot read is a /fail, an empty WAV a /done with 0 frames', async () => {
    // What the sample bank relies on (sc-reply-facts), checked on this scsynth through
    // the probe client with bufnums the rack never takes this generation.
    const samples = join(audioDir, SAMPLES_DIR)
    await writeFile(join(samples, 'garbage.wav'), 'not audio')
    await writeFile(join(samples, 'empty.wav'), encodeWav16(new Float32Array(0), FIXTURE_RATE))
    await expect(
      probe.bufferCommand({
        address: '/b_allocReadChannel',
        args: [1000, join(samples, 'garbage.wav'), 0, -1, 0],
      }),
    ).rejects.toThrow(/\/b_allocReadChannel 1000 failed: .*could not be opened/)
    await probe.bufferCommand({
      address: '/b_allocReadChannel',
      args: [1001, join(samples, 'empty.wav'), 0, -1, 0],
    })
    expect((await probe.bufferInfo(1001)).frames).toBe(0)
    await probe.bufferCommand({ address: '/b_free', args: [1000] })
    await probe.bufferCommand({ address: '/b_free', args: [1001] })
  })

  it('a new sample takes a new buffer; the old one is freed once the voice reading it ends', async () => {
    const old = rack.snapshot().samples.sampler
    expect(old?.name).toBe('tone-220.wav')
    rack.setParams({ ...STEADY, loop: 1 })
    expect(rack.noteOn(A3, 64, 'held')).not.toBeNull()
    try {
      const { sample } = await rack.execute({ op: 'loadSample', path: fixtures['tone-330.wav'] })
      expect(sample?.bufnum).not.toBe(old?.bufnum)
      // The held voice still reads the old buffer, so it is still loaded.
      await probe.sync()
      expect((await probe.bufferInfo(old?.bufnum as number)).frames).toBe(96_000)
    } finally {
      rack.noteOff(A3, 'held')
    }
    await voicesUntil((voices) => voices.length === 0)
    await vi.waitFor(
      async () => expect((await probe.bufferInfo(old?.bufnum as number)).frames).toBe(0),
      { timeout: 5000, interval: 50 },
    )
    within((await hear('new-sample', A3)).f0Hz, 330, 0.03)
    expect(midiToFreq(A3)).toBeCloseTo(220, 6)
  })

  it('every load copies the original into the audio dir; nothing is read from outside it', async () => {
    const copies = (await readdir(join(audioDir, SAMPLES_DIR))).filter((f) =>
      /^[0-9a-f]{64}\./.test(f),
    )
    // The default sample, the two tones and the two-tone; the refused files were never copied.
    expect(copies).toHaveLength(4)
    expect(existsSync(fixtures['tone-220.wav'] as string)).toBe(true)
  })

  it('back to the default (path null) plays a11wlk01.wav again from its verified copy, not a new one (#31)', async () => {
    const before = await readdir(join(audioDir, SAMPLES_DIR))
    const { sample } = await rack.execute({ op: 'loadSample', path: null })
    expect(sample).toMatchObject({ name: 'a11wlk01.wav', isDefault: true, frames: 188_893 })
    expect((await probe.bufferInfo(sample?.bufnum as number)).frames).toBe(188_893)
    // The default's copy hashed the same, so it was reused: the dir holds the same files.
    expect((await readdir(join(audioDir, SAMPLES_DIR))).sort()).toEqual(before.sort())
    const analysis = await hear('back-to-default', 60, { root: 60 })
    expect(analysis.silent).toBe(false)
  })

  it('scsynth confirms each voice it starts with /n_go, which the session forwards (#19)', async () => {
    const started: number[] = []
    const onGo = (nodeId: number) => started.push(nodeId)
    session.on('nodeGo', onGo)
    try {
      const voice = rack.noteOn(A3, 64, 'n_go')
      expect(voice).not.toBeNull()
      await vi.waitFor(() => expect(started).toContain(voice), { timeout: 2000, interval: 10 })
      rack.noteOff(A3, 'n_go')
      await voicesUntil((voices) => voices.length === 0)
    } finally {
      session.off('nodeGo', onGo)
    }
  })

  // Last: it detaches the file's rack.
  it('a rack leaving the running scsynth frees every buffer it held; the next rack reuses them (#19)', async () => {
    const held = Object.values(rack.snapshot().samples).map((sample) => sample.bufnum)
    expect(held.length).toBeGreaterThan(0)
    rack.detach()
    const settled = { timeout: 10_000, interval: 50 }
    await vi.waitFor(() => expect(session.bufnums.blocks()).toEqual([]), settled)
    for (const bufnum of held) expect((await probe.bufferInfo(bufnum)).frames).toBe(0)

    // The default installers too: the wavetables' block, its never-allocated guard included.
    const next = new EngineRack()
    try {
      next.attach(session)
      await vi.waitFor(() => {
        const { unavailable } = next.snapshot()
        expect(unavailable.wavetable).toBeUndefined()
        expect(unavailable.sampler).toBeUndefined()
      }, settled)
      expect(session.bufnums.blocks()[0]?.base).toBe(256)
      next.detach()
      await vi.waitFor(() => expect(session.bufnums.blocks()).toEqual([]), settled)
      expect((await probe.bufferInfo(256)).frames).toBe(0)
    } finally {
      next.dispose()
    }
  })
})
