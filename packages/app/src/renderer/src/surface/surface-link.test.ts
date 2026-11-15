import { describe, expect, it, vi } from 'vitest'
import * as server from '../../../main/surface/surface-server.js'
import type { SequencedEvent } from '../../../shared/ipc-contract.js'
import {
  BEAT_MS,
  CLOSE_OFF,
  type LinkSocket,
  RETRY_MS,
  SILENCE_MS,
  SURFACE_CLAIM_PATH,
  SURFACE_SOCKET_PATH,
  SurfaceLink,
} from './surface-link.js'

class FakeSocket implements LinkSocket {
  sent: unknown[] = []
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((message: { data: unknown }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  send(data: string): void {
    this.sent.push(JSON.parse(data))
  }
  close(): void {
    this.closed = true
  }
  frame(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }
  drop(code = 1006): void {
    this.onclose?.({ code })
  }
}

function setup() {
  vi.useFakeTimers()
  const sockets: FakeSocket[] = []
  const claim = vi.fn(async (_ticket: string) => true)
  const reload = vi.fn()
  const link = new SurfaceLink({
    socketUrl: 'ws://mac.local:47111/socket',
    openSocket: () => {
      const socket = new FakeSocket()
      sockets.push(socket)
      return socket
    },
    claim,
    reload,
    setTimeout: (run, ms) => setTimeout(run, ms),
    clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout | undefined),
  })
  link.start()
  const last = () => sockets[sockets.length - 1] as FakeSocket
  return { link, sockets, last, claim, reload }
}

describe("the page's copies of the server's constants", () => {
  it("equal the server's: the renderer cannot import main, so a test holds them", () => {
    expect(SURFACE_SOCKET_PATH).toBe(server.SURFACE_SOCKET_PATH)
    expect(SURFACE_CLAIM_PATH).toBe(server.SURFACE_CLAIM_PATH)
    expect(CLOSE_OFF).toBe(server.CLOSE_OFF)
    expect(BEAT_MS).toBe(server.BEAT_MS)
    expect(SILENCE_MS).toBe(3 * server.BEAT_MS)
  })
})

describe('SurfaceLink', () => {
  it("keeps the Mac's name from the hello, for the Connected note", () => {
    const { link, last } = setup()
    expect(link.mac).toBeNull()
    last().frame({ hello: { paired: true, mac: 'borg' } })
    expect(link.mac).toBe('borg')
  })

  it('starts over when the claim fails, rather than waiting for the pairing to time out', async () => {
    const { last, claim } = setup()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    claim.mockResolvedValueOnce(false)
    last().frame({ hello: { paired: false } })
    last().frame({ claim: { ticket: 'T' } })
    await vi.waitFor(() => expect(last().closed).toBe(true))
    vi.restoreAllMocks()
  })

  it('starts looking, and is connected once the Mac knows the browser', () => {
    const { link, last } = setup()
    expect(link.state).toEqual({ phase: 'looking' })
    last().frame({ hello: { paired: true } })
    expect(link.state).toEqual({ phase: 'connected' })
  })

  it('asks to pair when the Mac does not know it, shows the code, and claims the ticket', () => {
    const { link, last, claim } = setup()
    last().frame({ hello: { paired: false } })
    expect(last().sent).toEqual([{ pair: true }])
    expect(link.state).toEqual({ phase: 'answer', code: null, note: null })
    last().frame({ pairing: { code: '0427' } })
    expect(link.state).toEqual({ phase: 'answer', code: '0427', note: null })
    last().frame({ claim: { ticket: 'T' } })
    expect(claim).toHaveBeenCalledWith('T')
  })

  it('connects again after the pairing socket closes, now with the cookie', () => {
    const { link, sockets, last } = setup()
    last().frame({ hello: { paired: false } })
    last().drop(4403)
    expect(link.state).toEqual({ phase: 'looking' })
    vi.advanceTimersByTime(RETRY_MS)
    expect(sockets).toHaveLength(2)
    last().frame({ hello: { paired: true } })
    expect(link.state).toEqual({ phase: 'connected' })
  })

  it('stays on "the Mac said no" until asked again', () => {
    const { link, sockets, last } = setup()
    last().frame({ hello: { paired: false } })
    last().frame({ unpaired: 'denied' })
    last().drop(4403)
    vi.advanceTimersByTime(RETRY_MS * 5)
    expect(link.state).toEqual({ phase: 'answer', code: null, note: 'denied' })
    expect(sockets).toHaveLength(1)
    link.askAgain()
    expect(sockets).toHaveLength(2)
  })

  it('looks again when another browser is pairing', () => {
    const { link, sockets, last } = setup()
    last().frame({ hello: { paired: false } })
    last().frame({ unpaired: 'busy' })
    expect(last().closed).toBe(true)
    last().drop(1000)
    expect(link.state).toEqual({ phase: 'looking' })
    vi.advanceTimersByTime(RETRY_MS)
    expect(sockets).toHaveLength(2)
  })

  it('sends a call and resolves or rejects it by id', async () => {
    const { link, last } = setup()
    last().frame({ hello: { paired: true } })
    const ok = link.bridge.invoke('sc:tapClock')
    const bad = link.bridge.invoke('sc:eval', 'x')
    expect(last().sent).toEqual([
      { id: 1, channel: 'sc:tapClock', args: [] },
      { id: 2, channel: 'sc:eval', args: ['x'] },
    ])
    last().frame({ id: 2, ok: false, error: 'sc:eval is not available from a control surface' })
    last().frame({ id: 1, ok: true, result: { bpm: 120 } })
    await expect(ok).resolves.toEqual({ bpm: 120 })
    await expect(bad).rejects.toThrow('not available')
  })

  it('refuses a call while not connected, and fails the waiting ones when the link drops', async () => {
    const { link, last } = setup()
    await expect(link.bridge.invoke('sc:tapClock')).rejects.toThrow('not connected')
    last().frame({ hello: { paired: true } })
    const waiting = link.bridge.invoke('sc:tapClock')
    last().drop()
    await expect(waiting).rejects.toThrow('lost')
  })

  it('passes events to every listener until it unsubscribes', () => {
    const { link, last } = setup()
    const heard: SequencedEvent[] = []
    const stop = link.bridge.onEvent((event) => heard.push(event))
    last().frame({ hello: { paired: true } })
    last().frame({ event: { kind: 'voices', voices: [], seq: 4 } })
    stop()
    last().frame({ event: { kind: 'voices', voices: [], seq: 5 } })
    expect(heard).toEqual([{ kind: 'voices', voices: [], seq: 4 }])
  })

  it('says the Mac app is closed when the Mac ends the surface, and keeps trying', () => {
    const { link, sockets, last } = setup()
    last().frame({ hello: { paired: true } })
    last().drop(CLOSE_OFF)
    expect(link.state).toEqual({ phase: 'off' })
    vi.advanceTimersByTime(RETRY_MS)
    expect(sockets).toHaveLength(2)
    // The retry finds nothing listening: still "closed", not "looking".
    last().drop(1006)
    expect(link.state).toEqual({ phase: 'off' })
    vi.advanceTimersByTime(RETRY_MS)
    expect(sockets).toHaveLength(3)
    // A socket that opened and then dropped is a lost link again.
    last().onopen?.()
    last().drop(1006)
    expect(link.state).toEqual({ phase: 'looking' })
  })

  it('drops a silent link (a pulled cable sends no close) and looks again', () => {
    const { link, sockets, last } = setup()
    last().frame({ hello: { paired: true } })
    vi.advanceTimersByTime(SILENCE_MS - 1)
    expect(link.state).toEqual({ phase: 'connected' })
    last().frame({ beat: 1 })
    vi.advanceTimersByTime(SILENCE_MS - 1)
    expect(link.state).toEqual({ phase: 'connected' })
    vi.advanceTimersByTime(1)
    expect(link.state).toEqual({ phase: 'looking' })
    expect(sockets[0]?.closed).toBe(true)
  })

  it('reloads the page when it connects a second time, to mirror afresh', () => {
    const { last, reload } = setup()
    last().frame({ hello: { paired: true } })
    last().drop()
    vi.advanceTimersByTime(RETRY_MS)
    last().frame({ hello: { paired: true } })
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
