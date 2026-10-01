import { describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS, IPC_EVENT_CHANNEL, type IpcEvent } from '../shared/ipc-contract.js'
import { type BridgeIpc, createBridge } from './bridge.js'

/** The preload's view of ipcRenderer + webUtils, recorded — no Electron. */
function fakes() {
  const listeners = new Map<string, Set<(event: unknown, payload: IpcEvent) => void>>()
  const ipc = {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => ({ channel, args })),
    on: vi.fn((channel: string, listener: (event: unknown, payload: IpcEvent) => void) => {
      const set = listeners.get(channel) ?? new Set()
      set.add(listener)
      listeners.set(channel, set)
    }),
    off: vi.fn((channel: string, listener: (event: unknown, payload: IpcEvent) => void) => {
      listeners.get(channel)?.delete(listener)
    }),
  } satisfies BridgeIpc
  const webUtils = { getPathForFile: vi.fn((file: File) => `/Users/me/${file.name}`) }
  const send = (channel: string, payload: IpcEvent) => {
    for (const listener of listeners.get(channel) ?? []) listener({ sender: 'ipc' }, payload)
  }
  return { ipc, webUtils, send, bridge: createBridge(ipc, webUtils) }
}

describe('preload bridge: invoke channel allowlist', () => {
  it.each(IPC_CHANNELS)('passes %s through to ipcRenderer.invoke', async (channel) => {
    const { ipc, bridge } = fakes()
    const invoke = bridge.invoke as (channel: string, ...args: unknown[]) => Promise<unknown>
    await expect(invoke(channel, 'arg')).resolves.toEqual({ channel, args: ['arg'] })
    expect(ipc.invoke).toHaveBeenCalledExactlyOnceWith(channel, 'arg')
  })

  it('carries an engine command to sc:engine unchanged', async () => {
    const { ipc, bridge } = fakes()
    const cmd = { op: 'noteOn', note: 60, velocity: 80, source: 'typing' } as const
    await bridge.invoke('sc:engine', cmd)
    expect(ipc.invoke).toHaveBeenCalledExactlyOnceWith('sc:engine', cmd)
  })

  // 'sc:nope' passed the old `startsWith('sc:')` check; the others pass an `in` check.
  it.each([
    'sc:nope',
    'sc:engine ',
    'SC:ENGINE',
    'usyn:event',
    'constructor',
    'toString',
    '__proto__',
    'hasOwnProperty',
    '',
  ])('rejects %j without reaching main', async (channel) => {
    const { ipc, bridge } = fakes()
    const invoke = bridge.invoke as (channel: string) => Promise<unknown>
    await expect(invoke(channel)).rejects.toThrow(/unknown IPC channel/)
    expect(ipc.invoke).not.toHaveBeenCalled()
  })

  it('rejects a channel that is not a string', async () => {
    const { ipc, bridge } = fakes()
    const invoke = bridge.invoke as (channel: unknown) => Promise<unknown>
    for (const channel of [42, null, undefined, { toString: () => 'sc:boot' }]) {
      await expect(invoke(channel)).rejects.toThrow(/unknown IPC channel/)
    }
    expect(ipc.invoke).not.toHaveBeenCalled()
  })

  it('lists every channel once', () => {
    expect(new Set(IPC_CHANNELS).size).toBe(IPC_CHANNELS.length)
    expect(IPC_CHANNELS).toContain('sc:engine')
  })
})

describe('preload bridge: events', () => {
  it('delivers each main-process event payload to the callback until unsubscribed', () => {
    const { ipc, send, bridge } = fakes()
    const received: IpcEvent[] = []
    const unsubscribe = bridge.onEvent((event) => received.push(event))

    const event: IpcEvent = { kind: 'post', line: 'hello' }
    send(IPC_EVENT_CHANNEL, event)
    send('some:other', { kind: 'post', line: 'not for the bridge' })
    unsubscribe()
    send(IPC_EVENT_CHANNEL, { kind: 'post', line: 'after unsubscribe' })

    expect(received).toEqual([event])
    expect(ipc.off).toHaveBeenCalledWith(IPC_EVENT_CHANNEL, ipc.on.mock.calls[0]?.[1])
  })
})

describe('preload bridge: pathForFile', () => {
  it("returns the dropped file's path from webUtils.getPathForFile (File.path is gone)", () => {
    const { webUtils, bridge } = fakes()
    const file = new File(['RIFF'], 'voice.wav')
    expect(bridge.pathForFile(file)).toBe('/Users/me/voice.wav')
    expect(webUtils.getPathForFile).toHaveBeenCalledExactlyOnceWith(file)
  })
})
