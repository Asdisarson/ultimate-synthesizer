import { EventEmitter } from 'node:events'
import { TypedEmitter } from '@usyn/sc-core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS, IPC_EVENT_CHANNEL, type IpcEvent } from '../shared/ipc-contract.js'

/** ipcMain.handle, recorded: channel → handler. */
const handlers = vi.hoisted(
  () => new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
)
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      if (handlers.has(channel)) throw new Error(`second handler for ${channel}`)
      handlers.set(channel, handler)
    },
  },
}))

const { registerIpc, releaseNotesWhenRendererGone } = await import('./ipc.js')
type IpcHost = Parameters<typeof registerIpc>[0]

class FakeHost extends TypedEmitter<{ event: (event: IpcEvent) => void }> {
  boot = vi.fn(async () => ({}) as never)
  quit = vi.fn(async () => ({}) as never)
  eval = vi.fn(async () => ({}) as never)
  stopAll = vi.fn(async () => {})
  setVolume = vi.fn()
  record = vi.fn(async () => ({}) as never)
  getState = vi.fn(() => ({}) as never)
  postLog = vi.fn(() => [])
  engine = vi.fn(async (cmd: unknown) => ({ ran: cmd }) as never)

  trigger(event: IpcEvent): void {
    this.emit('event', event)
  }
}

const settings = { get: vi.fn(() => ({}) as never), update: vi.fn(() => ({}) as never) }
const RENDERER = { sender: 'renderer' }

let host: FakeHost
let send: ReturnType<typeof vi.fn>
let window: { webContents: { send: typeof send } } | null
let rendererNotes: ReturnType<typeof registerIpc>

beforeEach(() => {
  handlers.clear()
  host = new FakeHost()
  send = vi.fn()
  window = { webContents: { send } }
  rendererNotes = registerIpc(host satisfies IpcHost, settings, () => window as never)
})

/** An engine command from the renderer, through the real sc:engine handler. */
function fromRenderer(cmd: Record<string, unknown>): Promise<unknown> {
  return Promise.resolve(handlers.get('sc:engine')?.(RENDERER, cmd))
}

/** The releaseSource commands the host was sent (from call `from` on), in order. */
function releasedSources(from = 0): unknown[] {
  return host.engine.mock.calls
    .slice(from)
    .map(([cmd]) => cmd as { op?: string; source?: string })
    .filter((cmd) => cmd.op === 'releaseSource')
    .map((cmd) => cmd.source)
}

describe('registerIpc', () => {
  it('handles exactly the channels the preload allows — none unhandled, none unreachable', () => {
    expect([...handlers.keys()].sort()).toEqual([...IPC_CHANNELS].sort())
  })

  it('sc:engine hands the (untrusted) command to the host as sent and returns its result', async () => {
    const cmd = { op: 'select', engine: 'fm' }
    await expect(handlers.get('sc:engine')?.(RENDERER, cmd)).resolves.toEqual({ ran: cmd })
    expect(host.engine).toHaveBeenCalledExactlyOnceWith(cmd)
  })

  it('pushes host events — engine and voices included — to the window', () => {
    const events: IpcEvent[] = [
      { kind: 'engine', state: { activeEngine: 'fm' } as never },
      { kind: 'voices', voices: [] },
      { kind: 'post', line: 'x' },
    ]
    for (const event of events) host.trigger(event)
    expect(send.mock.calls).toEqual(events.map((event) => [IPC_EVENT_CHANNEL, event]))
  })

  it('drops events while there is no window', () => {
    window = null
    expect(() => host.trigger({ kind: 'voices', voices: [] })).not.toThrow()
    expect(send).not.toHaveBeenCalled()
  })
})

describe('renderer notes (stuck-note safety when the renderer dies)', () => {
  it('releases every source the renderer played notes on — and only those', async () => {
    await fromRenderer({ op: 'noteOn', note: 60, velocity: 100, source: 'typing' })
    await fromRenderer({ op: 'noteOn', note: 64, velocity: 90, source: 'midi:IAC Bus 1' })
    await fromRenderer({ op: 'noteOn', note: 62, velocity: 100, source: 'typing' })
    await fromRenderer({ op: 'noteOff', note: 60, source: 'typing' })
    await fromRenderer({ op: 'select', engine: 'fm' })
    // An MCP client's notes reach the host over the WS, never this channel: not released.
    await rendererNotes.releaseAll()
    expect(releasedSources()).toEqual(['typing', 'midi:IAC Bus 1'])
  })

  it('a source is the renderer’s from the moment its noteOn is sent, not once the host answers', async () => {
    // A crash while the host is still on the command must not leave its note behind.
    let answer = (_value: never) => {}
    host.engine.mockImplementationOnce(
      () =>
        new Promise<never>((resolve) => {
          answer = resolve
        }),
    )
    const pending = fromRenderer({ op: 'noteOn', note: 60, velocity: 100, source: 'typing' })
    await rendererNotes.releaseAll()
    expect(releasedSources()).toEqual(['typing'])
    answer({} as never)
    await pending
  })

  it('a noteOff alone (no noteOn from the renderer) names no source', async () => {
    await fromRenderer({ op: 'noteOff', note: 60, source: 'mcp' })
    await fromRenderer({ op: 'releaseSource', source: 'midi:a' })
    const sent = host.engine.mock.calls.length
    await rendererNotes.releaseAll()
    expect(releasedSources(sent)).toEqual([])
  })

  it('a note command the host refused names no source', async () => {
    host.engine.mockImplementationOnce(async () => {
      throw new Error('invalid command')
    })
    await expect(
      fromRenderer({ op: 'noteOn', note: 600, velocity: 100, source: 'typing' }),
    ).rejects.toThrow('invalid command')
    await rendererNotes.releaseAll()
    expect(releasedSources()).toEqual([])
  })

  it('one release that fails does not stop the others', async () => {
    await fromRenderer({ op: 'noteOn', note: 60, velocity: 100, source: 'typing' })
    await fromRenderer({ op: 'noteOn', note: 64, velocity: 90, source: 'midi:a' })
    host.engine.mockImplementationOnce(async () => {
      throw new Error('the instrument is disposed')
    })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(rendererNotes.releaseAll()).resolves.toBeUndefined()
    expect(releasedSources()).toEqual(['typing', 'midi:a'])
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('the instrument is disposed'))
    errors.mockRestore()
  })

  it('releases each source once: a second call has nothing left to release', async () => {
    await fromRenderer({ op: 'noteOn', note: 60, velocity: 100, source: 'typing' })
    await rendererNotes.releaseAll()
    await rendererNotes.releaseAll()
    expect(releasedSources()).toEqual(['typing'])
  })

  it('releaseNotesWhenRendererGone releases them on render-process-gone, and on nothing else', () => {
    const contents = new EventEmitter()
    const notes = { releaseAll: vi.fn(async () => {}) }
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    releaseNotesWhenRendererGone(contents, notes)
    contents.emit('did-finish-load')
    contents.emit('destroyed')
    expect(notes.releaseAll).not.toHaveBeenCalled()
    contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 11 })
    expect(notes.releaseAll).toHaveBeenCalledTimes(1)
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('crashed'))
    errors.mockRestore()
  })
})
