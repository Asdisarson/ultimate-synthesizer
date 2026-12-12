import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ARP_START_LEAD_MS,
  type AudioOutput,
  BenchPatchFiles,
  BufnumAllocator,
  type ClockTimers,
  createEffectNodeIdAllocator,
  createSessionBuses,
  EngineStore,
  engineGroupId,
  ntpTimetag,
  type OscMessage,
  PerformanceClock,
  RACK_EVENT_WINDOW_MS,
  type RackPort,
  RELEASE_GATE,
  SCOPE_FRAMES,
  SCOPE_TAP_BUS_DEF,
  SCOPE_TAP_DEF,
  SCOPE_TAP_NODE,
  ScDeviceError,
  ScSession,
  type ScSessionEvents,
  type SessionState,
  STRIPS_GROUP,
  type SynthDefFailure,
  sineWav,
  stripNodeIds,
  TypedEmitter,
} from '@usyn/sc-core'
import {
  DEFAULT_MASTER_SECTION,
  DEFAULT_MODULATION,
  DEFAULT_PERFORMANCE,
  defaultMixState,
  defaultParams,
  EMPTY_STEP,
  ENGINE_IDS,
  emptyPattern,
  getEngine,
  presetParams,
  withStep,
} from '@usyn/sc-core/engines'
import { appStateSchema } from '@usyn/sc-core/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { IpcEvent } from '../shared/ipc-contract.js'
import {
  type CreateSession,
  type DeviceTimers,
  type HostSession,
  InstrumentHost,
} from './instrument-host.js'

/** Stands in for ScSession: same events, same lifecycle (a failed boot disposes before rejecting). */
/**
 * #33 review, L5 (checked by `npm run typecheck`, which covers the app's tests):
 * every port must hand the rack its scsynth's bufnums. An optional field let a
 * port fall back to a per-rack allocator, which can take a buffer another rack
 * left occupied on the same scsynth.
 */
type BufnumsRequired = Omit<RackPort, 'bufnums'> extends RackPort ? 'optional' : 'required'
const bufnumsRequired: BufnumsRequired = 'required'
void bufnumsRequired
/** Likewise its buses (#87): a voice's `out` must be the bus its scsynth's channel strip reads. */
type BusesRequired = Omit<RackPort, 'buses'> extends RackPort ? 'optional' : 'required'
const busesRequired: BusesRequired = 'required'
void busesRequired

type MockPort = { sNew: ReturnType<typeof vi.fn>; nSet: ReturnType<typeof vi.fn> }
/** The voices' `/s_new` calls: the returns' (#91) and the Bench's (#233), spawned on every tree, are not them. */
const EFFECT_DEF = /^usyn-(return-|bench-|lfo$|follower$|macro$|assign$)/
const voiceSpawns = (session: MockPort) =>
  session.sNew.mock.calls.filter(([def]) => !EFFECT_DEF.test(String(def)))
const returnNodeIds = (session: MockPort) =>
  new Set(
    session.sNew.mock.calls
      .filter(([def]) => EFFECT_DEF.test(String(def)))
      .map((call) => call[1] as number),
  )
/** The voices' `/n_set` calls: not the strips' (#88) nor the returns' (#91). */
const voiceSets = (session: MockPort) => {
  const returns = returnNodeIds(session)
  return session.nSet.mock.calls.filter(
    ([id]) => !returns.has(id as number) && !stripNodeIds().includes(id as number),
  )
}
/** When the voice `nodeId` got its release, in the mock's call order. */
const releaseOrder = (session: MockPort, nodeId: unknown) => {
  const index = session.nSet.mock.calls.findIndex(
    ([id, params]) => id === nodeId && (params as { gate?: number })?.gate === RELEASE_GATE,
  )
  return session.nSet.mock.invocationCallOrder[index] ?? Number.POSITIVE_INFINITY
}

class FakeSession extends TypedEmitter<ScSessionEvents> implements HostSession {
  state: SessionState = 'idle'
  scsynthPort = 57117
  lastStatus = () => null
  eval = vi.fn(async () => ({ ok: true as const, result: '', durationMs: 0 }))
  stopAll = vi.fn(async () => {})
  setMasterVolume = vi.fn()
  setMasterSection = vi.fn()
  record = vi.fn(async () => ({ path: '/tmp/r.wav', seconds: 1, analysis: {} }) as never)
  dispose = vi.fn(async () => this.setState('disposed'))
  synthDefFailures: readonly SynthDefFailure[] = []
  /** This session's scsynth bufnums (one session, one scsynth). */
  readonly bufnums = new BufnumAllocator()
  /** Its buses, as ScSession lays them out for a stereo scsynth. */
  readonly buses = createSessionBuses(2)
  readonly effectNodeIds = createEffectNodeIdAllocator()
  async synthsIn(): Promise<readonly { node: number; def: string }[]> {
    return []
  }
  /**
   * The rack's fast path to scsynth; like ScSession, it throws unless ready.
   * scsynth answers each `/s_new` with its `/n_go` (the scope tap polls from then).
   */
  sNew = vi.fn(
    (_def: string, id: number, _action: number, _target: number, _p?: Record<string, number>) => {
      this.#assertReady()
      queueMicrotask(() => this.emit('nodeGo', id))
    },
  )
  nSet = vi.fn((_nodeId: number, _params: Record<string, number>) => this.#assertReady())
  nFree = vi.fn((_nodeId: number) => this.#assertReady())
  sendBundle = vi.fn((_timetag: bigint, _messages: readonly OscMessage[]) => {
    this.#assertReady()
    return 1
  })
  masterNodeId: number | null = 4242
  /** The scope tap's ring reads: answered at once with this ring (newest index last). */
  ring: Float32Array | null = null
  bufferGetn = vi.fn(async (_bufnum: number, _start: number, count: number) => {
    this.#assertReady()
    if (!this.ring || this.ring.length !== count) throw new Error('no /b_setn')
    return this.ring
  })
  /** Every buffer command the rack sent (the wavetable install), in order. */
  readonly buffers: OscMessage[] = []
  /** Like ScSession: settles as on an instant `/done`, and rejects unless ready. */
  bufferCommand = vi.fn(async (msg: OscMessage, _timeoutMs?: number) => {
    this.#assertReady()
    this.buffers.push(msg)
  })
  /** Where the sampler copies samples, and the default sample's home (none: no sampler). */
  audioDir = '/nonexistent/usyn-audio'
  resourceDir: string | null = null
  /** Frames every loaded buffer reports. */
  loadedFrames = 0
  bufferInfo = vi.fn(async (bufnum: number) => {
    this.#assertReady()
    return { bufnum, frames: this.loadedFrames, channels: 1, sampleRate: 44_100 }
  })

  #assertReady(): void {
    if (this.state !== 'ready') throw new Error(`session is ${this.state}, not ready`)
  }

  post(line: string): void {
    this.emit('post', line)
  }

  /** The session's audioDevice event (#65): a stall, a rate change, a degraded boot. */
  audioDevice(event: Parameters<ScSessionEvents['audioDevice']>[0]): void {
    this.emit('audioDevice', event)
  }

  setState(state: SessionState): void {
    this.state = state
    this.emit('state', state)
  }
}

/** A createSession factory whose boot the test finishes by hand. */
function controlledBoot() {
  const session = new FakeSession()
  let finish!: (outcome: Error | null) => void
  let attached!: () => void
  const wasAttached = new Promise<void>((resolve) => {
    attached = resolve
  })
  const createSession = (attach: (session: HostSession) => void) => {
    attach(session)
    attached()
    session.setState('booting')
    return new Promise<HostSession>((resolve, reject) => {
      finish = (err) => {
        if (err) {
          void session.dispose().then(() => reject(err))
        } else {
          session.setState('ready')
          resolve(session)
        }
      }
    })
  }
  return {
    session,
    createSession,
    attached: wasAttached,
    succeed: () => finish(null),
    fail: (err: Error) => finish(err),
  }
}

/** A createSession factory whose boot never settles — SC stalled, as up to bootTimeoutMs (90 s). */
function hangingBoot() {
  const session = new FakeSession()
  let attached!: () => void
  const wasAttached = new Promise<void>((resolve) => {
    attached = resolve
  })
  const createSession = (attach: (session: HostSession) => void) => {
    attach(session)
    attached()
    session.setState('booting')
    return new Promise<HostSession>(() => {})
  }
  return { session, createSession, attached: wasAttached }
}

/** 'settled' if `promise` settles within `ms`, else 'stalled' — so a hang fails as a hang. */
function settlesWithin(promise: Promise<unknown>, ms = 1_000): Promise<'settled' | 'stalled'> {
  return Promise.race([
    promise.then(
      () => 'settled' as const,
      () => 'settled' as const,
    ),
    new Promise<'stalled'>((resolve) => setTimeout(() => resolve('stalled'), ms)),
  ])
}

/**
 * The host's events, but the clock's: its beat events tick on real time (every
 * 500 ms at 120 BPM), and these tests count everything else. The clock's own
 * events are checked in 'InstrumentHost clock', on a hand-driven clock.
 */
function recordEvents(host: InstrumentHost): IpcEvent[] {
  const events: IpcEvent[] = []
  host.on('event', (event) => {
    if (event.kind !== 'clock') events.push(event)
  })
  return events
}

function lastSessionState(events: IpcEvent[]): string | undefined {
  return events.filter((e) => e.kind === 'state').at(-1)?.state.sessionState
}

describe('InstrumentHost boot output', () => {
  it('forwards posts emitted before the boot resolves, while reporting booting', async () => {
    const boot = controlledBoot()
    const host = new InstrumentHost({ createSession: boot.createSession })
    const events = recordEvents(host)

    const booted = host.boot()
    await boot.attached
    boot.session.post('compiling class library...')

    expect(events).toContainEqual({ kind: 'post', line: 'compiling class library...' })
    expect(host.postLog(10)).toEqual(['compiling class library...'])
    expect(host.getState().sessionState).toBe('booting')
    expect(lastSessionState(events)).toBe('booting')

    boot.succeed()
    expect((await booted).sessionState).toBe('ready')
    expect(lastSessionState(events)).toBe('ready')
  })

  it('keeps a failed boot visible: its output, the failure line, and state back to off', async () => {
    const boot = controlledBoot()
    const host = new InstrumentHost({ createSession: boot.createSession })
    const events = recordEvents(host)

    const booted = host.boot()
    await boot.attached
    boot.session.post('ERROR: Primitive failed')
    boot.fail(new Error('sclang exited (code 1) during boot.\nRecent output:\nERROR: Primitive'))

    await expect(booted).rejects.toThrow('sclang exited (code 1) during boot')
    const log = host.postLog(10)
    expect(log[0]).toBe('ERROR: Primitive failed')
    expect(log.at(-1)).toMatch(/boot failed: sclang exited \(code 1\) during boot/)
    expect(events).toContainEqual({ kind: 'post', line: log.at(-1) })
    expect(host.getState().sessionState).toBe('off')
    expect(lastSessionState(events)).toBe('off')
  })

  it('reports booting, then the failure line and off, when the factory throws before attach', async () => {
    // e.g. findSclang throwing inside ScSession.create: no session ever exists to emit state
    const host = new InstrumentHost({
      createSession: async () => {
        throw new Error('sclang not found. Tried: /nowhere/sclang.\nInstall SuperCollider')
      },
    })
    const events = recordEvents(host)

    await expect(host.boot()).rejects.toThrow('sclang not found')
    const states = events.flatMap((e) => (e.kind === 'state' ? [e.state.sessionState] : []))
    expect(states[0]).toBe('booting')
    expect(states.at(-1)).toBe('off')
    expect(host.postLog(10)).toEqual([
      '[usyn] boot failed: sclang not found. Tried: /nowhere/sclang.',
    ])
    expect(host.getState().sessionState).toBe('off')
  })

  it("keeps a failed boot's output when the next boot starts posting", async () => {
    const first = controlledBoot()
    const second = controlledBoot()
    const createSession = vi
      .fn()
      .mockImplementationOnce(first.createSession)
      .mockImplementationOnce(second.createSession)
    const host = new InstrumentHost({ createSession })

    const failed = host.boot()
    await first.attached
    first.session.post('first attempt')
    first.fail(new Error('boom'))
    await expect(failed).rejects.toThrow('boom')

    const retried = host.boot()
    await second.attached
    second.session.post('second attempt')
    second.succeed()
    await retried

    const log = host.postLog(10)
    expect(log[0]).toBe('first attempt')
    expect(log.at(-1)).toBe('second attempt')
  })

  it('keeps a real failed boot (a non-sclang executable, as with a bad USYN_SCLANG) visible', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'usyn-host-'))
    try {
      // Exists, so findSclang takes it — a missing path would fall through to the real sclang.
      const fakeSclang = join(dir, 'not-sclang')
      await writeFile(fakeSclang, '#!/bin/sh\necho "not-sclang: hello"\nexit 3\n', 'utf8')
      await chmod(fakeSclang, 0o755)
      const host = new InstrumentHost({
        createSession: (attach) =>
          ScSession.create(
            {
              sclangPath: fakeSclang,
              runDir: join(dir, 'run'),
              audioDir: join(dir, 'audio'),
              bootTimeoutMs: 10_000,
            },
            attach,
          ),
      })

      await expect(host.boot()).rejects.toThrow(/sclang exited \(code 3\) during boot/)
      expect(host.postLog(10)).toEqual([
        'not-sclang: hello',
        '[usyn] boot failed: sclang exited (code 3) during boot.',
      ])
      expect(host.getState().sessionState).toBe('off')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('names why a non-executable USYN_SCLANG could not start, not "code null"', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'usyn-host-'))
    try {
      // Exists, so findSclang takes it — a missing path would fall through to the real sclang.
      const notExecutable = join(dir, 'sclang')
      await writeFile(notExecutable, '#!/bin/sh\nexit 0\n', 'utf8')
      await chmod(notExecutable, 0o644)
      vi.stubEnv('USYN_SCLANG', notExecutable)
      const host = new InstrumentHost({
        createSession: (attach) =>
          ScSession.create(
            {
              runDir: join(dir, 'run'),
              audioDir: join(dir, 'audio'),
              bootTimeoutMs: 10_000,
            },
            attach,
          ),
      })

      await expect(host.boot()).rejects.toThrow(`could not start sclang at ${notExecutable}`)
      expect(host.postLog(10)).toEqual([
        `[usyn] boot failed: could not start sclang at ${notExecutable}: permission denied (EACCES).`,
      ])
      expect(host.getState().sessionState).toBe('off')
    } finally {
      vi.unstubAllEnvs()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('InstrumentHost quit during boot', () => {
  it('dispose() aborts a boot that never finishes instead of waiting for it', async () => {
    const boot = hangingBoot()
    const host = new InstrumentHost({ createSession: boot.createSession })
    const booted = host.boot()
    await boot.attached

    expect(await settlesWithin(host.dispose())).toBe('settled')
    expect(boot.session.dispose).toHaveBeenCalledOnce()
    // The boot's own caller is released too, with nothing running.
    expect(await settlesWithin(booted)).toBe('settled')
    expect(host.getState().sessionState).toBe('off')
  })

  it('quit() aborts a boot in flight: off at once, no failure reported, and a new boot starts fresh', async () => {
    const stalled = hangingBoot()
    const fresh = controlledBoot()
    const createSession = vi
      .fn()
      .mockImplementationOnce(stalled.createSession)
      .mockImplementationOnce(fresh.createSession)
    const host = new InstrumentHost({ createSession })
    const events = recordEvents(host)
    const booted = host.boot()
    await stalled.attached

    const quit = host.quit()
    expect(await settlesWithin(quit)).toBe('settled')
    expect((await quit).sessionState).toBe('off')
    expect(lastSessionState(events)).toBe('off')
    expect(stalled.session.dispose).toHaveBeenCalledOnce()
    expect((await booted).sessionState).toBe('off')
    expect(host.postLog(10).some((line) => line.includes('boot failed'))).toBe(false)

    const rebooted = host.boot()
    await fresh.attached
    fresh.succeed()
    expect((await rebooted).sessionState).toBe('ready')
    expect(createSession).toHaveBeenCalledTimes(2)
  })

  it('disposes a session whose boot completes after quit() instead of installing it', async () => {
    const boot = controlledBoot()
    // Like a boot that reached ready just as the quit landed: disposing it doesn't fail the boot.
    boot.session.dispose.mockImplementation(async () => {})
    const host = new InstrumentHost({ createSession: boot.createSession })
    const booted = host.boot()
    await boot.attached

    await host.quit()
    boot.succeed()
    await booted

    expect(host.getState().sessionState).toBe('off')
    await vi.waitFor(() => expect(boot.session.dispose).toHaveBeenCalledTimes(2))
  })

  it('disposes a session that attaches only after the host was disposed', async () => {
    const late = new FakeSession()
    let attachLate!: () => void
    const host = new InstrumentHost({
      createSession: (attach) =>
        new Promise<HostSession>(() => {
          attachLate = () => attach(late)
        }),
    })
    void host.boot()

    await host.dispose()
    attachLate()

    expect(late.dispose).toHaveBeenCalledOnce()
    expect(host.getState().sessionState).toBe('off')
  })
})

describe('InstrumentHost session dirs', () => {
  it('boots its default session in the dirs it was given (a shared run dir would reap the other instance’s SC pids)', async () => {
    const boot = controlledBoot()
    const create = vi
      .spyOn(ScSession, 'create')
      .mockImplementation((_opts, attach) => boot.createSession(attach as never) as never)
    try {
      const host = new InstrumentHost({ runDir: '/tmp/h/run', audioDir: '/tmp/h/audio' })

      const booted = host.boot()
      await boot.attached
      boot.succeed()
      await booted

      expect(create).toHaveBeenCalledWith(
        // outputDevice null, never absent: the app never boots on USYN_TEST_AUDIO_DEVICE (#65).
        { runDir: '/tmp/h/run', audioDir: '/tmp/h/audio', outputDevice: null },
        expect.any(Function),
      )
      await host.dispose()
    } finally {
      create.mockRestore()
    }
  })
})

describe('InstrumentHost test audio device (#65, 65.7: hermetic smokes only)', () => {
  it('a default-mode boot goes to testAudioDevice; a pinned output is still the pin', async () => {
    const devices: (string | null)[] = []
    const create = vi.spyOn(ScSession, 'create').mockImplementation((opts) => {
      devices.push(opts?.outputDevice ?? null)
      return Promise.reject(new Error('no SC in a unit test'))
    })
    let pin: string | null = null
    try {
      const host = new InstrumentHost({
        runDir: '/tmp/h/run',
        audioDir: '/tmp/h/audio',
        audioOutput: () => pin,
        testAudioDevice: 'BlackHole 16ch',
      })
      await host.boot().catch(() => {})
      pin = 'Usyn Smoke Speakers'
      await host.boot().catch(() => {})
      expect(devices).toEqual(['BlackHole 16ch', 'Usyn Smoke Speakers'])
      await host.dispose()
    } finally {
      create.mockRestore()
    }
  })
})

describe('InstrumentHost engine store', () => {
  it('the snapshot carries the storage notice it was given — the window shows it (#41)', async () => {
    const storage = { kind: 'readOnly', detail: 'presets.json could not be read' } as const
    const host = new InstrumentHost({ createSession: hangingBoot().createSession, storage })
    expect(host.snapshot(0).storage).toEqual(storage)
    await host.dispose()
    const saving = new InstrumentHost({ createSession: hangingBoot().createSession })
    expect(saving.snapshot(0).storage).toBeNull()
    await saving.dispose()
  })

  it('a save that fails after launch goes out as a storage event, once, and stays in the snapshot (#41)', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events: unknown[] = []
    host.on('event', (event) => events.push(event))
    const notice = { kind: 'unsaved', detail: 'A save failed (EACCES)' } as const
    host.storageFailed(notice)
    host.storageFailed({ kind: 'unsaved', detail: 'a later one' })
    expect(events).toEqual([{ kind: 'storage', storage: notice }])
    expect(host.snapshot(0).storage).toEqual(notice)
    await host.dispose()
  })

  it('a save that lands after a failure takes the notice down: a storage event with none (#41 review)', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events: unknown[] = []
    host.on('event', (event) => events.push(event))
    host.storageSaved() // nothing failed: nothing to say
    host.storageFailed({ kind: 'unsaved', detail: 'A save failed' })
    host.storageSaved()
    host.storageSaved()
    expect(events).toEqual([
      { kind: 'storage', storage: { kind: 'unsaved', detail: 'A save failed' } },
      { kind: 'storage', storage: null },
    ])
    expect(host.snapshot(0).storage).toBeNull()
    await host.dispose()
  })

  it('a file set aside at launch: a failed save shows over it, and once one lands the set-aside notice is back (#41 review)', async () => {
    const storage = { kind: 'setAside', detail: 'presets.json was corrupt' } as const
    const host = new InstrumentHost({ createSession: hangingBoot().createSession, storage })
    const events: unknown[] = []
    host.on('event', (event) => events.push(event))
    const failed = { kind: 'unsaved', detail: 'A save failed' } as const
    host.storageFailed(failed)
    expect(host.snapshot(0).storage).toEqual(failed)
    host.storageSaved()
    expect(events).toEqual([
      { kind: 'storage', storage: failed },
      { kind: 'storage', storage },
    ])
    expect(host.snapshot(0).storage).toEqual(storage)
    await host.dispose()
  })

  it('a failed save never replaces the reason the window already shows (in memory, read-only)', async () => {
    const storage = { kind: 'memory', detail: 'could not open' } as const
    const host = new InstrumentHost({ createSession: hangingBoot().createSession, storage })
    const events: unknown[] = []
    host.on('event', (event) => events.push(event))
    host.storageFailed({ kind: 'unsaved', detail: 'A save failed' })
    expect(events).toEqual([])
    expect(host.snapshot(0).storage).toEqual(storage)
    await host.dispose()
  })

  it('a flush that fails at dispose is not tried again: the quit waits on the disk once, not twice (#41 review)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'usyn-host-flush-'))
    try {
      const store = await EngineStore.open(dir, { debounceMs: 60_000, onError: () => {} })
      const host = new InstrumentHost({ createSession: hangingBoot().createSession, store })
      await host.engine({ op: 'setParams', engine: 'fm', params: { index: 3 } }, 'ui')
      await chmod(dir, 0o555) // nothing can be written there now
      const flush = vi.spyOn(store, 'flush')
      await expect(host.dispose()).rejects.toThrow(/EACCES|permission/i)
      expect(flush).toHaveBeenCalledTimes(1)
    } finally {
      await chmod(dir, 0o755)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('plays from the store it was given and, on dispose, flushes it: a save and the last knobs survive a new host', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'usyn-host-store-'))
    try {
      // A minute's debounce: only dispose's flush can have written the files.
      const opts = { debounceMs: 60_000, onError: () => {} }
      const first = new InstrumentHost({
        createSession: hangingBoot().createSession,
        store: await EngineStore.open(dir, opts),
      })
      await first.engine({ op: 'select', engine: 'fm' }, 'ui')
      await first.engine({ op: 'setParams', params: { index: 4 } }, 'ui')
      await first.engine({ op: 'presets', action: 'save', name: 'Mine' }, 'ui')
      await first.engine({ op: 'setParams', params: { index: 6 } }, 'ui')
      await first.dispose()

      const second = new InstrumentHost({
        createSession: hangingBoot().createSession,
        store: await EngineStore.open(dir, opts),
      })
      const { engine } = second.snapshot(0)
      expect(engine.activeEngine).toBe('fm')
      expect(engine.params.fm.index).toBe(6)
      expect(engine.userPresets.fm).toEqual(['Mine'])
      expect(engine.presets.fm).toEqual({ name: 'Mine', factory: false, dirty: true })
      await second.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("a soft pedal through the host's engine command plays the next MIDI note softer (#169)", async () => {
    const boot = controlledBoot()
    const host = new InstrumentHost({ createSession: boot.createSession })
    const booted = host.boot()
    await boot.attached
    boot.succeed()
    await booted
    const ampOf = (index: number) =>
      (voiceSpawns(boot.session)[index]?.[4] as Record<string, number> | undefined)?.amp
    await host.engine({ op: 'noteOn', note: 60, velocity: 60, source: 'midi:1' }, 'ui')
    await host.engine({ op: 'soft', on: true, source: 'midi' }, 'ui')
    await host.engine({ op: 'noteOn', note: 62, velocity: 100, source: 'midi:1' }, 'ui')
    await host.engine({ op: 'soft', on: false, source: 'midi' }, 'ui')
    await host.engine({ op: 'noteOn', note: 64, velocity: 100, source: 'midi:1' }, 'ui')
    // At the default depth 0.6, 100 plays as 60 did; pedal up, as 100 again.
    expect(ampOf(1)).toBe(ampOf(0))
    expect(ampOf(2)).toBeGreaterThan(ampOf(1) ?? 1)
    await host.dispose()
  })

  it('says once in the post log that it dropped the mappings on the sostenuto and soft pedals (#169)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'usyn-host-pedals-'))
    try {
      const target = { kind: 'macro', index: 0 }
      await writeFile(
        join(dir, 'state.json'),
        JSON.stringify({
          version: 1,
          mix: {
            midi: [
              { channel: 1, controller: 66, target },
              { channel: 1, controller: 67, target: { kind: 'macro', index: 1 } },
            ],
          },
        }),
        'utf8',
      )
      const opts = { debounceMs: 60_000, onError: () => {} }
      const host = new InstrumentHost({
        createSession: hangingBoot().createSession,
        store: await EngineStore.open(dir, opts),
      })
      const lines = host.postLog(100).filter((line) => line.includes('CC66'))
      expect(lines).toEqual([
        '[usyn] dropped 2 MIDI mappings on CC66/CC67: they are the sostenuto and soft pedals now, which can’t be learned',
      ])
      expect(host.snapshot(0).engine.midiLearn.mappings).toEqual([])
      await host.dispose()

      // A store that held none says nothing.
      const quiet = new InstrumentHost({
        createSession: hangingBoot().createSession,
        store: await EngineStore.open(dir, opts),
      })
      expect(quiet.postLog(100).some((line) => line.includes('CC66'))).toBe(false)
      await quiet.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('flushes the store even when stopping SC fails, so a quit never loses the last edits', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'usyn-host-store-'))
    try {
      const opts = { debounceMs: 60_000, onError: () => {} }
      const boot = hangingBoot()
      const first = new InstrumentHost({
        createSession: boot.createSession,
        store: await EngineStore.open(dir, opts),
      })
      void first.boot().catch(() => {})
      await boot.attached
      // The session's teardown fails (a socket close, a pids write, a lease release).
      boot.session.dispose.mockRejectedValue(new Error('udp close failed'))
      await first.engine({ op: 'select', engine: 'fm' }, 'ui')
      await first.engine({ op: 'setParams', params: { index: 6 } }, 'ui')
      await first.dispose().catch(() => {})

      const second = new InstrumentHost({
        createSession: hangingBoot().createSession,
        store: await EngineStore.open(dir, opts),
      })
      const { engine } = second.snapshot(0)
      expect(engine.activeEngine).toBe('fm')
      expect(engine.params.fm.index).toBe(6)
      await second.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('without a store it keeps engine state in memory (nothing on disk)', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    await host.engine({ op: 'presets', action: 'save', name: 'Ephemeral' }, 'ui')
    expect(host.snapshot(0).engine.userPresets.subtractive).toEqual(['Ephemeral'])
    await host.dispose()
  })
})

/** A host booted onto a ready FakeSession. */
async function readyHost() {
  const boot = controlledBoot()
  const host = new InstrumentHost({ createSession: boot.createSession })
  const booted = host.boot()
  await boot.attached
  boot.succeed()
  await booted
  return { host, session: boot.session }
}

const engineEvents = (events: IpcEvent[]) =>
  events.flatMap((e) => (e.kind === 'engine' ? [e.state] : []))
const voiceEvents = (events: IpcEvent[]) =>
  events.flatMap((e) => (e.kind === 'voices' ? [e.voices] : []))
const activeEngines = (events: IpcEvent[]) =>
  events.flatMap((e) => (e.kind === 'state' ? [e.state.activeEngine] : []))

describe('InstrumentHost performance state in the store (#57)', () => {
  it('the tempo, clock source and arp survive a new host; the clock starts at the stored tempo', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'usyn-host-perform-'))
    try {
      const opts = { debounceMs: 60_000, onError: () => {} }
      const first = new InstrumentHost({
        createSession: hangingBoot().createSession,
        store: await EngineStore.open(dir, opts),
      })
      first.setClock({ bpm: 87.5, source: 'midi' })
      first.setArp({ on: true, mode: 'downUp' })
      await first.dispose()

      const second = new InstrumentHost({
        createSession: hangingBoot().createSession,
        store: await EngineStore.open(dir, opts),
      })
      expect(second.snapshot(0).clock).toMatchObject({ bpm: 87.5, source: 'midi' })
      expect(second.setArp({})).toMatchObject({ on: true, mode: 'downUp' })
      await second.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('InstrumentHost master section in the store (#94)', () => {
  it('starts from the stored master section and writes every change; without a store it starts flat', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'usyn-host-master-'))
    try {
      const opts = { debounceMs: 60_000, onError: () => {} }
      const first = new InstrumentHost({
        createSession: hangingBoot().createSession,
        store: await EngineStore.open(dir, opts),
      })
      expect(first.masterSection).toEqual(DEFAULT_MASTER_SECTION)
      first.setMasterSection({ highDb: -6, compRatio: 4 })
      await first.dispose()

      const second = new InstrumentHost({
        createSession: hangingBoot().createSession,
        store: await EngineStore.open(dir, opts),
      })
      expect(second.masterSection).toEqual({ ...DEFAULT_MASTER_SECTION, highDb: -6, compRatio: 4 })
      await second.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
    const bare = new InstrumentHost({ createSession: hangingBoot().createSession })
    expect(bare.masterSection).toEqual(DEFAULT_MASTER_SECTION)
    await bare.dispose()
  })
})

describe('InstrumentHost engine commands', () => {
  it('reports the active engine in its state, in exactly the WS protocol shape', () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const state = host.getState()
    expect(state.activeEngine).toBe('subtractive')
    // strict(): a field the host adds that the protocol lacks fails too — no drift either way.
    expect(appStateSchema.strict().parse(state)).toEqual(state)
  })

  it('runs a command on the rack and mirrors it: an engine event and the new active engine', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)

    const result = await host.engine({ op: 'select', engine: 'fm' }, 'ui')

    expect(result.state.activeEngine).toBe('fm')
    expect(host.getState().activeEngine).toBe('fm')
    expect(engineEvents(events).at(-1)?.activeEngine).toBe('fm')
    expect(activeEngines(events).at(-1)).toBe('fm')
    expect(appStateSchema.strict().parse(host.getState())).toEqual(host.getState())
    await host.dispose()
  })

  it('emits a state event only when the active engine changes, not for every knob', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)

    await host.engine({ op: 'setParams', params: { cutoff: 500 } }, 'ui')
    await host.engine({ op: 'setParams', params: { cutoff: 600 } }, 'ui')
    await vi.waitFor(() => expect(engineEvents(events).at(-1)?.params.subtractive.cutoff).toBe(600))

    expect(activeEngines(events)).toEqual([])
    await host.dispose()
  })

  it('rejects a malformed command and changes nothing', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    await expect(host.engine({ op: 'select', engine: 'theremin' }, 'ui')).rejects.toThrow()
    await expect(host.engine({ op: 'panic' }, 'ui')).rejects.toThrow()
    await expect(host.engine({ op: 'setParams', params: { wobble: 1 } }, 'ui')).rejects.toThrow(
      /wobble/,
    )
    expect(host.getState().activeEngine).toBe('subtractive')
    await host.dispose()
  })

  it('keeps knobs turned while SC is off: the first note after the boot plays with them', async () => {
    const boot = controlledBoot()
    const host = new InstrumentHost({ createSession: boot.createSession })
    await host.engine({ op: 'setParams', params: { cutoff: 500 } }, 'ui')

    const booted = host.boot()
    await boot.attached
    boot.succeed()
    await booted
    await host.engine({ op: 'noteOn', note: 60, velocity: 80, source: 'typing' }, 'ui')

    expect(voiceSpawns(boot.session)).toHaveLength(1)
    const [def, , , target, params] = voiceSpawns(boot.session)[0] ?? []
    expect(def).toBe('usyn-subtractive')
    expect(target).toBe(engineGroupId('subtractive'))
    expect(params).toMatchObject({ cutoff: 500 })
    await host.dispose()
  })

  it('gives every new session the master volume it reports — the header fader never shows one level while SC plays another', async () => {
    const first = controlledBoot()
    let next = first
    const host = new InstrumentHost({ createSession: (attach) => next.createSession(attach) })
    host.setVolume(-30)
    const booted = host.boot()
    await first.attached
    expect(first.session.setMasterVolume).toHaveBeenCalledWith(-30)
    first.succeed()
    await booted

    host.setVolume(-90)
    await host.quit()
    next = controlledBoot()
    const again = host.boot()
    await next.attached
    expect(next.session.setMasterVolume).toHaveBeenCalledWith(-90)
    next.succeed()
    await again
    expect(host.getState().masterVolumeDb).toBe(-90)
    await host.dispose()
  })

  it('gives every ready session the whole master section, with any change made while it booted (#89, #95)', async () => {
    const first = controlledBoot()
    let next = first
    const host = new InstrumentHost({ createSession: (attach) => next.createSession(attach) })
    expect(host.setMasterSection({ highDb: -6 })).toMatchObject({ highDb: -6, lowDb: 0 })
    const booted = host.boot()
    await first.attached
    // A change during the boot: the section lands whole, with it, once the session is ready.
    host.setMasterSection({ compRatio: 4 })
    expect(first.session.setMasterSection).not.toHaveBeenCalled()
    first.succeed()
    await booted
    expect(first.session.setMasterSection).toHaveBeenCalledExactlyOnceWith({
      ...DEFAULT_MASTER_SECTION,
      highDb: -6,
      compRatio: 4,
    })
    host.setMasterSection({ compMakeupDb: 2 })
    expect(first.session.setMasterSection).toHaveBeenLastCalledWith({ compMakeupDb: 2 })

    await host.quit()
    next = controlledBoot()
    const again = host.boot()
    await next.attached
    next.succeed()
    await again
    expect(next.session.setMasterSection).toHaveBeenCalledExactlyOnceWith({
      ...DEFAULT_MASTER_SECTION,
      highDb: -6,
      compRatio: 4,
      compMakeupDb: 2,
    })
    expect(() => host.setMasterSection({ compRatio: 0 })).toThrow()
    expect(host.masterSection.compRatio).toBe(4)
    await host.dispose()
  })

  it('gives a booting session a fader move made between attach and ready — it ends at the latest level', async () => {
    const boot = controlledBoot()
    const host = new InstrumentHost({ createSession: boot.createSession })
    const booted = host.boot()
    await boot.attached
    expect(boot.session.setMasterVolume).toHaveBeenLastCalledWith(0)

    // The fader moves while SC is still booting (no ready session yet).
    host.setVolume(-40)
    expect(boot.session.setMasterVolume).toHaveBeenLastCalledWith(-40)
    boot.succeed()
    await booted

    expect(boot.session.setMasterVolume).toHaveBeenLastCalledWith(-40)
    expect(host.getState().masterVolumeDb).toBe(-40)
    await host.dispose()
  })

  it('reports every voice change as a voices event (the UI, MCP and MIDI paths alike)', async () => {
    const { host } = await readyHost()
    const events = recordEvents(host)

    await host.engine({ op: 'noteOn', note: 60, velocity: 80, source: 'typing' }, 'ui')
    await vi.waitFor(() =>
      expect(voiceEvents(events).at(-1)).toEqual([
        expect.objectContaining({ engine: 'subtractive', note: 60, state: 'held' }),
      ]),
    )
    await host.dispose()
  })

  it('quit releases a held note on the live scsynth before disposing it — no stuck note', async () => {
    const { host, session } = await readyHost()
    await host.engine({ op: 'noteOn', note: 60, velocity: 80, source: 'typing' }, 'ui')
    const nodeId = voiceSpawns(session)[0]?.[1]

    await host.quit()

    expect(session.nSet).toHaveBeenCalledWith(nodeId, { gate: RELEASE_GATE })
    const released = releaseOrder(session, nodeId)
    expect(released).toBeLessThan(session.dispose.mock.invocationCallOrder[0] ?? 0)
    expect(host.getState().activeEngine).toBe('subtractive')
  })

  it('dispose releases a held note before disposing the session, then refuses commands', async () => {
    const { host, session } = await readyHost()
    await host.engine({ op: 'noteOn', note: 64, velocity: 80, source: 'mcp' }, 'ui')
    const nodeId = voiceSpawns(session)[0]?.[1]

    await host.dispose()

    expect(session.nSet).toHaveBeenCalledWith(nodeId, { gate: RELEASE_GATE })
    const released = releaseOrder(session, nodeId)
    expect(released).toBeLessThan(session.dispose.mock.invocationCallOrder[0] ?? 0)
    await expect(host.engine({ op: 'select', engine: 'fm' }, 'ui')).rejects.toThrow(/disposed/)
  })

  it('emits nothing after dispose — not even a rack event that was still throttled', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)
    // The first change goes out at once; the second waits for the rack's 30 Hz window.
    await host.engine({ op: 'setParams', params: { cutoff: 500 } }, 'ui')
    await host.engine({ op: 'setParams', params: { cutoff: 600 } }, 'ui')
    await host.dispose()
    const atDispose = events.length

    await new Promise((resolve) => setTimeout(resolve, RACK_EVENT_WINDOW_MS * 3))
    expect(events.slice(atDispose)).toEqual([])
    expect(engineEvents(events).at(-1)?.params.subtractive.cutoff).toBe(500)
  })

  it('plays on the new session after a crash-reboot, never on the crashed one', async () => {
    const first = controlledBoot()
    const second = controlledBoot()
    const createSession = vi
      .fn()
      .mockImplementationOnce(first.createSession)
      .mockImplementationOnce(second.createSession)
    const host = new InstrumentHost({ createSession })
    const booted = host.boot()
    await first.attached
    first.succeed()
    await booted

    first.session.setState('crashed')
    const rebooted = host.boot()
    await second.attached
    second.succeed()
    await rebooted
    await host.engine({ op: 'noteOn', note: 60, velocity: 80, source: 'typing' }, 'ui')

    expect(voiceSpawns(first.session)).toHaveLength(0)
    expect(voiceSpawns(second.session)).toHaveLength(1)
    await host.dispose()
  })

  it('builds the wavetables on every ready session through its bufferCommand, so the wavetable engine plays in the app', async () => {
    // The tables live in scsynth's buffers: each new session (a crash-reboot's
    // too) needs its own eight, sent over the session's buffer-command path.
    const tableCommands = Array.from({ length: 8 }, (_, i) => 256 + i).flatMap((bufnum) => [
      `/b_alloc ${bufnum}`,
      `/b_gen ${bufnum}`,
    ])
    const sent = (session: FakeSession) => session.buffers.map((m) => `${m.address} ${m.args[0]}`)
    const first = controlledBoot()
    const second = controlledBoot()
    const createSession = vi
      .fn()
      .mockImplementationOnce(first.createSession)
      .mockImplementationOnce(second.createSession)
    const host = new InstrumentHost({ createSession })
    const booted = host.boot()
    await first.attached
    first.succeed()
    await booted

    await vi.waitFor(() => expect(sent(first.session)).toEqual(tableCommands))
    const { state } = await host.engine({ op: 'select', engine: 'wavetable' }, 'ui')
    expect(state.unavailable.wavetable).toBeUndefined()
    await host.engine({ op: 'noteOn', note: 57, velocity: 80, source: 'typing' }, 'ui')
    const [def, , , target, params] = first.session.sNew.mock.calls.at(-1) ?? []
    expect(def).toBe('usyn-wavetable')
    expect(target).toBe(engineGroupId('wavetable'))
    expect(params).toMatchObject({ tableBase: 256, numTables: 8 })

    first.session.setState('crashed')
    const rebooted = host.boot()
    await second.attached
    second.succeed()
    await rebooted
    await vi.waitFor(() => expect(sent(second.session)).toEqual(tableCommands))
    expect(sent(first.session)).toEqual(tableCommands)
    await host.dispose()
  })

  it('loads the default sample into each ready session’s audio dir, so the sampler plays in the app', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'usyn-host-sampler-'))
    try {
      const resourceDir = join(dir, 'Resources')
      await mkdir(join(resourceDir, 'sounds'), { recursive: true })
      await writeFile(
        join(resourceDir, 'sounds', 'a11wlk01.wav'),
        sineWav({ freq: 220, seconds: 0.1 }),
      )
      const boot = controlledBoot()
      boot.session.resourceDir = resourceDir
      boot.session.audioDir = join(dir, 'audio')
      boot.session.loadedFrames = 4410
      const host = new InstrumentHost({ createSession: boot.createSession })
      const booted = host.boot()
      await boot.attached
      boot.succeed()
      await booted

      const { state } = await host.engine({ op: 'select', engine: 'sampler' }, 'ui')
      await vi.waitFor(async () => {
        const { state: now } = await host.engine({ op: 'list' }, 'ui')
        expect(now.unavailable.sampler).toBeUndefined()
      })
      expect(state.activeEngine).toBe('sampler')
      const load = boot.session.buffers.find((m) => m.address === '/b_allocReadChannel')
      const copy = load?.args[1] as string
      expect(copy.startsWith(join(dir, 'audio', 'samples'))).toBe(true)
      await host.engine({ op: 'noteOn', note: 60, velocity: 80, source: 'typing' }, 'ui')
      const [def, , , target, params] = boot.session.sNew.mock.calls.at(-1) ?? []
      expect(def).toBe('usyn-sampler')
      expect(target).toBe(engineGroupId('sampler'))
      expect(params).toMatchObject({ buf: load?.args[0] })
      await host.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('drops a note while SC is off instead of booting it (knob-only, like Panic)', async () => {
    const boot = controlledBoot()
    const createSession = vi.fn(boot.createSession)
    const host = new InstrumentHost({ createSession })
    const result = await host.engine(
      { op: 'noteOn', note: 60, velocity: 80, source: 'typing' },
      'ui',
    )
    expect(result.state.voices).toEqual([])
    expect(createSession).not.toHaveBeenCalled()
    await host.dispose()
  })
})

const paramEvents = (events: IpcEvent[]) => events.filter((e) => e.kind === 'params')

describe('InstrumentHost param events', () => {
  it('reports a setParams at once as a params event: the stored (clamped) values and who sent it', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)

    await host.engine({ op: 'setParams', params: { cutoff: 99_000, res: 0.5 } }, 'ui')
    await host.engine({ op: 'setParams', engine: 'fm', params: { index: 7.5 } }, 'mcp')

    expect(paramEvents(events)).toEqual([
      { kind: 'params', engine: 'subtractive', params: { cutoff: 18_000, res: 0.5 }, origin: 'ui' },
      { kind: 'params', engine: 'fm', params: { index: 7.5 }, origin: 'mcp' },
    ])
    await host.dispose()
  })

  it('a roll that names no locks rolls under the owner’s, and its knobs follow at once (#142)', async () => {
    const asked: string[] = []
    const host = new InstrumentHost({
      createSession: hangingBoot().createSession,
      rollLocks: (engine) => {
        asked.push(engine)
        return ['source', 'motion', 'env', 'amp']
      },
    })
    const events = recordEvents(host)
    const groupOf = (id: string) => getEngine('fm').params.find((p) => p.id === id)?.group

    const owner = await host.engine(
      { op: 'randomize', mode: 'randomize', engine: 'fm', seed: 3 },
      'surface',
    )
    const moved = Object.keys(owner.rolled?.params ?? {})
    expect(moved.length).toBeGreaterThan(0)
    expect(new Set(moved.map(groupOf))).toEqual(new Set(['tone']))
    expect(asked).toEqual(['fm'])
    expect(paramEvents(events)).toEqual([
      { kind: 'params', engine: 'fm', params: owner.rolled?.params, origin: 'preset' },
    ])

    // Locks the command names are the command's; a step back asks for none.
    const open = await host.engine(
      { op: 'randomize', mode: 'randomize', engine: 'fm', seed: 3, locked: [] },
      'mcp',
    )
    expect(Object.keys(open.rolled?.params ?? {}).map(groupOf)).toContain('source')
    await host.engine({ op: 'randomize', mode: 'back', engine: 'fm' }, 'ui')
    expect(asked).toEqual(['fm'])
    expect(paramEvents(events).at(-1)).toMatchObject({ engine: 'fm', origin: 'preset' })

    // A bad command still fails as the rack words it, locks or no locks.
    await expect(host.engine({ op: 'randomize', mode: 'shuffle' }, 'ui')).rejects.toThrow()
    await host.dispose()
  })

  it('an audition that names no locks rolls under the owner’s too: the roll synth_randomize makes, no step back kept (#143)', async () => {
    const host = new InstrumentHost({
      createSession: hangingBoot().createSession,
      rollLocks: () => ['source', 'motion', 'env', 'amp'],
    })
    const start = (await host.engine({ op: 'list' }, 'mcp')).state.params.fm
    const heard = await host.engine(
      { op: 'randomize', mode: 'randomize', engine: 'fm', seed: 3, audition: true },
      'mcp',
    )
    expect(heard.state.rollBack).toEqual([])
    await host.engine({ op: 'setParams', engine: 'fm', params: start }, 'mcp')
    const kept = await host.engine(
      { op: 'randomize', mode: 'randomize', engine: 'fm', seed: 3 },
      'mcp',
    )
    expect(Object.keys(heard.rolled?.params ?? {}).length).toBeGreaterThan(0)
    expect(heard.rolled?.params).toEqual(kept.rolled?.params)
    expect(kept.state.rollBack).toEqual(['fm'])
    await host.dispose()
  })

  it('names the engine a setParams changed even when the command left it to the active one', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)
    await host.engine({ op: 'select', engine: 'fm' }, 'ui')

    await host.engine({ op: 'setParams', params: { index: 3 } }, 'midi')

    expect(paramEvents(events)).toEqual([
      { kind: 'params', engine: 'fm', params: { index: 3 }, origin: 'midi' },
    ])
    await host.dispose()
  })

  it('reports a learned controller’s move as a params event from midi; a CC that moved nothing is no event (#93)', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)
    const cutoff = { kind: 'param', engine: 'subtractive', param: 'cutoff' } as const
    await host.engine({ op: 'learn', target: cutoff }, 'ui')
    await host.engine({ op: 'cc', channel: 1, controller: 74, value: 64 }, 'midi') // binds, under the knob
    await host.engine({ op: 'cc', channel: 1, controller: 74, value: 127 }, 'midi') // crosses it
    await host.engine({ op: 'cc', channel: 1, controller: 75, value: 0 }, 'midi') // unmapped

    expect(paramEvents(events)).toEqual([
      { kind: 'params', engine: 'subtractive', params: { cutoff: 18_000 }, origin: 'midi' },
    ])
    expect(host.snapshot(0).engine.midiLearn.mappings).toEqual([
      { channel: 1, controller: 74, target: cutoff },
    ])
    await host.dispose()
  })

  it('reports a preset load as a params event from the preset: every param of its engine', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)
    const fm = getEngine('fm')
    const bell = fm.presets.find((preset) => preset.name === 'Bell')
    if (!bell) throw new Error('the catalog has no fm Bell preset')

    await host.engine({ op: 'presets', action: 'load', engine: 'fm', name: 'Bell' }, 'ui')

    expect(paramEvents(events)).toEqual([
      { kind: 'params', engine: 'fm', params: presetParams(fm, bell), origin: 'preset' },
    ])
    await host.dispose()
  })

  it('reports Init as a params event from the preset: every param of its engine at its default', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    await host.engine({ op: 'presets', action: 'load', engine: 'fm', name: 'Bell' }, 'ui')
    const events = recordEvents(host)

    await host.engine({ op: 'presets', action: 'init', engine: 'fm' }, 'ui')

    expect(paramEvents(events)).toEqual([
      { kind: 'params', engine: 'fm', params: defaultParams(getEngine('fm')), origin: 'preset' },
    ])
    expect(host.snapshot(0).engine.presets.fm).toEqual({ name: null, factory: false, dirty: false })
    await host.dispose()
  })

  it('sends no params event for a command that changed no param', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)

    await host.engine({ op: 'select', engine: 'fm' }, 'ui')
    await host.engine({ op: 'noteOn', note: 60, velocity: 80, source: 'typing' }, 'ui')
    await host.engine({ op: 'presets', action: 'list' }, 'ui')
    await expect(
      host.engine({ op: 'setParams', params: { index: 1, wobble: 1 } }, 'ui'),
    ).rejects.toThrow(/wobble/)

    expect(paramEvents(events)).toEqual([])
    await host.dispose()
  })
})

describe('InstrumentHost state events follow the active engine', () => {
  it('reports a switch in a state event before the command answers, even inside the rack’s 30 Hz window', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)
    // Opens the rack's event window: the switch's own engine event now waits for it.
    await host.engine({ op: 'setParams', params: { cutoff: 500 } }, 'ui')

    await host.engine({ op: 'select', engine: 'fm' }, 'ui')

    expect(activeEngines(events)).toEqual(['fm'])
    await host.dispose()
  })

  it('reports each engine switch once, back to the default too, and no knob in between', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)
    await host.engine({ op: 'select', engine: 'fm' }, 'ui')
    await vi.waitFor(() => expect(engineEvents(events).at(-1)?.activeEngine).toBe('fm'))
    const statesAfterSwitch = activeEngines(events).length
    await host.engine({ op: 'setParams', params: { index: 4 } }, 'ui')
    await vi.waitFor(() => expect(engineEvents(events).at(-1)?.params.fm.index).toBe(4))
    expect(activeEngines(events).length).toBe(statesAfterSwitch)
    await host.engine({ op: 'select', engine: 'subtractive' }, 'ui')
    await vi.waitFor(() => expect(engineEvents(events).at(-1)?.activeEngine).toBe('subtractive'))
    expect(activeEngines(events)).toEqual(['fm', 'subtractive'])
    await host.dispose()
  })

  it('never leaves the last state event on an engine the rack has left (#21 note 4)', async () => {
    vi.useFakeTimers()
    try {
      const host = new InstrumentHost({ createSession: hangingBoot().createSession })
      const events = recordEvents(host)
      await host.engine({ op: 'setParams', params: { cutoff: 500 } }, 'ui')
      await host.engine({ op: 'select', engine: 'fm' }, 'ui')
      host.setVolume(-6)
      await host.engine({ op: 'select', engine: 'subtractive' }, 'ui')
      await vi.advanceTimersByTimeAsync(RACK_EVENT_WINDOW_MS * 2)

      expect(activeEngines(events).at(-1)).toBe('subtractive')
      expect(host.getState().activeEngine).toBe('subtractive')
      await host.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('InstrumentHost eval failures (the Code button badge, #33)', () => {
  async function bootedHost() {
    const boot = controlledBoot()
    const host = new InstrumentHost({ createSession: boot.createSession })
    const booted = host.boot()
    await boot.attached
    boot.succeed()
    await booted
    return { host, session: boot.session, events: recordEvents(host) }
  }
  const posts = (events: IpcEvent[]) =>
    events.flatMap((event) => (event.kind === 'post' ? [event.line] : []))

  it('posts a failed eval — a runtime error sclang reports only over OSC — as an error line', async () => {
    const { host, session, events } = await bootedHost()
    session.eval.mockResolvedValueOnce({
      ok: false,
      error: "Message 'foo' not understood.\nRECEIVER: 1",
      durationMs: 1,
    } as never)
    const result = await host.eval('1.foo')
    expect(result.ok).toBe(false)
    expect(posts(events)).toEqual(["[usyn] eval failed: Message 'foo' not understood."])
    expect(host.postLog(1)).toEqual(["[usyn] eval failed: Message 'foo' not understood."])
  })

  it('posts nothing for a syntax error (sclang posts its own ERROR lines) or a good eval', async () => {
    const { host, session, events } = await bootedHost()
    session.eval.mockResolvedValueOnce({
      ok: false,
      syntaxError: true,
      error: 'any reason at all',
      durationMs: 1,
    } as never)
    await host.eval('{')
    await host.eval('1 + 1')
    expect(posts(events)).toEqual([])
  })

  it('a runtime error is posted even when its text reads like the syntax-error reply — the host checks syntaxError, not the text', async () => {
    const { host, session, events } = await bootedHost()
    session.eval.mockResolvedValueOnce({
      ok: false,
      error: 'syntax error — see the post log, said the user code',
      durationMs: 1,
    } as never)
    await host.eval('Error("syntax error — see the post log, said the user code").throw')
    expect(posts(events)).toEqual([
      '[usyn] eval failed: syntax error — see the post log, said the user code',
    ])
  })

  it('posts an eval that never answered, and still rejects', async () => {
    const { host, session, events } = await bootedHost()
    session.eval.mockRejectedValueOnce(new Error('eval timed out after 30000 ms'))
    await expect(host.eval('inf.wait')).rejects.toThrow('timed out')
    expect(posts(events)).toEqual(['[usyn] eval failed: eval timed out after 30000 ms'])
  })
})

describe('InstrumentHost snapshot', () => {
  it('holds everything a new window needs at one instant: app state, rack, voices, status, post log', async () => {
    const { host, session } = await readyHost()
    session.post('line 1')
    session.post('line 2')
    session.post('line 3')
    session.lastStatus = () => ({ numSynths: 3 }) as never
    await host.engine({ op: 'setParams', engine: 'fm', params: { index: 9 } }, 'ui')
    await host.engine({ op: 'noteOn', note: 60, velocity: 80, source: 'typing' }, 'ui')
    host.setVolume(-12)

    const snapshot = host.snapshot(2)

    expect(snapshot.state).toEqual(host.getState())
    expect(snapshot.state.masterVolumeDb).toBe(-12)
    expect(snapshot.engine.params.fm.index).toBe(9)
    expect(snapshot.engine).not.toHaveProperty('voices')
    expect(snapshot.voices).toEqual([
      expect.objectContaining({ engine: 'subtractive', note: 60, state: 'held' }),
    ])
    expect(snapshot.status).toEqual({ numSynths: 3 })
    expect(snapshot.postLog).toEqual(['line 2', 'line 3'])
    await host.dispose()
  })

  it('has no status while SC is off — not even the last one a crashed session still holds', async () => {
    const off = new InstrumentHost({ createSession: hangingBoot().createSession })
    expect(off.snapshot(10).status).toBeNull()

    const { host, session } = await readyHost()
    session.lastStatus = () => ({ numSynths: 3 }) as never
    session.setState('crashed')
    expect(host.snapshot(10).status).toBeNull()
    await host.dispose()
  })
})

describe('InstrumentHost scope (the live display, #38)', () => {
  const ring = () => {
    const raw = new Float32Array(SCOPE_FRAMES + 1)
    for (let k = 0; k < SCOPE_FRAMES; k++) raw[k] = k / SCOPE_FRAMES
    raw[SCOPE_FRAMES] = SCOPE_FRAMES - 1
    return raw
  }
  const scopeFrames = (events: IpcEvent[]) =>
    events.flatMap((e) => (e.kind === 'scope' ? [e.frame] : []))
  const tapNodes = (session: FakeSession) =>
    session.sNew.mock.calls.filter(([def]) => def === SCOPE_TAP_DEF)
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  it('taps and polls nothing while nobody watches', async () => {
    const { host, session } = await readyHost()
    session.ring = ring()
    const events = recordEvents(host)
    await wait(100)
    expect(scopeFrames(events)).toEqual([])
    expect(session.bufferGetn).not.toHaveBeenCalled()
    expect(tapNodes(session)).toEqual([])
    await host.dispose()
  })

  it('watched: places the tap after the master and sends its frames as scope events, at most ~30 a second', async () => {
    const { host, session } = await readyHost()
    session.ring = ring()
    const events = recordEvents(host)
    host.watchScope(true)
    await vi.waitFor(() => expect(scopeFrames(events).length).toBeGreaterThan(0))
    expect(tapNodes(session)).toEqual([
      [SCOPE_TAP_DEF, SCOPE_TAP_NODE, 3, 4242, { buf: expect.any(Number) }],
    ])
    const [frame] = scopeFrames(events)
    expect(frame?.sampleRate).toBe(44_100)
    expect(frame?.samples).toBeInstanceOf(Float32Array)
    expect(frame?.samples.length).toBe(SCOPE_FRAMES)
    const before = scopeFrames(events).length
    await wait(300)
    expect(scopeFrames(events).length - before).toBeLessThanOrEqual(Math.ceil(300 / 33) + 1)
    await host.dispose()
  })

  it('the scope source moves the tap: an engine is read at the head of STRIPS on its bus, the output after the master', async () => {
    const { host, session } = await readyHost()
    session.ring = ring()
    host.setScopeSource('fm')
    host.watchScope(true)
    const busTaps = () => session.sNew.mock.calls.filter(([def]) => def === SCOPE_TAP_BUS_DEF)
    await vi.waitFor(() => expect(busTaps()).toHaveLength(1))
    expect(busTaps()[0]).toEqual([
      SCOPE_TAP_BUS_DEF,
      SCOPE_TAP_NODE,
      0,
      STRIPS_GROUP,
      { buf: expect.any(Number), bus: session.buses.engineBuses[ENGINE_IDS.indexOf('fm')] },
    ])
    expect(tapNodes(session)).toEqual([])
    host.setScopeSource('output')
    await vi.waitFor(() => expect(tapNodes(session)).toHaveLength(1))
    expect(session.nFree).toHaveBeenCalledWith(SCOPE_TAP_NODE)
    await host.dispose()
  })

  it('unwatched or quit: the tap goes and the frames stop', async () => {
    const { host, session } = await readyHost()
    session.ring = ring()
    const events = recordEvents(host)
    host.watchScope(true)
    await vi.waitFor(() => expect(scopeFrames(events).length).toBeGreaterThan(0))
    host.watchScope(false)
    expect(session.nFree).toHaveBeenCalledWith(SCOPE_TAP_NODE)
    await wait(60)
    const stopped = scopeFrames(events).length
    await wait(150)
    expect(scopeFrames(events).length).toBe(stopped)

    host.watchScope(true)
    await vi.waitFor(() => expect(scopeFrames(events).length).toBeGreaterThan(stopped))
    await host.quit()
    await wait(60)
    const quit = scopeFrames(events).length
    await wait(150)
    expect(scopeFrames(events).length).toBe(quit)
    await host.dispose()
  })

  it('a watch set while SC is off starts with the next boot', async () => {
    const boot = controlledBoot()
    const host = new InstrumentHost({ createSession: boot.createSession })
    const events = recordEvents(host)
    host.watchScope(true)
    const booted = host.boot()
    await boot.attached
    boot.session.ring = ring()
    boot.succeed()
    await booted
    await vi.waitFor(() => expect(scopeFrames(events).length).toBeGreaterThan(0))
    await host.dispose()
  })
})

describe('InstrumentHost clock (#55)', () => {
  /** A clock on a hand-driven time base and timer queue. */
  function handClock() {
    let now = 100_000
    let id = 0
    const timers = new Map<number, { at: number; fn: () => void }>()
    const api: ClockTimers = {
      setTimeout: (fn, ms) => {
        id += 1
        timers.set(id, { at: now + ms, fn })
        return id
      },
      clearTimeout: (handle) => {
        timers.delete(handle as number)
      },
    }
    const clock = new PerformanceClock({ now: () => now, timers: api })
    return {
      clock,
      pending: () => timers.size,
      advanceTo(to: number) {
        for (;;) {
          const due = [...timers.entries()]
            .filter(([, timer]) => timer.at <= to)
            .sort((a, b) => a[1].at - b[1].at)[0]
          if (!due) break
          timers.delete(due[0])
          now = due[1].at
          due[1].fn()
        }
        now = to
      },
    }
  }

  function clockEvents(host: InstrumentHost) {
    const events: Extract<IpcEvent, { kind: 'clock' }>['clock'][] = []
    host.on('event', (event) => {
      if (event.kind === 'clock') events.push(event.clock)
    })
    return events
  }

  it("the arp steps on the host's clock: its first step is on that clock's time base (#56)", async () => {
    const time = handClock()
    const boot = controlledBoot()
    const host = new InstrumentHost({ createSession: boot.createSession, clock: time.clock })
    const booted = host.boot()
    await boot.attached
    boot.succeed()
    await booted
    expect(host.setArp({ on: true, octaves: 2 })).toMatchObject({ on: true, octaves: 2 })
    await host.engine({ op: 'noteOn', note: 60, velocity: 100, source: 'kbd' }, 'ui')
    expect(boot.session.sendBundle).toHaveBeenCalledOnce()
    expect(boot.session.sendBundle.mock.calls[0]?.[0]).toBe(ntpTimetag(100_000 + ARP_START_LEAD_MS))
    // The renderer gone: the latched set is cleared and the arp stops.
    host.setArp({ latch: true })
    host.stopArp()
    expect(host.snapshot(0).voices.map((v) => v.state)).toEqual(['released'])
    await host.dispose()
  })

  it('Panic stops the arp before it sends the CmdPeriod: no step is scheduled into the /clearSched', async () => {
    const time = handClock()
    const boot = controlledBoot()
    const host = new InstrumentHost({ createSession: boot.createSession, clock: time.clock })
    const booted = host.boot()
    await boot.attached
    boot.succeed()
    await booted
    host.setArp({ on: true, latch: true })
    await host.engine({ op: 'noteOn', note: 60, velocity: 100, source: 'kbd' }, 'ui')
    let bundlesAtPanic = -1
    boot.session.stopAll.mockImplementation(async () => {
      bundlesAtPanic = boot.session.sendBundle.mock.calls.length
    })
    await host.stopAll()
    expect(bundlesAtPanic).toBe(1)
    // Stopped, sending nothing (CmdPeriod frees every node), and the latch is gone.
    time.advanceTo(101_000)
    expect(boot.session.sendBundle).toHaveBeenCalledOnce()
    // The only /n_sets are the strips' state and the returns', sent to every new tree (#88, #91).
    expect(voiceSets(boot.session)).toEqual([])
    await host.dispose()
  })

  it('Panic stops the sequencer before it sends the CmdPeriod: no step is scheduled into the /clearSched (#127)', async () => {
    const time = handClock()
    const boot = controlledBoot()
    const host = new InstrumentHost({ createSession: boot.createSession, clock: time.clock })
    const booted = host.boot()
    await boot.attached
    boot.succeed()
    await booted
    const pattern = emptyPattern()
    host.sequencer.setPattern({
      tracks: {
        ...pattern.tracks,
        fm: withStep(pattern.tracks.fm, 0, {
          ...EMPTY_STEP,
          notes: [{ note: 60, velocity: 100, gate: 0.5 }],
        }),
      },
    })
    host.sequencer.play()
    expect(boot.session.sendBundle).toHaveBeenCalledOnce()
    let playingAtPanic: boolean | null = null
    boot.session.stopAll.mockImplementation(async () => {
      playingAtPanic = host.sequencer.playing
    })
    await host.stopAll()
    expect(playingAtPanic).toBe(false)
    // Stopped, sending nothing: CmdPeriod frees every node.
    expect(boot.session.sendBundle).toHaveBeenCalledOnce()
    expect(voiceSets(boot.session)).toEqual([])
    await host.dispose()
  })

  it('setArp refuses a bad patch and changes nothing', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    expect(() => host.setArp({ gate: 2 } as never)).toThrow()
    expect(host.setArp({})).toMatchObject({ on: false, gate: 0.5 })
    await host.dispose()
  })

  it('owns a clock for life: internal, 120 BPM, in the snapshot', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    expect(host.clock.source).toBe('internal')
    expect(host.snapshot(0).clock).toMatchObject({
      bpm: 120,
      source: 'internal',
      locked: true,
      running: true,
      beatsPerBar: 4,
    })
    await host.dispose()
  })

  it('sends a clock event at each beat and on a change, as the window sees it', async () => {
    const time = handClock()
    const host = new InstrumentHost({
      createSession: hangingBoot().createSession,
      clock: time.clock,
    })
    const events = clockEvents(host)
    time.advanceTo(101_100)
    expect(events.map((state) => state.beat)).toEqual([1, 2])
    expect(host.setClock({ bpm: 90 })).toMatchObject({ bpm: 90 })
    expect(events.at(-1)).toMatchObject({ bpm: 90, source: 'internal' })
    expect(host.snapshot(0).clock.bpm).toBe(90)
    await host.dispose()
  })

  it('follows MIDI clock after the page’s handshake, and loses it when the page goes', async () => {
    const time = handClock()
    const host = new InstrumentHost({
      createSession: hangingBoot().createSession,
      clock: time.clock,
    })
    const events = clockEvents(host)
    host.setClock({ source: 'midi' })
    expect(events.at(-1)).toMatchObject({ source: 'midi', sync: 'waiting', running: false })
    host.clockHandshake({ timeOrigin: 1.7e12, now: 1_000 })
    host.clockFollow({ sync: 'locked', bpm: 140, phaseAtMs: 1_000, running: true })
    expect(events.at(-1)).toMatchObject({ sync: 'locked', bpm: 140, running: true, locked: true })
    expect(host.clock.beatAt(100_000)).toBeCloseTo(0, 9)
    host.clockPageGone()
    expect(events.at(-1)).toMatchObject({ sync: 'lost', running: true, locked: false })
    await host.dispose()
  })

  describe('MIDI clock out grid (#134)', () => {
    function clockOutEvents(host: InstrumentHost) {
      const events: Extract<IpcEvent, { kind: 'clockOut' }>['grid'][] = []
      host.on('event', (event) => {
        if (event.kind === 'clockOut') events.push(event.grid)
      })
      return events
    }

    it('sends the grid in the page time once the page has handshaken, and again on each change', async () => {
      const time = handClock()
      const host = new InstrumentHost({
        createSession: hangingBoot().createSession,
        clock: time.clock,
      })
      const grids = clockOutEvents(host)
      // No handshake yet: main cannot put the grid on the page's clock, so nothing goes.
      host.setClock({ bpm: 100 })
      expect(grids).toEqual([])
      // The page's clock reads 40 000 when main's reads 100 000.
      host.clockHandshake({ timeOrigin: 1.7e12, now: 40_000 })
      expect(grids.at(-1)).toMatchObject({ running: true, bpm: 100 })
      expect(grids.at(-1)?.anchorMs).toBeLessThan(100_000)
      const count = grids.length
      host.setClock({ bpm: 90 })
      expect(grids.length).toBe(count + 1)
      expect(grids.at(-1)).toMatchObject({ bpm: 90, running: true })
      host.setClock({ source: 'midi' })
      expect(grids.at(-1)).toMatchObject({ running: false })
      await host.dispose()
    })

    it('repeats the grid after every handshake (a reloaded page missed it), not on a change that is none', async () => {
      const time = handClock()
      const host = new InstrumentHost({
        createSession: hangingBoot().createSession,
        clock: time.clock,
      })
      const grids = clockOutEvents(host)
      host.clockHandshake({ timeOrigin: 1.7e12, now: 40_000 })
      const count = grids.length
      host.setClock({ bpm: 120 })
      expect(grids.length).toBe(count)
      host.clockHandshake({ timeOrigin: 1.7e12, now: 40_000 })
      expect(grids.length).toBe(count + 1)
      await host.dispose()
    })
  })

  it('stops the clock on dispose: no more beat events, no timer left', async () => {
    const time = handClock()
    const host = new InstrumentHost({
      createSession: hangingBoot().createSession,
      clock: time.clock,
    })
    const events = clockEvents(host)
    await host.dispose()
    expect(time.pending()).toBe(0)
    time.advanceTo(110_000)
    expect(events).toEqual([])
  })
})

describe('InstrumentHost perform (#58, 50.7, 50.9)', () => {
  const performEvents = (events: IpcEvent[]) =>
    events.flatMap((e) => (e.kind === 'perform' ? [e.perform] : []))

  it('reports the active engine’s block, the transpose and the clock in its state', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const state = host.getState()
    expect(state.perform).toEqual({
      engine: 'subtractive',
      performance: DEFAULT_PERFORMANCE,
      transpose: 0,
    })
    expect(state.clock).toEqual({
      bpm: 120,
      source: 'internal',
      locked: true,
      running: true,
      sync: 'internal',
    })
    expect(appStateSchema.strict().parse(state)).toEqual(state)
    await host.dispose()
  })

  it('reads a named engine’s block', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    await host.engine({ op: 'presets', action: 'load', engine: 'fm', name: 'Bell' }, 'ui')
    expect(host.perform('fm')).toEqual({
      engine: 'fm',
      performance: DEFAULT_PERFORMANCE,
      transpose: 0,
    })
    await host.dispose()
  })

  it('sets part of the block and the transpose, and sends one perform event with both', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)
    const set = host.setPerform({
      performance: { arp: { on: true, division: '1/8' }, voiceMode: 'legato' },
      transpose: 7,
    })
    expect(set).toEqual({
      engine: 'subtractive',
      performance: {
        ...DEFAULT_PERFORMANCE,
        voiceMode: 'legato',
        arp: { ...DEFAULT_PERFORMANCE.arp, on: true, division: '1/8' },
      },
      transpose: 7,
    })
    expect(performEvents(events)).toEqual([set])
    expect(host.getState().perform).toEqual(set)
    await host.dispose()
  })

  it('a set on another engine changes it, and sends no perform event (the window shows the active one)', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)
    const set = host.setPerform({ engine: 'fm', performance: { glide: 0.5 } })
    expect(set.engine).toBe('fm')
    expect(set.performance.glide).toBe(0.5)
    expect(host.perform().performance.glide).toBe(0)
    expect(performEvents(events)).toEqual([])
    // Switch to it: its block is the one the window now shows (50.6).
    await host.engine({ op: 'select', engine: 'fm' }, 'ui')
    await vi.waitFor(() => expect(performEvents(events).at(-1)).toEqual(set))
    await host.dispose()
  })

  it('refuses a bad set whole: a valid block with a bad transpose changes neither', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)
    expect(() => host.setPerform({ performance: { glide: 1 }, transpose: 40 } as never)).toThrow()
    expect(() =>
      host.setPerform({ performance: { arp: { gate: 2 } }, transpose: 3 } as never),
    ).toThrow()
    expect(host.perform()).toEqual({
      engine: 'subtractive',
      performance: DEFAULT_PERFORMANCE,
      transpose: 0,
    })
    expect(performEvents(events)).toEqual([])
    await host.dispose()
  })

  it('a preset load from the window that changes the block sends a perform event; a knob does not', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)
    await host.engine({ op: 'setParams', params: { cutoff: 500 } }, 'ui')
    await host.engine({ op: 'presets', action: 'load', name: 'Acid Bass' }, 'ui')
    await vi.waitFor(() =>
      expect(performEvents(events).at(-1)?.performance.arp).toMatchObject({ on: true }),
    )
    expect(performEvents(events)).toHaveLength(1)
    await host.dispose()
  })

  it('setArp sends a perform event too', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)
    host.setArp({ on: true })
    expect(performEvents(events).at(-1)?.performance.arp.on).toBe(true)
    await host.dispose()
  })

  it('taps the tempo: four taps 400 ms apart set 150 BPM', async () => {
    let now = 50_000
    const clock = new PerformanceClock({ now: () => now })
    const host = new InstrumentHost({ createSession: hangingBoot().createSession, clock })
    host.setClock({ bpm: 90 })
    for (let tap = 0; tap < 4; tap++) {
      host.tapClock()
      now += 400
    }
    expect(host.clockStatus()).toEqual({
      bpm: 150,
      source: 'internal',
      locked: true,
      running: true,
      sync: 'internal',
    })
    await host.dispose()
  })
})

// ---------------------------------------------------------------------------
// The audio output device (#65): pin, missing at boot, vanish, live follow.
// ---------------------------------------------------------------------------

/** Lets every queued promise chain run (the host's timers are hand-driven, so this is real). */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}

/** Hand-driven timers for the host's device watch: `advance` runs what falls due, in order. */
function handTimers() {
  let now = 1_000_000
  let nextId = 1
  const pending = new Map<number, { at: number; fn: () => void }>()
  const timers: DeviceTimers = {
    setTimeout: (fn, ms) => {
      const id = nextId++
      pending.set(id, { at: now + ms, fn })
      return id
    },
    clearTimeout: (handle) => {
      pending.delete(handle as number)
    },
    now: () => now,
  }
  async function advance(ms: number): Promise<void> {
    const end = now + ms
    for (;;) {
      await flush()
      const due = [...pending.entries()]
        .filter(([, timer]) => timer.at <= end)
        .sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      pending.delete(due[0])
      now = due[1].at
      due[1].fn()
    }
    now = end
    await flush()
  }
  return { timers, advance, pending: () => pending.size }
}

const output = (name: string, isDefault = false): AudioOutput => ({
  name,
  outputChannels: 2,
  inputChannels: 0,
  transport: 'builtin',
  isDefault,
})

const SPEAKERS = 'MacBook Pro Speakers'
const BLACKHOLE = 'BlackHole 16ch'
const AIRPODS = 'Owner’s AirPods Max'

/** The machine's outputs as system_profiler would list them; `set` changes them, `fail` makes a poll reject. */
function handOutputs(initial: AudioOutput[]) {
  let outputs = initial
  let failing = false
  const list = vi.fn(async () => {
    if (failing) throw new Error('system_profiler timed out')
    return outputs
  })
  return {
    list,
    set(next: AudioOutput[]) {
      outputs = next
    },
    fail(on: boolean) {
      failing = on
    },
  }
}

/** Each boot a fresh FakeSession; records the device each boot asked for; `outcomes` fail boots in turn. */
function deviceBoots(outcomes: (Error | null)[] = []) {
  const sessions: FakeSession[] = []
  const devices: (string | null)[] = []
  const createSession: CreateSession = async (attach, opts) => {
    devices.push(opts.outputDevice)
    const session = new FakeSession()
    sessions.push(session)
    attach(session)
    session.setState('booting')
    await Promise.resolve()
    const err = outcomes.shift()
    if (err) {
      await session.dispose()
      throw err
    }
    session.setState('ready')
    return session
  }
  return { sessions, devices, createSession, outcomes }
}

function deviceHost(opts: {
  pin?: string | null
  outputs?: AudioOutput[]
  outcomes?: (Error | null)[]
}) {
  let pin = opts.pin ?? null
  const boots = deviceBoots(opts.outcomes)
  const outputs = handOutputs(opts.outputs ?? [output(SPEAKERS, true), output(BLACKHOLE)])
  const clock = handTimers()
  const host = new InstrumentHost({
    createSession: boots.createSession,
    audioOutput: () => pin,
    audioDevices: { list: outputs.list, timers: clock.timers },
  })
  const events = recordEvents(host)
  return {
    host,
    boots,
    outputs,
    clock,
    events,
    setPin(next: string | null) {
      pin = next
    },
    notices: () => events.flatMap((e) => (e.kind === 'deviceNotice' ? [e.deviceNotice] : [])),
  }
}

describe('InstrumentHost mix and mod (#95)', () => {
  const mixEvents = (events: IpcEvent[]) => events.flatMap((e) => (e.kind === 'mix' ? [e.mix] : []))
  const modEvents = (events: IpcEvent[]) => events.flatMap((e) => (e.kind === 'mod' ? [e.mod] : []))

  it('reports the mix and the modulation in its state, in exactly the WS protocol shape', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const state = host.getState()
    expect(state.mix).toEqual(defaultMixState())
    expect(state.mod).toEqual(DEFAULT_MODULATION)
    expect(appStateSchema.strict().parse(state)).toEqual(state)
    await host.dispose()
  })

  it('a bench command works with SC off, answers with the patch after and sends a bench event (#233)', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)
    const added = await host.bench({ op: 'add', type: 'gen' })
    expect(added.id).toBe('p1')
    expect(added.patch.processors.map((p) => p.type)).toEqual(['gen'])
    expect(events.filter((e) => e.kind === 'bench')).toEqual([
      { kind: 'bench', patch: added.patch, name: null },
    ])
    await expect(host.bench({ op: 'remove', id: 'p9' })).rejects.toThrow(/no processor p9/)
    expect((await host.bench({ op: 'get' })).patch).toEqual(added.patch)
    await host.dispose()
  })

  it('the Bench comes up from its patch files, a save names the patch in a bench event, and dispose writes it (#234)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'usyn-host-bench-'))
    try {
      const first = new InstrumentHost({
        createSession: hangingBoot().createSession,
        benchFiles: await BenchPatchFiles.open(dir),
      })
      const events = recordEvents(first)
      await first.bench({ op: 'add', type: 'gen', params: { freq: 330 } })
      const saved = await first.bench({ op: 'save', name: 'Kept' })
      expect(saved).toMatchObject({ name: 'Kept', patches: ['Kept'] })
      expect(events.filter((e) => e.kind === 'bench').at(-1)).toEqual({
        kind: 'bench',
        patch: saved.patch,
        name: 'Kept',
      })
      await first.bench({ op: 'level', level: 0.5 })
      await first.dispose()

      const second = new InstrumentHost({
        createSession: hangingBoot().createSession,
        benchFiles: await BenchPatchFiles.open(dir),
      })
      const again = recordEvents(second)
      const state = await second.bench({ op: 'get' })
      expect(state.patch.processors[0]?.params.freq).toBe(330)
      expect(state.patch.level).toBe(0.5)
      expect(state.name).toBe('Kept')
      // Restored, not changed: nothing went out.
      expect(again.filter((e) => e.kind === 'bench')).toEqual([])
      await second.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('mix get changes nothing and sends nothing; a set answers with the mix after and sends one mix event', async () => {
    vi.useFakeTimers()
    try {
      const host = new InstrumentHost({ createSession: hangingBoot().createSession })
      const events = recordEvents(host)
      expect(host.mix({ action: 'get' })).toEqual(defaultMixState())
      expect(mixEvents(events)).toEqual([])
      const after = host.mix({
        action: 'set',
        strips: { fm: { levelDb: -6 } },
        inserts: { fm: [{ slot: 0, type: 'drive' }] },
        master: { highDb: -3 },
      })
      expect(after.strips.fm.levelDb).toBe(-6)
      expect(after.inserts.fm[0]?.type).toBe('drive')
      expect(after.master.highDb).toBe(-3)
      expect(host.masterSection.highDb).toBe(-3)
      // The rack's trailing, throttled state event brings no second mix event.
      await vi.advanceTimersByTimeAsync(RACK_EVENT_WINDOW_MS * 2)
      expect(mixEvents(events)).toEqual([after])
      expect(host.getState().mix).toEqual(after)
      await host.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('seq: a read sends nothing, a request sends one seq event, a refused one none, and the same request again none (#136)', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)
    const seqEvents = () => events.flatMap((e) => (e.kind === 'seq' ? [e.sequencer] : []))
    const before = await host.seq({})
    expect(before).toMatchObject({ playing: false, current: 0, queued: null })
    expect(host.snapshot(0).sequencer).toEqual(
      expect.objectContaining({ playing: false, current: 0, mutes: before.mutes }),
    )
    expect(seqEvents()).toEqual([])
    // A pure read of another slot is still a read.
    await host.seq({ pattern: 3 })
    expect(seqEvents()).toEqual([])

    const request = {
      steps: [
        {
          op: 'step' as const,
          engine: 'drum' as const,
          index: 0,
          notes: [{ note: 36, velocity: 110, gate: 0.5 }],
        },
        { op: 'bars' as const, bars: 2 },
      ],
      mutes: { fm: true },
    }
    const after = await host.seq(request)
    expect(after.mutes.fm).toBe(true)
    expect(after.slots[0]).toEqual({ empty: false, bars: 2 })
    expect(seqEvents()).toHaveLength(1)
    expect(seqEvents()[0]).toMatchObject({ mutes: { fm: true } })
    expect(seqEvents()[0]?.slots[0]).toEqual({ empty: false, bars: 2 })
    // The event is the state without its position.
    expect(seqEvents()[0]).not.toHaveProperty('position')

    // Nothing changed the second time: nothing is sent.
    await host.seq(request)
    expect(seqEvents()).toHaveLength(1)

    // A bad part refuses the whole request, and the good part beside it changes nothing.
    await expect(
      host.seq({ mutes: { drum: true }, transport: { queue: 5 }, set: { load: 'nothing saved' } }),
    ).rejects.toThrow()
    expect((await host.seq({})).mutes.drum).toBe(false)
    expect(seqEvents()).toHaveLength(1)
    await host.dispose()
  })

  it('seq: only a request that names a set part reads the sets\u2019 file; a read and a steps-only edit do not, a surface\u2019s never (#137)', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const reload = vi.spyOn(EngineStore.prototype, 'reloadPresets')
    try {
      await host.seq({})
      await host.seq({ steps: [{ op: 'bars' as const, bars: 2 }] })
      await host.seq({ mutes: { fm: true } })
      expect(reload).not.toHaveBeenCalled()
      await host.seq({ set: { save: 'one' } })
      expect(reload).toHaveBeenCalledTimes(1)
      reload.mockClear()
      await host.seq({ mutes: { fm: false } }, 'surface')
      expect(reload).not.toHaveBeenCalled()
    } finally {
      reload.mockRestore()
      await host.dispose()
    }
  })

  it('a transport change nobody asked for sends one seq event: the count-in ending, never a step or a beat (#136)', async () => {
    vi.useFakeTimers()
    try {
      const boot = controlledBoot()
      const host = new InstrumentHost({ createSession: boot.createSession })
      const booted = host.boot()
      await boot.attached
      boot.succeed()
      await booted
      const events = recordEvents(host)
      const seqEvents = () => events.flatMap((e) => (e.kind === 'seq' ? [e.sequencer] : []))
      await host.seq({
        steps: [
          { op: 'step', engine: 'fm', index: 0, notes: [{ note: 60, velocity: 100, gate: 0.5 }] },
        ],
        record: true,
        transport: { play: true },
      })
      // One for the whole request: the count-in is sounding.
      expect(seqEvents()).toHaveLength(1)
      expect(seqEvents()[0]).toMatchObject({ playing: true, countingIn: true })
      // A bar of count-in at 120 BPM ends: one more, and no more for the steps and beats after it.
      await vi.advanceTimersByTimeAsync(2_600)
      expect(seqEvents()).toHaveLength(2)
      expect(seqEvents()[1]).toMatchObject({ playing: true, countingIn: false })
      await vi.advanceTimersByTimeAsync(3_000)
      expect(seqEvents()).toHaveLength(2)
      await host.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a bank change nobody requested (live record, Keep, step entry) is told at most once per 200 ms, trailing, and a pure read after it sends nothing (#136)', async () => {
    vi.useFakeTimers()
    try {
      const host = new InstrumentHost({ createSession: hangingBoot().createSession })
      const events = recordEvents(host)
      const seqEvents = () => events.flatMap((e) => (e.kind === 'seq' ? [e.sequencer] : []))
      const withNote = (note: number) => {
        const pattern = emptyPattern()
        host.sequencer.setPattern({
          tracks: {
            ...pattern.tracks,
            fm: withStep(pattern.tracks.fm, 0, {
              ...EMPTY_STEP,
              notes: [{ note, velocity: 100, gate: 0.5 }],
            }),
          },
        })
      }
      withNote(60)
      await vi.advanceTimersByTimeAsync(100)
      withNote(62)
      withNote(64)
      // Nothing yet inside the window; then one event, the last write's.
      expect(seqEvents()).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(100)
      expect(seqEvents()).toHaveLength(1)
      expect(seqEvents()[0]?.pattern?.tracks.fm.steps[0]?.notes[0]?.note).toBe(64)
      // The same snapshot again: no event.
      withNote(64)
      await vi.advanceTimersByTimeAsync(400)
      expect(seqEvents()).toHaveLength(1)
      // A pure read never sends, even with the Keep buffer or anything else moved since.
      await host.seq({})
      await host.seq({ pattern: 1 })
      await vi.advanceTimersByTimeAsync(400)
      expect(seqEvents()).toHaveLength(1)
      // A change pending at dispose never fires.
      withNote(65)
      await host.dispose()
      await vi.advanceTimersByTimeAsync(400)
      expect(seqEvents()).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a request in flight (or two) holds the rack announcements back until the last one is done (#136)', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)
    const count = () => events.filter((e) => e.kind === 'seq').length
    const first = host.seq({ mutes: { fm: true } })
    const second = host.seq({ mutes: { drum: true } })
    await Promise.all([first, second])
    // One event once the last request is done, carrying both mutes; none in between.
    expect(count()).toBe(1)
    const seq = events.find((e) => e.kind === 'seq')
    expect(seq?.kind === 'seq' && seq.sequencer.mutes).toMatchObject({ fm: true, drum: true })
    expect(host.snapshot(0).sequencer.mutes).toMatchObject({ fm: true, drum: true })
    await host.dispose()
  })

  it('delta listen is part of the mix: turning it on or off sends a mix event (#174)', async () => {
    const boot = controlledBoot()
    const host = new InstrumentHost({ createSession: boot.createSession })
    const booted = host.boot()
    await boot.attached
    boot.succeed()
    await booted
    host.mix({ action: 'set', inserts: { fm: [{ slot: 0, type: 'drive' }] } })
    const events = recordEvents(host)
    const on = host.mix({ action: 'set', delta: { engine: 'fm', slot: 0 } })
    expect(on.delta).toEqual({ engine: 'fm', slot: 0 })
    expect(mixEvents(events).map((mix) => mix.delta)).toEqual([{ engine: 'fm', slot: 0 }])
    host.mix({ action: 'set', delta: null })
    expect(mixEvents(events).map((mix) => mix.delta)).toEqual([{ engine: 'fm', slot: 0 }, null])
    expect(host.getState().mix.delta).toBeNull()
    await host.dispose()
  })

  it('the mono check (#188) needs SC running, is off in a fresh state, and has no note', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    expect(host.getState().masterMono).toBe(false)
    expect(host.getState().masterMonoNote).toBeNull()
    expect(() => host.setMasterMono(true)).toThrow(/needs SuperCollider running/)
    expect(host.getState().masterMono).toBe(false)
    await host.dispose()
  })

  it('a bad mix set throws and changes nothing', async () => {
    const host = new InstrumentHost({ createSession: hangingBoot().createSession })
    const events = recordEvents(host)
    expect(() =>
      host.mix({ action: 'set', strips: { fm: { levelDb: -6 } }, master: { compRatio: 0 } }),
    ).toThrow()
    expect(host.getState().mix).toEqual(defaultMixState())
    expect(mixEvents(events)).toEqual([])
    await host.dispose()
  })

  it('mod set answers with the modulation after and sends one mod event; a preset load with a block sends mix and mod', async () => {
    vi.useFakeTimers()
    try {
      const host = new InstrumentHost({ createSession: hangingBoot().createSession })
      const events = recordEvents(host)
      const after = host.mod({
        action: 'set',
        macros: [{ index: 0, value: 0.5 }],
        assign: [
          {
            source: { kind: 'macro', index: 0 },
            target: { kind: 'strip', engine: 'fm', control: 'pan' },
            depth: 1,
          },
        ],
      })
      expect(after.macros[0]).toBe(0.5)
      expect(after.assignments).toHaveLength(1)
      expect(modEvents(events)).toEqual([after])
      expect(host.getState().mod).toEqual(after)
      // Morph Pad's block: a chorus-free insert list, a reverb send and an LFO assignment (#94).
      await host.engine(
        { op: 'presets', action: 'load', engine: 'wavetable', name: 'Morph Pad' },
        'ui',
      )
      await vi.advanceTimersByTimeAsync(RACK_EVENT_WINDOW_MS * 2)
      expect(mixEvents(events).at(-1)?.strips.wavetable.sendReverb).toBe(0.3)
      expect(modEvents(events).at(-1)?.assignments).toHaveLength(2)
      await host.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('setMasterSection sends a mix event too; the same section twice sends one', async () => {
    vi.useFakeTimers()
    try {
      const host = new InstrumentHost({ createSession: hangingBoot().createSession })
      const events = recordEvents(host)
      host.setMasterSection({ highDb: -6 })
      host.setMasterSection({ highDb: -6 })
      await vi.advanceTimersByTimeAsync(RACK_EVENT_WINDOW_MS * 2)
      expect(mixEvents(events)).toHaveLength(1)
      expect(mixEvents(events)[0]?.master.highDb).toBe(-6)
      await host.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('InstrumentHost audio output: the pin reaches the session (#65)', () => {
  it('boots on the pinned device, or null (system default) when none is pinned', async () => {
    const pinned = deviceHost({ pin: BLACKHOLE })
    await pinned.host.boot()
    expect(pinned.boots.devices).toEqual([BLACKHOLE])
    await pinned.host.dispose()

    const system = deviceHost({ pin: null })
    await system.host.boot()
    expect(system.boots.devices).toEqual([null])
    await system.host.dispose()
  })

  it('lists the outputs and names the default for the picker', async () => {
    const t = deviceHost({})
    expect(await t.host.audioOutputs()).toEqual({
      outputs: [output(SPEAKERS, true), output(BLACKHOLE)],
      defaultName: SPEAKERS,
    })
    await t.host.dispose()
  })

  it('without a lister (tests, hermetic hosts) lists nothing and never polls', async () => {
    const boot = controlledBoot()
    const host = new InstrumentHost({ createSession: boot.createSession })
    expect(await host.audioOutputs()).toEqual({ outputs: [], defaultName: null })
    await host.dispose()
  })
})

describe('InstrumentHost audio output: a pinned device missing at boot (65.5)', () => {
  it.each([
    ['missing', 'no output device matches it'],
    ['notSelectable', 'it shares its name with another device'],
  ] as const)(
    '%s: no boot, a missingAtBoot notice offering the current default',
    async (reason, detail) => {
      const t = deviceHost({
        pin: AIRPODS,
        outcomes: [new ScDeviceError(AIRPODS, reason, detail)],
      })

      await expect(t.host.boot()).rejects.toBeInstanceOf(ScDeviceError)
      await flush()

      const notice = { kind: 'missingAtBoot', device: AIRPODS, reason, fallback: SPEAKERS }
      expect(t.notices()).toEqual([notice])
      expect(t.host.snapshot(0).deviceNotice).toEqual(notice)
      expect(t.host.getState().sessionState).toBe('off')
      await t.host.dispose()
    },
  )

  it('auto-boot waits on the prompt: nothing boots again on its own', async () => {
    const t = deviceHost({
      pin: AIRPODS,
      outcomes: [new ScDeviceError(AIRPODS, 'missing', 'gone')],
    })
    // index.ts's auto-boot is a plain boot(): the same path.
    await t.host.boot().catch(() => {})
    await t.clock.advance(30_000)

    expect(t.boots.devices).toEqual([AIRPODS])
    expect(t.outputs.list).toHaveBeenCalledTimes(1) // the fallback's name, no polling
    expect(t.clock.pending()).toBe(0)
    await t.host.dispose()
  })

  it('"Use <default> this time" clears the notice and boots in default mode; the pin stays', async () => {
    const t = deviceHost({
      pin: AIRPODS,
      outcomes: [new ScDeviceError(AIRPODS, 'missing', 'gone')],
    })
    await t.host.boot().catch(() => {})

    const state = await t.host.useDefaultOutputOnce()

    expect(state.booted).toBe(true)
    expect(t.boots.devices).toEqual([AIRPODS, null])
    expect(t.notices().at(-1)).toBeNull()
    expect(t.host.snapshot(0).deviceNotice).toBeNull()
    await t.host.dispose()
  })

  it('a later boot() uses the pin again', async () => {
    const t = deviceHost({
      pin: AIRPODS,
      outcomes: [new ScDeviceError(AIRPODS, 'missing', 'gone')],
    })
    await t.host.boot().catch(() => {})
    await t.host.useDefaultOutputOnce()
    await t.host.quit()
    await t.host.boot()
    expect(t.boots.devices).toEqual([AIRPODS, null, AIRPODS])
    await t.host.dispose()
  })

  it('the fallback is null when the outputs cannot be listed', async () => {
    const t = deviceHost({
      pin: AIRPODS,
      outcomes: [new ScDeviceError(AIRPODS, 'missing', 'gone')],
    })
    t.outputs.fail(true)
    await t.host.boot().catch(() => {})
    await flush()
    expect(t.notices()).toEqual([
      { kind: 'missingAtBoot', device: AIRPODS, reason: 'missing', fallback: null },
    ])
    await t.host.dispose()
  })

  it('a device that would not start, every try: a startFailed notice (Reboot)', async () => {
    const t = deviceHost({
      pin: BLACKHOLE,
      outcomes: [new ScDeviceError(BLACKHOLE, 'startFailed', 'could not start it, 3 times')],
    })
    await expect(t.host.boot()).rejects.toThrow(/could not start/)
    await flush()
    expect(t.notices()).toEqual([{ kind: 'startFailed', device: BLACKHOLE }])

    // Reboot is a boot: it clears the notice first.
    await t.host.boot()
    expect(t.notices().at(-1)).toBeNull()
    expect(t.host.getState().booted).toBe(true)
    await t.host.dispose()
  })

  it('a boot failure that is not the device raises no device notice', async () => {
    const t = deviceHost({ pin: BLACKHOLE, outcomes: [new Error('sclang not found')] })
    await t.host.boot().catch(() => {})
    await flush()
    expect(t.notices()).toEqual([])
    await t.host.dispose()
  })
})

describe('InstrumentHost audio output: a pinned device vanishes mid-session (65.2)', () => {
  it('a poll without it stops SC and raises "<device> disconnected"; polling ends', async () => {
    const t = deviceHost({ pin: BLACKHOLE })
    await t.host.boot()
    await t.clock.advance(3_000)
    expect(t.host.getState().booted).toBe(true)

    t.outputs.set([output(SPEAKERS, true)])
    await t.clock.advance(3_000)

    expect(t.host.getState().sessionState).toBe('off')
    expect(t.boots.sessions[0]?.dispose).toHaveBeenCalled()
    expect(t.notices()).toEqual([{ kind: 'disconnected', device: BLACKHOLE }])
    expect(t.boots.devices).toEqual([BLACKHOLE]) // no auto-switch
    const polls = t.outputs.list.mock.calls.length
    await t.clock.advance(30_000)
    expect(t.outputs.list.mock.calls.length).toBe(polls)
    expect(t.clock.pending()).toBe(0)
    await t.host.dispose()
  })

  it('the pin is matched by its exact name: "Speakers Plus" unplugged is gone while "Speakers" is listed (#65 ship)', async () => {
    const t = deviceHost({
      pin: 'Speakers Plus',
      outputs: [output('Speakers', true), output('Speakers Plus')],
    })
    await t.host.boot()
    await t.clock.advance(3_000)
    expect(t.host.getState().booted).toBe(true)

    t.outputs.set([output('Speakers', true)])
    await t.clock.advance(3_000)
    expect(t.host.getState().sessionState).toBe('off')
    expect(t.notices()).toEqual([{ kind: 'disconnected', device: 'Speakers Plus' }])
    await t.host.dispose()
  })

  it('a poll that fails or lists nothing tells nothing: SC plays on, and the next good poll still counts', async () => {
    const t = deviceHost({ pin: BLACKHOLE })
    await t.host.boot()
    t.outputs.fail(true)
    await t.clock.advance(6_000)
    t.outputs.fail(false)
    t.outputs.set([])
    await t.clock.advance(6_000)
    expect(t.host.getState().booted).toBe(true)
    expect(t.notices()).toEqual([])

    t.outputs.set([output(SPEAKERS, true)])
    await t.clock.advance(3_000)
    expect(t.notices()).toEqual([{ kind: 'disconnected', device: BLACKHOLE }])
    await t.host.dispose()
  })

  it('a stall in pinned mode stops SC and raises the notice', async () => {
    const t = deviceHost({ pin: BLACKHOLE })
    await t.host.boot()
    t.boots.sessions[0]?.audioDevice({ kind: 'stalled', nominal: 48_000, actual: 0 })
    await flush()
    expect(t.host.getState().sessionState).toBe('off')
    expect(t.notices()).toEqual([{ kind: 'disconnected', device: BLACKHOLE }])
    expect(t.boots.devices).toEqual([BLACKHOLE])
    await t.host.dispose()
  })

  it('Reboot (a boot) clears the notice and boots on the pin again', async () => {
    const t = deviceHost({ pin: BLACKHOLE })
    await t.host.boot()
    t.boots.sessions[0]?.audioDevice({ kind: 'stalled', nominal: 48_000, actual: 0 })
    await flush()
    await t.host.boot()
    expect(t.notices().at(-1)).toBeNull()
    expect(t.boots.devices).toEqual([BLACKHOLE, BLACKHOLE])
    await t.host.dispose()
  })

  it('a rate change posts a [usyn] line naming nominal → actual, and raises no notice (#65 ship)', async () => {
    const t = deviceHost({ pin: BLACKHOLE })
    await t.host.boot()
    t.boots.sessions[0]?.audioDevice({ kind: 'rateChanged', nominal: 48_000, actual: 24_000 })
    await flush()
    expect(t.host.postLog(20).join('\n')).toMatch(/\[usyn\].*48000 Hz → 24000 Hz/)
    expect(t.host.getState().booted).toBe(true)
    expect(t.notices()).toEqual([])
    await t.host.dispose()
  })

  it('a stall from a session that is no longer the current one is ignored', async () => {
    const t = deviceHost({ pin: BLACKHOLE })
    await t.host.boot()
    const old = t.boots.sessions[0]
    await t.host.reboot()
    old?.audioDevice({ kind: 'stalled', nominal: 48_000, actual: 0 })
    await flush()
    expect(t.host.getState().booted).toBe(true)
    expect(t.notices()).toEqual([])
    await t.host.dispose()
  })
})

describe('InstrumentHost audio output: System default follows macOS live (65.3, 65.4)', () => {
  const switched = [output(SPEAKERS), output(BLACKHOLE, true)]

  it('a new default that holds for 2 s reboots SC onto it, with a [usyn] line naming old → new', async () => {
    const t = deviceHost({ pin: null })
    await t.host.boot()
    await t.clock.advance(3_000) // the baseline
    t.outputs.set(switched)
    await t.clock.advance(3_000) // seen
    expect(t.boots.devices).toEqual([null])
    await t.clock.advance(2_000) // still changed: reboot
    expect(t.boots.devices).toEqual([null, null])
    expect(t.host.getState().booted).toBe(true)
    expect(t.host.postLog(20).join('\n')).toMatch(
      /\[usyn\].*"MacBook Pro Speakers" → "BlackHole 16ch"/,
    )
    expect(t.notices()).toEqual([])
    await t.host.dispose()
  })

  it('a change that reverts within 2 s reboots nothing', async () => {
    const t = deviceHost({ pin: null })
    await t.host.boot()
    await t.clock.advance(3_000)
    t.outputs.set(switched)
    await t.clock.advance(3_000)
    t.outputs.set([output(SPEAKERS, true), output(BLACKHOLE)])
    await t.clock.advance(20_000)
    expect(t.boots.devices).toEqual([null])
    await t.host.dispose()
  })

  it('a followed default whose reboot fails on a non-device error: SC off and the disconnected notice, as for a stall (#65 ship)', async () => {
    const t = deviceHost({ pin: null, outcomes: [null, new Error('sclang not found')] })
    await t.host.boot()
    await t.clock.advance(3_000)
    t.outputs.set(switched)
    await t.clock.advance(5_000)
    expect(t.boots.devices).toEqual([null, null])
    expect(t.host.getState().sessionState).toBe('off')
    expect(t.notices().at(-1)).toEqual({ kind: 'disconnected', device: null })
    expect(t.host.postLog(20).join('\n')).toMatch(/system default output disconnected/)
    await t.host.dispose()
  })

  it('a followed default whose reboot fails on the device: SC off, and the boot’s startFailed notice stands (#65 ship, C1)', async () => {
    const t = deviceHost({
      pin: null,
      outcomes: [null, new ScDeviceError(null, 'startFailed', 'could not start it')],
    })
    await t.host.boot()
    await t.clock.advance(3_000)
    t.outputs.set(switched)
    await t.clock.advance(5_000)
    await flush()
    expect(t.boots.devices).toEqual([null, null])
    expect(t.host.getState().sessionState).toBe('off')
    expect(t.notices().at(-1)).toEqual({ kind: 'startFailed', device: null })
    expect(t.notices()).not.toContainEqual({ kind: 'disconnected', device: null })
    await t.host.dispose()
  })

  it('a quit during a followed default’s reboot: no disconnected notice for a stop the user chose', async () => {
    const devices: (string | null)[] = []
    const createSession: CreateSession = async (attach, opts) => {
      devices.push(opts.outputDevice)
      const session = new FakeSession()
      attach(session)
      session.setState('booting')
      if (devices.length > 1) return new Promise<HostSession>(() => {}) // the follow-reboot hangs
      session.setState('ready')
      return session
    }
    const outputs = handOutputs([output(SPEAKERS, true), output(BLACKHOLE)])
    const clock = handTimers()
    const host = new InstrumentHost({
      createSession,
      audioOutput: () => null,
      audioDevices: { list: outputs.list, timers: clock.timers },
    })
    const events = recordEvents(host)
    await host.boot()
    await clock.advance(3_000)
    outputs.set(switched)
    await clock.advance(5_000)
    expect(devices).toEqual([null, null])
    await host.quit()
    await flush()
    expect(host.getState().sessionState).toBe('off')
    expect(events.filter((e) => e.kind === 'deviceNotice')).toEqual([])
    await host.dispose()
  })

  it('the loop guard: no more than one follow-reboot in 10 s', async () => {
    const t = deviceHost({ pin: null })
    await t.host.boot()
    await t.clock.advance(3_000)
    t.outputs.set(switched)
    await t.clock.advance(5_000)
    expect(t.boots.devices).toEqual([null, null])
    const rebootedAt = t.clock.timers.now()

    // Flip back at once: seen and settled well inside 10 s of the last reboot.
    t.outputs.set([output(SPEAKERS, true), output(BLACKHOLE)])
    await t.clock.advance(3_000 + 3_000 + 2_000 - 1)
    expect(t.clock.timers.now() - rebootedAt).toBeLessThan(10_000)
    expect(t.boots.devices).toEqual([null, null])
    expect(t.host.postLog(20).join('\n')).toMatch(
      /\[usyn\] the system default output changed: "BlackHole 16ch" → "MacBook Pro Speakers"; not following it yet: the last follow-reboot was under 10 s ago/,
    )

    // Past 10 s, a change that still holds is followed.
    await t.clock.advance(10_000)
    expect(t.boots.devices).toEqual([null, null, null])
    await t.host.dispose()
  })

  it('a pinned session does not follow the default', async () => {
    const t = deviceHost({ pin: BLACKHOLE })
    await t.host.boot()
    await t.clock.advance(3_000)
    t.outputs.set(switched)
    await t.clock.advance(10_000)
    expect(t.boots.devices).toEqual([BLACKHOLE])
    await t.host.dispose()
  })

  it('a "this time" default session follows too, staying in default mode', async () => {
    const t = deviceHost({
      pin: AIRPODS,
      outcomes: [new ScDeviceError(AIRPODS, 'missing', 'gone')],
    })
    await t.host.boot().catch(() => {})
    await t.host.useDefaultOutputOnce()
    await t.clock.advance(3_000)
    t.outputs.set(switched)
    await t.clock.advance(5_000)
    expect(t.boots.devices).toEqual([AIRPODS, null, null])
    expect(t.notices().at(-1)).toBeNull()
    await t.host.dispose()
  })

  it('a stall in default mode: one follow-reboot, then a disconnected notice if it stalls again', async () => {
    const t = deviceHost({ pin: null })
    await t.host.boot()
    t.boots.sessions[0]?.audioDevice({ kind: 'stalled', nominal: 48_000, actual: 0 })
    await flush()
    expect(t.boots.devices).toEqual([null, null])
    expect(t.host.getState().booted).toBe(true)

    t.boots.sessions[1]?.audioDevice({ kind: 'stalled', nominal: 48_000, actual: 0 })
    await flush()
    expect(t.boots.devices).toEqual([null, null])
    expect(t.host.getState().sessionState).toBe('off')
    expect(t.notices()).toEqual([{ kind: 'disconnected', device: null }])
    expect(t.host.postLog(20).join('\n')).toMatch(
      /\[usyn\] the system default audio output stalled again within 30 s of its follow-reboot; not rebooting SC again/,
    )
    await t.host.dispose()
  })

  it('a stall in default mode inside 10 s of a followed default: no reboot, a [usyn] line naming the guard (O2)', async () => {
    const t = deviceHost({ pin: null })
    await t.host.boot()
    await t.clock.advance(3_000)
    t.outputs.set(switched)
    await t.clock.advance(5_000)
    expect(t.boots.devices).toEqual([null, null])
    t.boots.sessions[1]?.audioDevice({ kind: 'stalled', nominal: 48_000, actual: 0 })
    await flush()
    expect(t.boots.devices).toEqual([null, null])
    expect(t.host.getState().sessionState).toBe('off')
    expect(t.notices().at(-1)).toEqual({ kind: 'disconnected', device: null })
    expect(t.host.postLog(20).join('\n')).toMatch(
      /\[usyn\] the system default audio output stalled; not rebooting SC onto it: the last follow-reboot was under 10 s ago/,
    )
    await t.host.dispose()
  })

  it('a stall in default mode whose follow-reboot fails on a non-device error: the disconnected notice', async () => {
    const t = deviceHost({ pin: null, outcomes: [null, new Error('sclang not found')] })
    await t.host.boot()
    t.boots.sessions[0]?.audioDevice({ kind: 'stalled', nominal: 48_000, actual: 0 })
    await flush()
    expect(t.host.getState().sessionState).toBe('off')
    expect(t.notices().at(-1)).toEqual({ kind: 'disconnected', device: null })
    await t.host.dispose()
  })

  it('a stall in default mode whose follow-reboot fails on the device: SC off, and the boot’s startFailed notice stands (C1)', async () => {
    const t = deviceHost({
      pin: null,
      outcomes: [null, new ScDeviceError(null, 'startFailed', 'could not start it')],
    })
    await t.host.boot()
    t.boots.sessions[0]?.audioDevice({ kind: 'stalled', nominal: 48_000, actual: 0 })
    await flush()
    expect(t.host.getState().sessionState).toBe('off')
    expect(t.notices().at(-1)).toEqual({ kind: 'startFailed', device: null })
    expect(t.notices()).not.toContainEqual({ kind: 'disconnected', device: null })
    expect(t.host.postLog(20).join('\n')).toMatch(/\[usyn\].*SuperCollider stopped/)
    await t.host.dispose()
  })
})

describe('InstrumentHost audio output: picker, reboot, degraded, quit (#65)', () => {
  it('a picker change while booted reboots onto the new pin', async () => {
    const t = deviceHost({ pin: null })
    await t.host.boot()
    t.setPin(BLACKHOLE)
    await t.host.audioOutputChanged()
    expect(t.boots.devices).toEqual([null, BLACKHOLE])
    expect(t.host.getState().booted).toBe(true)
    await t.host.dispose()
  })

  it('a picker change while SC is off boots nothing', async () => {
    const t = deviceHost({ pin: null })
    t.setPin(BLACKHOLE)
    await t.host.audioOutputChanged()
    expect(t.boots.devices).toEqual([])
    await t.host.dispose()
  })

  it('a picker change answers a missingAtBoot prompt: the notice clears and SC boots on the new pin', async () => {
    const t = deviceHost({
      pin: AIRPODS,
      outcomes: [new ScDeviceError(AIRPODS, 'missing', 'gone')],
    })
    await t.host.boot().catch(() => {})
    t.setPin(BLACKHOLE)
    await t.host.audioOutputChanged()
    expect(t.boots.devices).toEqual([AIRPODS, BLACKHOLE])
    expect(t.notices().at(-1)).toBeNull()
    expect(t.host.getState().booted).toBe(true)
    await t.host.dispose()
  })

  it('reboot() is quit then boot, and the rack carries the engine state onto the new session', async () => {
    const t = deviceHost({ pin: null })
    await t.host.boot()
    await t.host.engine({ op: 'setParams', engine: 'fm', params: { index: 3 } }, 'ui')
    const before = t.host.snapshot(0).engine

    await t.host.reboot()
    await flush()

    expect(t.boots.sessions).toHaveLength(2)
    expect(t.boots.sessions[0]?.dispose).toHaveBeenCalled()
    expect(t.host.getState().booted).toBe(true)
    const after = t.host.snapshot(0).engine
    expect(after.params).toEqual(before.params)
    expect(after.params.fm.index).toBe(3)
    expect(after.activeEngine).toBe(before.activeEngine)
    // The rack attached the new session: it installs on it (the wavetables).
    expect(t.boots.sessions[1]?.buffers.length).toBeGreaterThan(0)
    await t.host.dispose()
  })

  it('a degraded boot raises an informational notice; dismiss takes it down', async () => {
    const t = deviceHost({ pin: null })
    const booted = t.host.boot()
    await flush()
    t.boots.sessions[0]?.audioDevice({ kind: 'degraded', reason: 'no donor device' })
    await booted
    expect(t.notices()).toEqual([
      {
        kind: 'degraded',
        detail: expect.stringMatching(
          /No safe input-side device found; macOS may open a microphone/,
        ),
      },
    ])
    expect(t.host.postLog(20).join('\n')).toMatch(
      /\[usyn\] degraded audio \(no donor device\): No safe input-side device found/,
    )
    expect(t.host.getState().booted).toBe(true)
    t.host.dismissDeviceNotice()
    expect(t.notices().at(-1)).toBeNull()
    expect(t.host.snapshot(0).deviceNotice).toBeNull()
    await t.host.dispose()
  })

  it('polling stops on quit and on dispose', async () => {
    const t = deviceHost({ pin: null })
    await t.host.boot()
    await t.clock.advance(3_000)
    expect(t.clock.pending()).toBeGreaterThan(0)
    await t.host.quit()
    expect(t.clock.pending()).toBe(0)
    const polls = t.outputs.list.mock.calls.length
    await t.clock.advance(30_000)
    expect(t.outputs.list.mock.calls.length).toBe(polls)

    await t.host.boot()
    expect(t.clock.pending()).toBeGreaterThan(0)
    await t.host.dispose()
    expect(t.clock.pending()).toBe(0)
  })

  it('a poll in flight when SC quits does nothing when it lands', async () => {
    const t = deviceHost({ pin: BLACKHOLE })
    await t.host.boot()
    let release!: (outputs: AudioOutput[]) => void
    t.outputs.list.mockImplementationOnce(
      () =>
        new Promise<AudioOutput[]>((resolve) => {
          release = resolve
        }),
    )
    await t.clock.advance(3_000)
    await t.host.quit()
    release([output(SPEAKERS, true)])
    await flush()
    expect(t.notices()).toEqual([])
    await t.host.dispose()
  })
})

/** Make `session`'s next dispose wait for `release()` (scsynth slow to go), still ending disposed. */
function slowDispose(session: FakeSession | undefined): () => void {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  session?.dispose.mockImplementationOnce(async () => {
    await gate
    session.setState('disposed')
  })
  return release
}

describe('InstrumentHost audio output: a user quit or boot wins over a stall in progress (#65 review)', () => {
  it('a quit while the follow-reboot tears SC down: SC stays off, no notice', async () => {
    const t = deviceHost({ pin: null })
    await t.host.boot()
    const release = slowDispose(t.boots.sessions[0])
    t.boots.sessions[0]?.audioDevice({ kind: 'stalled', nominal: 48_000, actual: 0 })
    await flush()
    await t.host.quit()
    release()
    await flush()
    expect(t.boots.devices).toEqual([null])
    expect(t.host.getState().sessionState).toBe('off')
    expect(t.notices()).toEqual([])
    await t.host.dispose()
  })

  it('a quit during the follow-reboot’s boot: no "disconnected" notice for a stop the user chose', async () => {
    const devices: (string | null)[] = []
    const sessions: FakeSession[] = []
    const createSession: CreateSession = async (attach, opts) => {
      devices.push(opts.outputDevice)
      const session = new FakeSession()
      sessions.push(session)
      attach(session)
      session.setState('booting')
      if (devices.length > 1) return new Promise<HostSession>(() => {}) // the follow-reboot hangs
      session.setState('ready')
      return session
    }
    const outputs = handOutputs([output(SPEAKERS, true)])
    const clock = handTimers()
    const host = new InstrumentHost({
      createSession,
      audioOutput: () => null,
      audioDevices: { list: outputs.list, timers: clock.timers },
    })
    const events = recordEvents(host)
    await host.boot()
    sessions[0]?.audioDevice({ kind: 'stalled', nominal: 48_000, actual: 0 })
    await flush()
    expect(devices).toEqual([null, null])
    await host.quit()
    await flush()
    expect(host.getState().sessionState).toBe('off')
    expect(events.filter((e) => e.kind === 'deviceNotice')).toEqual([])
    await host.dispose()
  })

  it('a boot while #lose tears SC down: SC plays, and no stale "disconnected" notice', async () => {
    const t = deviceHost({ pin: BLACKHOLE })
    await t.host.boot()
    const release = slowDispose(t.boots.sessions[0])
    t.boots.sessions[0]?.audioDevice({ kind: 'stalled', nominal: 48_000, actual: 0 })
    await flush()
    await t.host.boot()
    release()
    await flush()
    expect(t.boots.devices).toEqual([BLACKHOLE, BLACKHOLE])
    expect(t.host.getState().booted).toBe(true)
    expect(t.notices().at(-1) ?? null).toBeNull()
    await t.host.dispose()
  })

  it('a quit while #lose tears SC down: no "disconnected" notice', async () => {
    const t = deviceHost({ pin: BLACKHOLE })
    await t.host.boot()
    const release = slowDispose(t.boots.sessions[0])
    t.outputs.set([output(SPEAKERS, true)])
    await t.clock.advance(0)
    await t.host.quit()
    release()
    await flush()
    expect(t.host.getState().sessionState).toBe('off')
    expect(t.notices()).toEqual([])
    await t.host.dispose()
  })
})
