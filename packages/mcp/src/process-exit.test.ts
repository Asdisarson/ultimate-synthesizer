import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installExitHandlers, SHUTDOWN_DEADLINE_MS } from './process-exit.js'

/** The process and stdin as EventEmitters; `exit` is recorded, never real. */
function harness(dispose: () => Promise<void> = async () => {}) {
  const proc = new EventEmitter()
  const stdin = new EventEmitter()
  const stdout = new EventEmitter()
  const exits: number[] = []
  const logs: string[] = []
  const disposeSpy = vi.fn(dispose)
  installExitHandlers({
    proc,
    stdin,
    stdout,
    dispose: disposeSpy,
    exit: (code) => {
      exits.push(code)
    },
    log: (line) => logs.push(line),
  })
  return { proc, stdin, stdout, exits, logs, dispose: disposeSpy }
}

/** A write error as Node raises it: an Error carrying a `code`. */
function codeError(code: string): Error {
  return Object.assign(new Error(`write ${code}`), { code })
}

/** Resolves once the queued microtasks (dispose's settle → exit) have run. */
const settle = () => vi.advanceTimersByTimeAsync(0)

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('installExitHandlers (#25: a closed pipe or a crash must not lose the store or orphan SC)', () => {
  it('stdin ending disposes (flushes the store, stops SC), then exits 0', async () => {
    const h = harness()
    h.stdin.emit('end')
    expect(h.dispose).toHaveBeenCalledTimes(1)
    await settle()
    expect(h.exits).toEqual([0])
    expect(h.logs.join('\n')).toMatch(/stdin closed/)
  })

  it('stdin close, SIGINT and SIGTERM shut down the same way; every trigger shares one dispose', async () => {
    const h = harness()
    h.stdin.emit('close')
    h.proc.emit('SIGTERM')
    h.proc.emit('SIGINT')
    h.stdin.emit('end')
    await settle()
    expect(h.dispose).toHaveBeenCalledTimes(1)
    expect(h.exits).toEqual([0])
  })

  it('waits for dispose: no exit until the flush and SC teardown are done', async () => {
    let finish = () => {}
    const h = harness(() => new Promise<void>((resolve) => (finish = resolve)))
    h.proc.emit('SIGTERM')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.exits).toEqual([])
    finish()
    await settle()
    expect(h.exits).toEqual([0])
  })

  it('an uncaught exception disposes too, logs it to stderr, and exits 1', async () => {
    const h = harness()
    h.proc.emit('uncaughtException', new Error('boom'))
    expect(h.dispose).toHaveBeenCalledTimes(1)
    await settle()
    expect(h.exits).toEqual([1])
    expect(h.logs.join('\n')).toMatch(/boom/)
  })

  it('an unhandled rejection is a crash as well', async () => {
    const h = harness()
    h.proc.emit('unhandledRejection', new Error('lost promise'))
    await settle()
    expect(h.dispose).toHaveBeenCalledTimes(1)
    expect(h.exits).toEqual([1])
    expect(h.logs.join('\n')).toMatch(/lost promise/)
  })

  it('a dispose that throws still exits — 1, saying why', async () => {
    const h = harness(async () => {
      throw new Error('store locked')
    })
    h.stdin.emit('end')
    await settle()
    expect(h.exits).toEqual([1])
    expect(h.logs.join('\n')).toMatch(/store locked/)
  })

  it('a dispose that hangs is cut off at the deadline: exit 1', async () => {
    const h = harness(() => new Promise<void>(() => {}))
    h.stdin.emit('end')
    await vi.advanceTimersByTimeAsync(SHUTDOWN_DEADLINE_MS - 1)
    expect(h.exits).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(h.exits).toEqual([1])
    expect(h.logs.join('\n')).toMatch(/deadline/)
  })

  it('the deadline timer keeps the process alive (ref’d): stdin gone must not let Node exit mid-flush', async () => {
    const refs: boolean[] = []
    const realSetTimeout = globalThis.setTimeout
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      const timer = realSetTimeout(fn, ms)
      const unref = timer.unref?.bind(timer)
      timer.unref = () => {
        refs.push(false)
        return unref ? unref() : timer
      }
      return timer
    }) as typeof setTimeout)
    try {
      const h = harness(() => new Promise<void>(() => {}))
      h.stdin.emit('end')
      expect(spy).toHaveBeenCalledWith(expect.any(Function), SHUTDOWN_DEADLINE_MS)
      expect(refs).toEqual([])
    } finally {
      spy.mockRestore()
    }
  })

  it('a crash during shutdown is logged once and the shutdown keeps waiting for dispose (H1)', async () => {
    let finish = () => {}
    const h = harness(() => new Promise<void>((resolve) => (finish = resolve)))
    h.stdin.emit('end')
    h.proc.emit('uncaughtException', new Error('again'))
    h.proc.emit('uncaughtException', new Error('and again'))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.exits).toEqual([])
    expect(h.dispose).toHaveBeenCalledTimes(1)
    finish()
    await settle()
    // A real crash happened: the shutdown it let finish still says so.
    expect(h.exits).toEqual([1])
    const log = h.logs.join('\n')
    expect(log).toMatch(/again/)
    expect(log).not.toMatch(/and again/)
  })

  it('a crash during a hung shutdown is still cut off by the deadline: exit 1', async () => {
    const h = harness(() => new Promise<void>(() => {}))
    h.stdin.emit('end')
    h.proc.emit('uncaughtException', new Error('again'))
    await vi.advanceTimersByTimeAsync(SHUTDOWN_DEADLINE_MS - 1)
    expect(h.exits).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(h.exits).toEqual([1])
  })

  it.each(['EPIPE', 'ERR_STREAM_DESTROYED'])(
    'stdout failing with %s means the client is gone: a clean shutdown, exit 0 (H1)',
    async (code) => {
      const h = harness()
      h.stdout.emit('error', codeError(code))
      expect(h.dispose).toHaveBeenCalledTimes(1)
      await settle()
      expect(h.exits).toEqual([0])
      expect(h.logs.join('\n')).toMatch(/client gone|stdout closed/)
    },
  )

  it('the reviewer’s case: stdin ends mid tool-call, then the error reply hits EPIPE — dispose finishes, exit 0', async () => {
    let finish = () => {}
    const h = harness(() => new Promise<void>((resolve) => (finish = resolve)))
    h.stdin.emit('end')
    h.stdout.emit('error', codeError('EPIPE'))
    h.stdout.emit('error', codeError('EPIPE'))
    // The same error, had it reached the process (no stdout listener yet).
    h.proc.emit('uncaughtException', codeError('EPIPE'))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.exits).toEqual([])
    finish()
    await settle()
    expect(h.exits).toEqual([0])
    expect(h.dispose).toHaveBeenCalledTimes(1)
  })

  it('any other stdout error is a crash: dispose, then exit 1', async () => {
    const h = harness()
    h.stdout.emit('error', codeError('EIO'))
    expect(h.dispose).toHaveBeenCalledTimes(1)
    await settle()
    expect(h.exits).toEqual([1])
    expect(h.logs.join('\n')).toMatch(/EIO/)
  })

  it('sends no signal itself: SC is stopped through the session’s guarded kill paths only', async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      const h = harness()
      h.stdout.emit('error', codeError('EPIPE'))
      h.proc.emit('uncaughtException', new Error('boom'))
      h.proc.emit('SIGTERM')
      await vi.advanceTimersByTimeAsync(SHUTDOWN_DEADLINE_MS)
      expect(kill).not.toHaveBeenCalled()
    } finally {
      kill.mockRestore()
    }
  })

  it('exits once, whatever else fires after', async () => {
    const h = harness()
    h.stdin.emit('end')
    await settle()
    h.proc.emit('SIGTERM')
    await vi.advanceTimersByTimeAsync(SHUTDOWN_DEADLINE_MS)
    expect(h.exits).toEqual([0])
  })
})
