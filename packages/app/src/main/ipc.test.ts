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

const { registerIpc } = await import('./ipc.js')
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

beforeEach(() => {
  handlers.clear()
  host = new FakeHost()
  send = vi.fn()
  window = { webContents: { send } }
  registerIpc(host satisfies IpcHost, settings, () => window as never)
})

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
