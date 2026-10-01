import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScSession, type ScSessionEvents, type SessionState, TypedEmitter } from '@usyn/sc-core'
import { describe, expect, it, vi } from 'vitest'
import type { IpcEvent } from '../shared/ipc-contract.js'
import { type HostSession, InstrumentHost } from './instrument-host.js'

/** Stands in for ScSession: same events, same lifecycle (a failed boot disposes before rejecting). */
class FakeSession extends TypedEmitter<ScSessionEvents> implements HostSession {
  state: SessionState = 'idle'
  scsynthPort = 57117
  lastStatus = () => null
  eval = vi.fn(async () => ({ ok: true as const, result: '', durationMs: 0 }))
  stopAll = vi.fn(async () => {})
  setMasterVolume = vi.fn()
  record = vi.fn(async () => ({ path: '/tmp/r.wav', seconds: 1, analysis: {} }) as never)
  dispose = vi.fn(async () => this.setState('disposed'))

  post(line: string): void {
    this.emit('post', line)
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

function recordEvents(host: InstrumentHost): IpcEvent[] {
  const events: IpcEvent[] = []
  host.on('event', (event) => events.push(event))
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
              recordingsDir: join(dir, 'recordings'),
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
              recordingsDir: join(dir, 'recordings'),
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
      const host = new InstrumentHost({ runDir: '/tmp/h/run', recordingsDir: '/tmp/h/recordings' })

      const booted = host.boot()
      await boot.attached
      boot.succeed()
      await booted

      expect(create).toHaveBeenCalledWith(
        { runDir: '/tmp/h/run', recordingsDir: '/tmp/h/recordings' },
        expect.any(Function),
      )
      await host.dispose()
    } finally {
      create.mockRestore()
    }
  })
})
