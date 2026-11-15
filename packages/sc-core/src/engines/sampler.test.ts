import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sineWav } from '../audio/wav.js'
import type { OscMessage } from '../osc/types.js'
import {
  BufnumAllocator,
  createEffectNodeIdAllocator,
  MonotonicAllocator,
} from '../server/allocators.js'
import { createSessionBuses, engineGroupId } from '../server/layout.js'
import type { BufferInfo } from '../server/sc-server.js'
import type { RecordingResult, ScSessionEvents, SessionState } from '../session.js'
import { TypedEmitter } from '../util/typed-emitter.js'
import { getEngine } from './catalog.js'
import { SAMPLER_BODY } from './defs/sampler.js'
import { DEFAULT_MASTER_SECTION, type MasterPatch, type MasterSection } from './mix/master.js'
import { EngineRack, type EngineRackOptions, isPreparing, type RackPort } from './rack.js'
import { REAP_GRACE_MS, SAMPLES_DIR } from './samples.js'
import { EngineStore } from './store.js'
import { engineSynthDefs } from './synthdefs.js'

/**
 * The sampler engine through the EngineRack against a FakePort whose files are
 * real (a temp audio dir and resource dir) and whose scsynth is scripted: what
 * goes to scsynth for a load, which buffer each voice reads, when the old one
 * is freed, and what a refused or failed load leaves behind. How it sounds is
 * proven on real SC in sampler.integration.test.ts.
 */

const squash = (code: string) => code.replace(/\s+/g, '')
const word = (id: string) => new RegExp(`(?<![\\w\\\\])${id}(?!\\w)`)

describe('the usyn-sampler SynthDef', () => {
  it('is installed, built from the sampler body', () => {
    const def = engineSynthDefs().find((d) => d.name === 'usyn-sampler')
    expect(def?.engine).toBe('sampler')
    expect(def?.code).toContain(SAMPLER_BODY)
    expect(def?.code).toContain('var buf = \\buf.kr(0);')
  })

  it('never a backslash symbol or a backtick inside the TS string', () => {
    expect(SAMPLER_BODY).not.toContain('\\')
    expect(SAMPLER_BODY).not.toContain('`')
  })

  it('plays channel 0 at the note’s pitch over the root’s, tuned, bent and rate-scaled', () => {
    expect(squash(SAMPLER_BODY)).toContain(
      squash(
        'var rate = (freq / root.midicps) * ((tune + (bend * bendRange)).midiratio) * BufRateScale.kr(buf);',
      ),
    )
    expect(squash(SAMPLER_BODY)).toContain(
      squash('BufRd.ar(1, buf, (start * frames) + phase, 0, 4)'),
    )
  })

  it('reads a stretch from start to end of the buffer, never shorter than eight samples of output', () => {
    expect(squash(SAMPLER_BODY)).toContain(
      squash('var span = ((end - start) * frames).max(rate * 8).max(8);'),
    )
    // From 0 to the stretch's length: its bounds never jump the phase out of the stretch.
    expect(squash(SAMPLER_BODY)).toContain(squash('Phasor.ar(0, rate, 0, span)'))
  })

  it('looped, the stretch repeats; once through, the voice is silenced and freed at its first wrap', () => {
    expect(squash(SAMPLER_BODY)).toContain(squash('var wrapped = (phase - Delay1.ar(phase)) < 0;'))
    // Wraps count only while Loop is off: a loop switched off mid-note plays on to End.
    expect(squash(SAMPLER_BODY)).toContain(squash('PulseCount.ar(wrapped * (loop < 1)) > 0'))
    expect(squash(SAMPLER_BODY)).toContain(squash('FreeSelf.kr(A2K.kr(over));'))
    expect(squash(SAMPLER_BODY)).toContain(squash('* (1 - over)'))
    expect(SAMPLER_BODY).not.toContain('PlayBuf')
  })

  it('has an End param at the end of the sample by default, and Start retunes a sounding voice', () => {
    const params = getEngine('sampler').params
    const end = params.find((param) => param.id === 'end')
    expect(end).toMatchObject({ label: 'End', min: 0, max: 1, default: 1, group: 'source' })
    expect(end?.scope ?? 'live').toBe('live')
    expect(params.find((param) => param.id === 'start')?.scope ?? 'live').toBe('live')
  })

  it('frees the voice through the gated ADSR; the mod wheel opens the cutoff 4 octaves', () => {
    expect(SAMPLER_BODY).toContain(
      'EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2)',
    )
    expect(squash(SAMPLER_BODY)).toContain(squash('(cutoff * (2 ** (mod * 4)))'))
    expect(SAMPLER_BODY).toMatch(/Out\.ar\(out, Pan2\.ar\(sig, pan\)\);$/)
  })

  it('reads every sampler param — no dead knob', () => {
    for (const param of getEngine('sampler').params) {
      expect(SAMPLER_BODY, param.id).toMatch(word(param.id))
    }
  })
})

/** A ready session over real temp dirs, with a scripted scsynth for the buffer commands. */
class SamplePort extends TypedEmitter<ScSessionEvents> implements RackPort {
  state: SessionState = 'ready'
  readonly synthDefFailures = []
  readonly spawns: { def: string; target: number; params: Record<string, number> }[] = []
  readonly buffers: OscMessage[] = []
  /** bufnum → frames of each buffer scsynth holds. */
  readonly held = new Map<number, number>()
  /** Frames the next load reads (0: a `/done` with no frames). */
  framesPerLoad = 4410
  /** Answers each buffer command; the default plays scsynth. */
  answer: (msg: OscMessage) => Promise<void> = async (msg) => this.scsynth(msg)
  /** This scsynth's bufnums, as the session keeps them: a fresh set for each new scsynth. */
  bufnums = new BufnumAllocator()
  /** Its buses, likewise fresh for each new scsynth. */
  buses = createSessionBuses(2)
  effectNodeIds = createEffectNodeIdAllocator()
  async synthsIn(): Promise<readonly { node: number; def: string }[]> {
    return []
  }

  constructor(
    readonly audioDir: string,
    readonly resourceDir: string | null,
  ) {
    super()
  }

  sNew(def: string, _id: number, _add: number, target: number, params = {}): void {
    if (
      def.startsWith('usyn-return-') ||
      ['usyn-lfo', 'usyn-follower', 'usyn-macro', 'usyn-assign'].includes(def)
    )
      return // the returns and the modulation (#91, #92): not the voices
    this.spawns.push({ def, target, params: { ...params } })
  }

  nSet(): void {}

  sendBundle(): number {
    return 1
  }

  record(): Promise<RecordingResult> {
    return Promise.reject(new Error('no recorder in this fake'))
  }

  setMasterSection(patch: MasterPatch): MasterSection {
    return { ...DEFAULT_MASTER_SECTION, ...patch }
  }

  async bufferCommand(msg: OscMessage): Promise<void> {
    this.buffers.push(msg)
    await this.answer(msg)
  }

  async bufferInfo(bufnum: number): Promise<BufferInfo> {
    return { bufnum, frames: this.held.get(bufnum) ?? 0, channels: 1, sampleRate: 44_100 }
  }

  scsynth(msg: OscMessage): void {
    const bufnum = msg.args[0] as number
    if (msg.address === '/b_allocReadChannel') this.held.set(bufnum, this.framesPerLoad)
    if (msg.address === '/b_free') this.held.delete(bufnum)
  }

  /** `address bufnum` of every buffer command, in order. */
  log(): string[] {
    return this.buffers.map((m) => `${m.address} ${m.args[0]}`)
  }

  setState(state: SessionState): void {
    if (state === 'ready' && this.state !== 'ready') {
      this.bufnums = new BufnumAllocator()
      this.buses = createSessionBuses(2)
      this.effectNodeIds = createEffectNodeIdAllocator()
    }
    this.state = state
    this.emit('state', state)
  }

  endNode(nodeId: number): void {
    this.emit('nodeEnd', nodeId)
  }

  /** scsynth's `/n_go`: the node started. */
  startNode(nodeId: number): void {
    this.emit('nodeGo', nodeId)
  }
}

let dir: string
let audioDir: string
let resourceDir: string
let racks: EngineRack[]

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-sampler-'))
  audioDir = join(dir, 'audio')
  resourceDir = join(dir, 'Resources')
  await mkdir(join(resourceDir, 'sounds'), { recursive: true })
  await writeFile(join(resourceDir, 'sounds', 'a11wlk01.wav'), sineWav({ freq: 300, seconds: 0.1 }))
  racks = []
})

afterEach(async () => {
  for (const rack of racks) rack.dispose()
  await rm(dir, { recursive: true, force: true })
})

/** Only the sampler's def: the wavetable installer stays out of the bufnum count. */
function sampling(
  opts: EngineRackOptions = {},
  port = new SamplePort(audioDir, resourceDir),
): { rack: EngineRack; port: SamplePort } {
  const rack = new EngineRack({
    installers: [],
    synthDefs: ['usyn-sampler'],
    nodeIds: new MonotonicAllocator(1000, 9999),
    ...opts,
  })
  racks.push(rack)
  rack.select('sampler')
  rack.attach(port)
  return { rack, port }
}

async function playable(rack: EngineRack): Promise<void> {
  await vi.waitFor(() => expect(rack.snapshot().unavailable.sampler).toBeUndefined())
}

async function fixture(name: string, freq = 220): Promise<string> {
  const path = join(dir, name)
  await writeFile(path, sineWav({ freq, seconds: 0.2 }))
  return path
}

describe('the sampler’s default sample', () => {
  it('is copied into the audio dir and loaded into a fresh bufnum, channel 0, then queried', async () => {
    const { rack, port } = sampling()
    expect(rack.snapshot().unavailable.sampler).toBe('loading its sample…')
    expect(isPreparing(rack.snapshot().unavailable.sampler)).toBe(true)
    await playable(rack)

    const [load] = port.buffers
    expect(load?.address).toBe('/b_allocReadChannel')
    const [bufnum, copy, start, frames, channel] = load?.args ?? []
    expect(bufnum).toBe(256)
    expect(copy).toMatch(new RegExp(`^${join(audioDir, SAMPLES_DIR)}/[0-9a-f]{64}\\.wav$`))
    expect([start, frames, channel]).toEqual([0, -1, 0])
    expect(rack.snapshot().samples.sampler).toEqual({
      name: 'a11wlk01.wav',
      path: join(resourceDir, 'sounds', 'a11wlk01.wav'),
      isDefault: true,
      format: 'wav',
      sampleRate: 44_100,
      channels: 1,
      frames: 4410,
      seconds: 0.1,
      bufnum: 256,
    })
  })

  it('every new sampler voice reads it: buf is the loaded bufnum', async () => {
    const { rack, port } = sampling()
    await playable(rack)
    expect(rack.noteOn(60, 100, 'kbd')).not.toBeNull()
    expect(port.spawns.at(-1)).toMatchObject({ def: 'usyn-sampler', params: { buf: 256 } })
  })

  it('leaves the sampler unplayable, saying why, when there is none to load', async () => {
    const { rack } = sampling({}, new SamplePort(audioDir, null))
    await vi.waitFor(() =>
      expect(rack.snapshot().unavailable.sampler).toMatch(/no sample loaded: .*resource dir/),
    )
    expect(rack.noteOn(60, 100, 'kbd')).toBeNull()
  })

  it('a new scsynth generation loads it again, from bufnum 256', async () => {
    const { rack, port } = sampling()
    await playable(rack)
    port.setState('crashed')
    expect(rack.snapshot().samples).toEqual({})
    port.held.clear()
    port.setState('ready')
    await playable(rack)
    expect(port.log()).toEqual(['/b_allocReadChannel 256', '/b_allocReadChannel 256'])
  })
})

describe('loadSample', () => {
  it('loads into a new bufnum; new notes read it; the old buffer is freed at once with no voices', async () => {
    const { rack, port } = sampling()
    await playable(rack)
    const path = await fixture('tone.wav')

    const { sample, state } = await rack.execute({ op: 'loadSample', path })

    expect(sample).toMatchObject({ name: 'tone.wav', path, isDefault: false, bufnum: 257 })
    expect(state.samples.sampler?.bufnum).toBe(257)
    await vi.waitFor(() => expect(port.log().at(-1)).toBe('/b_free 256'))
    rack.noteOn(60, 100, 'kbd')
    expect(port.spawns.at(-1)?.params.buf).toBe(257)
  })

  it('keeps the old buffer while a voice still reads it, and frees it on that voice’s /n_end', async () => {
    const { rack, port } = sampling()
    await playable(rack)
    const held = rack.noteOn(60, 100, 'kbd') as number
    await rack.loadSample(await fixture('tone.wav'))
    const fresh = rack.noteOn(62, 100, 'kbd') as number

    expect(port.log()).not.toContain('/b_free 256')
    rack.noteOff(60, 'kbd')
    port.endNode(fresh) // a voice on the NEW buffer ending frees nothing
    expect(port.log()).not.toContain('/b_free 256')
    port.endNode(held)
    await vi.waitFor(() => expect(port.log()).toContain('/b_free 256'))
    expect(port.log()).not.toContain('/b_free 257')
  })

  it('remembers the path in the store; the next generation loads it, not the default', async () => {
    const store = EngineStore.inMemory()
    const { rack, port } = sampling({ store })
    await playable(rack)
    const path = await fixture('tone.wav')
    await rack.loadSample(path, 'sampler')
    expect(store.samplePath('sampler')).toBe(path)

    port.setState('crashed')
    port.setState('ready')
    await playable(rack)
    expect(rack.snapshot().samples.sampler).toMatchObject({ path, isDefault: false })
  })

  it('a remembered sample gone missing falls back to the default, says so, and forgets it', async () => {
    const store = EngineStore.inMemory()
    const path = await fixture('moved.wav')
    store.setSamplePath('sampler', path)
    await rm(path)
    const { rack } = sampling({ store })
    await playable(rack)
    const loaded = rack.snapshot().samples.sampler
    expect(loaded).toMatchObject({ isDefault: true, name: 'a11wlk01.wav' })
    expect(loaded?.notice).toMatch(/couldn't load the remembered sample.*moved\.wav.*ENOENT/)
    expect(store.samplePath('sampler')).toBeNull()
  })

  it('a sample picked while the remembered one is failing wins: the default never replaces it', async () => {
    const store = EngineStore.inMemory()
    const remembered = await fixture('remembered.wav')
    const picked = await fixture('picked.wav', 330)
    store.setSamplePath('sampler', remembered)
    const port = new SamplePort(audioDir, resourceDir)
    let fail: (() => void) | null = null
    port.answer = (msg) =>
      msg.address === '/b_allocReadChannel' && fail === null
        ? new Promise<void>((_, reject) => {
            fail = () => reject(new Error(`/b_allocReadChannel ${msg.args[0]} failed: gone`))
          })
        : Promise.resolve(port.scsynth(msg))
    const { rack } = sampling({ store }, port)
    await vi.waitFor(() => expect(fail).not.toBeNull())

    // The user picks a sample while scsynth still has the remembered one.
    const load = rack.loadSample(picked, 'sampler')
    ;(fail as unknown as () => void)()
    await expect(load).resolves.toMatchObject({ name: 'picked.wav' })
    // Give a (wrong) default fallback every chance to run after it.
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(rack.snapshot().samples.sampler).toMatchObject({ name: 'picked.wav', isDefault: false })
    expect(store.samplePath('sampler')).toBe(picked)
  })

  it('a picked sample that fails too, while the remembered one fails at boot, leaves the engine failed — never stuck loading', async () => {
    const store = EngineStore.inMemory()
    const remembered = await fixture('remembered.wav')
    store.setSamplePath('sampler', remembered)
    const port = new SamplePort(audioDir, resourceDir)
    let fail: (() => void) | null = null
    port.answer = (msg) =>
      msg.address === '/b_allocReadChannel' && fail === null
        ? new Promise<void>((_, reject) => {
            fail = () => reject(new Error(`/b_allocReadChannel ${msg.args[0]} failed: gone`))
          })
        : Promise.resolve(port.scsynth(msg))
    const { rack } = sampling({ store }, port)
    await vi.waitFor(() => expect(fail).not.toBeNull())

    // The user picks a file that is gone while scsynth still has the remembered one.
    const load = rack.loadSample(join(dir, 'missing.wav'), 'sampler')
    ;(fail as unknown as () => void)()
    await expect(load).rejects.toThrow(/missing\.wav/)
    await vi.waitFor(() =>
      expect(rack.snapshot().unavailable.sampler).toMatch(/^no sample loaded: /),
    )
    expect(rack.snapshot().unavailable.sampler).not.toMatch(/loading/)
  })

  it('refuses a file the probe refuses without touching scsynth; the old sample keeps playing', async () => {
    const store = EngineStore.inMemory()
    const { rack, port } = sampling({ store })
    await playable(rack)
    const before = port.buffers.length
    const bad = join(dir, 'notes.wav')
    await writeFile(bad, 'definitely not audio')

    await expect(rack.execute({ op: 'loadSample', path: bad })).rejects.toThrow(
      /notes\.wav: not a WAV, RF64, AIFF, AIFC or FLAC file/,
    )
    expect(port.buffers.length).toBe(before)
    expect(rack.snapshot().samples.sampler?.bufnum).toBe(256)
    expect(store.samplePath('sampler')).toBeNull()
    rack.noteOn(60, 100, 'kbd')
    expect(port.spawns.at(-1)?.params.buf).toBe(256)
  })

  it('scsynth’s /fail rejects the load, frees the fresh bufnum, and keeps the old sample', async () => {
    const { rack, port } = sampling()
    await playable(rack)
    port.answer = async (msg) => {
      if (msg.address === '/b_allocReadChannel') {
        throw new Error(`/b_allocReadChannel ${msg.args[0]} failed: Format not recognised.`)
      }
      port.scsynth(msg)
    }
    await expect(rack.loadSample(await fixture('tone.wav'))).rejects.toThrow(
      /scsynth could not load tone\.wav: .*Format not recognised/,
    )
    expect(port.log().slice(-2)).toEqual(['/b_allocReadChannel 257', '/b_free 257'])
    expect(rack.snapshot().samples.sampler?.bufnum).toBe(256)

    // The freed bufnum is free again: the next load takes it.
    port.answer = async (msg) => port.scsynth(msg)
    expect((await rack.loadSample(await fixture('other.wav', 330))).bufnum).toBe(257)
  })

  it('a /done with 0 frames is a failure too: freed, and the old sample kept', async () => {
    const { rack, port } = sampling()
    await playable(rack)
    port.framesPerLoad = 0
    await expect(rack.loadSample(await fixture('tone.wav'))).rejects.toThrow(
      /scsynth loaded no audio from tone\.wav/,
    )
    expect(port.log().at(-1)).toBe('/b_free 257')
    expect(rack.snapshot().samples.sampler?.bufnum).toBe(256)
  })

  it('a load whose bufnum could not be freed leaves that bufnum reserved for the generation', async () => {
    const { rack, port } = sampling()
    await playable(rack)
    port.answer = async (msg) => {
      throw new Error(`${msg.address} ${msg.args[0]}: no /done within 60000ms`)
    }
    await expect(rack.loadSample(await fixture('tone.wav'))).rejects.toThrow(/no \/done/)
    port.answer = async (msg) => port.scsynth(msg)
    expect((await rack.loadSample(await fixture('other.wav', 330))).bufnum).toBe(258)
  })

  it('runs loads one at a time, in the order they were asked for', async () => {
    const { rack, port } = sampling()
    await playable(rack)
    const [a, b] = await Promise.all([fixture('a.wav', 220), fixture('b.wav', 330)])
    let release: (() => void) | null = null
    port.answer = (msg) =>
      msg.address === '/b_allocReadChannel' && release === null
        ? new Promise<void>((resolve) => {
            release = () => {
              port.scsynth(msg)
              resolve()
            }
          })
        : Promise.resolve(port.scsynth(msg))
    const loads = () => port.log().filter((line) => line.startsWith('/b_allocReadChannel'))
    const first = rack.loadSample(a)
    const second = rack.loadSample(b)
    await vi.waitFor(() => expect(release).not.toBeNull())
    // While the first is in scsynth, the second has sent nothing.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(loads()).toHaveLength(2)
    ;(release as unknown as () => void)()
    const results = await Promise.all([first, second])
    expect(results.map((r) => r.name)).toEqual(['a.wav', 'b.wav'])
    expect(rack.snapshot().samples.sampler?.name).toBe('b.wav')
    expect(loads()).toHaveLength(3)
  })

  it('rejects a load cut short by the generation ending, and keeps nothing of it', async () => {
    const store = EngineStore.inMemory()
    const { rack, port } = sampling({ store })
    await playable(rack)
    let release!: () => void
    port.answer = (msg) =>
      new Promise<void>((resolve) => {
        release = () => {
          port.scsynth(msg)
          resolve()
        }
      })
    const loading = rack.loadSample(await fixture('tone.wav'))
    await vi.waitFor(() => expect(release).toBeDefined())
    port.setState('crashed')
    release()
    await expect(loading).rejects.toThrow(/generation ended/)
    expect(store.samplePath('sampler')).toBeNull()
  })

  it('rejects while SC is off, on an engine that plays no samples, and on a relative path', async () => {
    const rack = new EngineRack({ installers: [] })
    racks.push(rack)
    await expect(rack.loadSample('/tmp/a.wav', 'sampler')).rejects.toThrow(/not running/)
    await expect(rack.loadSample('/tmp/a.wav', 'fm')).rejects.toThrow(/does not play samples/)
    const { rack: live } = sampling()
    await playable(live)
    await expect(live.loadSample('tone.wav')).rejects.toThrow(/must be absolute/)
  })

  it('an engine whose SynthDef is not installed gets no sample (here granular, left out)', async () => {
    const { rack, port } = sampling()
    await playable(rack)
    expect(rack.snapshot().unavailable.granular).toMatch(/usyn-granular is not installed/)
    await expect(rack.loadSample(await fixture('tone.wav'), 'granular')).rejects.toThrow(
      /usyn-granular is not installed/,
    )
    expect(port.log()).toEqual(['/b_allocReadChannel 256'])
  })

  it('voices spawn into the sampler group with the loaded buffer', async () => {
    const { rack, port } = sampling()
    await playable(rack)
    rack.noteOn(57, 100, 'kbd')
    expect(port.spawns.at(-1)).toMatchObject({
      def: 'usyn-sampler',
      target: engineGroupId('sampler'),
      params: { buf: 256, root: 60, freq: 220 },
    })
  })
})

describe('which voices hold a retired buffer (#19)', () => {
  const START_TIMEOUT_MS = 60

  it('a voice that never started (its /s_new failed: no /n_go) stops holding the old buffer after the bound', async () => {
    const { rack, port } = sampling({ samples: { voiceStartTimeoutMs: START_TIMEOUT_MS } })
    await playable(rack)
    const path = await fixture('tone.wav')
    // The bound runs on fake time (#33 review, L2): however long the copy and
    // the load take on a real disk, it expires only when the test says so.
    const realSetTimeout = globalThis.setTimeout
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      rack.noteOn(60, 100, 'kbd') // scsynth /fails it: no /n_go, no /n_end
      await new Promise((resolve) => realSetTimeout(resolve, START_TIMEOUT_MS + 40)) // a slow disk
      await rack.loadSample(path)
      expect(port.log()).not.toContain('/b_free 256')
      await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS - 1)
      expect(port.log()).not.toContain('/b_free 256')
      await vi.advanceTimersByTimeAsync(1)
    } finally {
      vi.useRealTimers()
    }
    await vi.waitFor(() => expect(port.log()).toContain('/b_free 256'))
  })

  it('a voice scsynth started (/n_go) holds it until its /n_end, however long that is', async () => {
    const { rack, port } = sampling({ samples: { voiceStartTimeoutMs: START_TIMEOUT_MS } })
    await playable(rack)
    const held = rack.noteOn(60, 100, 'kbd') as number
    port.startNode(held)
    await rack.loadSample(await fixture('tone.wav'))
    await new Promise((resolve) => setTimeout(resolve, START_TIMEOUT_MS * 4))
    expect(port.log()).not.toContain('/b_free 256')
    port.endNode(held)
    await vi.waitFor(() => expect(port.log()).toContain('/b_free 256'))
  })

  it('a voice still waiting for its /n_go when the sample changes counts as a reader', async () => {
    const { rack, port } = sampling({ samples: { voiceStartTimeoutMs: 10_000 } })
    await playable(rack)
    const pending = rack.noteOn(60, 100, 'kbd') as number
    await rack.loadSample(await fixture('tone.wav'))
    port.startNode(pending) // its /n_go arrives after the swap
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(port.log()).not.toContain('/b_free 256')
    port.endNode(pending)
    await vi.waitFor(() => expect(port.log()).toContain('/b_free 256'))
  })
})

describe('leaving a session whose scsynth still runs (#19)', () => {
  it('detach /b_free’s every sample buffer the rack holds — the current one and a retired one still read', async () => {
    const { rack, port } = sampling()
    await playable(rack)
    rack.noteOn(60, 100, 'kbd') // keeps 256 retired, not freed, after the next load
    await rack.loadSample(await fixture('tone.wav'))
    expect(port.log()).not.toContain('/b_free 256')
    rack.detach()
    await vi.waitFor(() =>
      expect(port.log()).toEqual(expect.arrayContaining(['/b_free 256', '/b_free 257'])),
    )
    expect(port.held.size).toBe(0)
  })

  it('a new rack on the same running scsynth never takes a bufnum whose /b_free is unconfirmed', async () => {
    const { rack, port } = sampling()
    await playable(rack)
    port.answer = async (msg) => {
      if (msg.address === '/b_free') throw new Error('/b_free timed out')
      port.scsynth(msg)
    }
    rack.dispose()
    await vi.waitFor(() => expect(port.log()).toContain('/b_free 256'))
    const next = sampling({}, port)
    await playable(next.rack)
    expect(port.log().at(-1)).toBe('/b_allocReadChannel 257')
    expect(next.rack.snapshot().samples.sampler?.bufnum).toBe(257)
  })

  it('once scsynth confirms the frees, their bufnums are free again: the next rack loads at 256', async () => {
    const { rack, port } = sampling()
    await playable(rack)
    rack.dispose()
    await vi.waitFor(() => expect(port.log()).toContain('/b_free 256'))
    await new Promise((resolve) => setImmediate(resolve))
    const next = sampling({}, port)
    await playable(next.rack)
    expect(next.rack.snapshot().samples.sampler?.bufnum).toBe(256)
  })

  it('a detach after scsynth went away frees nothing (its buffers died with it)', async () => {
    const { rack, port } = sampling()
    await playable(rack)
    port.setState('crashed')
    rack.detach()
    await new Promise((resolve) => setImmediate(resolve))
    expect(port.log()).not.toContain('/b_free 256')
  })
})

describe('the sampler and granular side by side', () => {
  /** Both sample engines' defs: each gets its own buffer every generation. */
  function both(opts: EngineRackOptions = {}) {
    return sampling({ synthDefs: ['usyn-sampler', 'usyn-granular'], ...opts })
  }

  async function bothPlayable(rack: EngineRack): Promise<void> {
    await vi.waitFor(() => {
      expect(rack.snapshot().unavailable.sampler).toBeUndefined()
      expect(rack.snapshot().unavailable.granular).toBeUndefined()
    })
  }

  it('a boot long after the last one reuses every engine’s copy: no reap runs mid-boot (#31)', async () => {
    const store = EngineStore.inMemory()
    const { rack, port } = both({ store })
    await bothPlayable(rack)
    await rack.loadSample(await fixture('grains.wav', 330), 'granular')
    const samples = join(audioDir, SAMPLES_DIR)
    // Let the post-load reap finish before aging the copies.
    await new Promise((resolve) => setTimeout(resolve, 50))
    const inodes = new Map<string, number>()
    const old = new Date(Date.now() - REAP_GRACE_MS - 60_000)
    for (const name of await readdir(samples)) {
      await utimes(join(samples, name), old, old)
      inodes.set(name, (await stat(join(samples, name))).ino)
    }
    expect(inodes.size).toBe(2) // the default's copy and grains.wav's

    port.setState('crashed')
    port.setState('ready')
    await bothPlayable(rack)
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(rack.snapshot().samples.granular).toMatchObject({ name: 'grains.wav' })
    for (const [name, ino] of inodes) {
      expect((await stat(join(samples, name))).ino).toBe(ino)
    }
  })

  it('each loads the default sample into a bufnum of its own', async () => {
    const { rack, port } = both()
    await bothPlayable(rack)
    const { samples } = rack.snapshot()
    expect(samples.sampler).toMatchObject({ name: 'a11wlk01.wav', isDefault: true, bufnum: 256 })
    expect(samples.granular).toMatchObject({ name: 'a11wlk01.wav', isDefault: true, bufnum: 257 })
    expect(port.log()).toEqual(['/b_allocReadChannel 256', '/b_allocReadChannel 257'])
  })

  it('granular voices spawn into the granular group with its buffer and root', async () => {
    const { rack, port } = both()
    await bothPlayable(rack)
    rack.select('granular')
    rack.setParams({ root: 57, density: 55 })
    expect(rack.noteOn(69, 100, 'kbd')).not.toBeNull()
    expect(port.spawns.at(-1)).toMatchObject({
      def: 'usyn-granular',
      target: engineGroupId('granular'),
      params: { buf: 257, root: 57, density: 55, freq: 440 },
    })
  })

  it('a granular load swaps only granular’s buffer, and the store remembers it per engine', async () => {
    const store = EngineStore.inMemory()
    const { rack, port } = both({ store })
    await bothPlayable(rack)
    const path = await fixture('texture.wav')

    const loaded = await rack.loadSample(path, 'granular')

    expect(loaded).toMatchObject({ name: 'texture.wav', bufnum: 258 })
    await vi.waitFor(() => expect(port.log().at(-1)).toBe('/b_free 257'))
    expect(port.log()).not.toContain('/b_free 256')
    expect(rack.snapshot().samples.sampler).toMatchObject({ bufnum: 256, isDefault: true })
    expect(store.samplePath('granular')).toBe(path)
    expect(store.samplePath('sampler')).toBeNull()
    rack.noteOn(60, 100, 'kbd') // the sampler is still the active engine
    expect(port.spawns.at(-1)).toMatchObject({ def: 'usyn-sampler', params: { buf: 256 } })
  })
})

describe('sampler presets that carry a sample', () => {
  it('loading one loads its sample; a failing one keeps the playing sample and rejects', async () => {
    const store = EngineStore.inMemory()
    const { rack } = sampling({ store })
    await playable(rack)
    const path = await fixture('voice.wav')
    await rack.loadSample(path)
    await rack.execute({ op: 'presets', action: 'save', name: 'My Voice', engine: 'sampler' })
    await rack.loadSample(await fixture('other.wav', 330))

    await rack.execute({ op: 'presets', action: 'load', name: 'My Voice', engine: 'sampler' })
    expect(rack.snapshot().samples.sampler).toMatchObject({ name: 'voice.wav', path })
    expect(rack.snapshot().presets.sampler).toMatchObject({ name: 'My Voice', dirty: false })

    await rack.loadSample(await fixture('third.wav', 440))
    await rm(path)
    await expect(
      rack.execute({ op: 'presets', action: 'load', name: 'My Voice', engine: 'sampler' }),
    ).rejects.toThrow(/preset 'My Voice' loaded, but not its sample: .*ENOENT/)
    expect(rack.snapshot().samples.sampler?.name).toBe('third.wav')
    expect(store.samplePath('sampler')).toBe(join(dir, 'third.wav'))
    expect(rack.snapshot().presets.sampler).toMatchObject({ name: 'My Voice', dirty: true })
  })
})

describe('back to the default sample, the remembered sample, and the copies (#31)', () => {
  it('loadSample with path null plays the default again in a new buffer, and the store forgets the path', async () => {
    const store = EngineStore.inMemory()
    const { rack, port } = sampling({ store })
    await playable(rack)
    await rack.loadSample(await fixture('tone.wav'))
    expect(store.samplePath('sampler')).not.toBeNull()

    const { sample, state } = await rack.execute({ op: 'loadSample', path: null })

    expect(sample).toMatchObject({ name: 'a11wlk01.wav', isDefault: true })
    expect(sample?.bufnum).not.toBe(257) // a fresh buffer, never the playing one reloaded
    expect(state.samples.sampler?.isDefault).toBe(true)
    expect(state.storedSamples.sampler).toEqual({ path: null, name: 'a11wlk01.wav' })
    expect(store.samplePath('sampler')).toBeNull()
    await vi.waitFor(() => expect(port.log()).toContain('/b_free 257'))
  })

  it('with SC off, back to the default only changes what the store remembers; the next boot plays it', async () => {
    const store = EngineStore.inMemory()
    store.setSamplePath('sampler', await fixture('tone.wav'))
    const rack = new EngineRack({
      installers: [],
      synthDefs: ['usyn-sampler'],
      nodeIds: new MonotonicAllocator(1000, 9999),
      store,
    })
    racks.push(rack)

    const { sample, state } = await rack.execute({
      op: 'loadSample',
      path: null,
      engine: 'sampler',
    })

    expect(sample).toBeUndefined()
    expect(store.samplePath('sampler')).toBeNull()
    expect(state.storedSamples.sampler).toEqual({ path: null, name: 'a11wlk01.wav' })
    rack.attach(new SamplePort(audioDir, resourceDir))
    await playable(rack)
    expect(rack.snapshot().samples.sampler).toMatchObject({ isDefault: true })
    // A real path still needs SC: it can't be loaded while SC is off.
    const off = new EngineRack({ installers: [] })
    racks.push(off)
    await expect(off.loadSample(join(dir, 'tone.wav'), 'sampler')).rejects.toThrow(/not running/)
  })

  it('names each sample engine’s remembered sample in the state, with SC off too', async () => {
    const store = EngineStore.inMemory()
    const path = await fixture('My Tone.wav')
    store.setSamplePath('granular', path)
    const rack = new EngineRack({ installers: [], store })
    racks.push(rack)

    expect(rack.snapshot().samples).toEqual({})
    expect(rack.snapshot().storedSamples).toEqual({
      sampler: { path: null, name: 'a11wlk01.wav' },
      granular: { path, name: 'My Tone.wav' },
    })
  })

  it('after a load, copies nothing plays and nobody touched for the grace window are reaped', async () => {
    const samples = join(audioDir, SAMPLES_DIR)
    await mkdir(samples, { recursive: true })
    const stale = `${'d'.repeat(64)}.wav`
    const young = `${'e'.repeat(64)}.wav`
    await writeFile(join(samples, stale), 'old copy')
    await writeFile(join(samples, young), 'another session is loading this')
    const old = new Date(Date.now() - REAP_GRACE_MS - 60_000)
    await utimes(join(samples, stale), old, old)
    const { rack } = sampling()
    await playable(rack)
    await rack.loadSample(await fixture('tone.wav'))

    await vi.waitFor(async () => expect(await readdir(samples)).not.toContain(stale))
    const left = await readdir(samples)
    expect(left).toContain(young)
    // Both copies this session just used stay: the playing one, and the default's (fresh).
    expect(left).toHaveLength(3)
  })

  it('a new generation reuses the remembered sample’s copy instead of copying it again', async () => {
    const store = EngineStore.inMemory()
    const { rack, port } = sampling({ store })
    await playable(rack)
    await rack.loadSample(await fixture('tone.wav'))
    const samples = join(audioDir, SAMPLES_DIR)
    const inodes = new Map<string, number>()
    for (const name of await readdir(samples)) {
      inodes.set(name, (await stat(join(samples, name))).ino)
    }
    expect(inodes.size).toBe(2)

    port.setState('crashed')
    port.setState('ready')
    await playable(rack)

    expect(rack.snapshot().samples.sampler).toMatchObject({ name: 'tone.wav' })
    for (const [name, ino] of inodes) {
      expect((await stat(join(samples, name))).ino).toBe(ino)
    }
  })
})
