/**
 * The control surface page's link to the Mac (#98): `window.usyn` over a
 * WebSocket instead of Electron IPC, and the page's connection state. The
 * server side is `main/surface/surface-server.ts`; the two agree on the paths,
 * the frames and the close codes below.
 *
 * - `looking`: no socket (the cable is out, or the link is still coming up).
 * - `answer`: the Mac does not know this browser yet; it shows the same
 *   4-digit code and waits for "They match".
 * - `connected`: calls and events flow.
 * - `off`: the Mac closed the surface on purpose (the app quit).
 *
 * A page that was connected and connects again reloads: it mirrors the
 * instrument afresh from a snapshot, so nothing missed while away is lost.
 */
import type { SequencedEvent, UsynBridge } from '../../../shared/ipc-contract.js'

// The next four are the server's (`main/surface/surface-server.ts`): the renderer can't
// import main, so they are copied, and `surface-link.test.ts` holds them equal.
export const SURFACE_SOCKET_PATH = '/socket'
export const SURFACE_CLAIM_PATH = '/pair/claim'
/** The Mac turned the surface off (app quit): say so, don't just look for it. */
export const CLOSE_OFF = 4410
/** How often the Mac says it is there, and how long without a frame means it is not. */
export const BEAT_MS = 2000
export const SILENCE_MS = 6000
export const RETRY_MS = 1000

export type LinkState =
  | { readonly phase: 'looking' }
  | {
      readonly phase: 'answer'
      /** Null until the Mac sends it. */
      readonly code: string | null
      /** `denied`: the Mac said no (ask again by hand). `busy`: another browser is pairing. */
      readonly note: 'denied' | 'busy' | null
    }
  | { readonly phase: 'connected' }
  | { readonly phase: 'off' }

/** The slice of a browser WebSocket the link uses (tests pass a fake). */
export interface LinkSocket {
  send(data: string): void
  close(): void
  onopen: (() => void) | null
  onmessage: ((message: { data: unknown }) => void) | null
  onclose: ((event: { code: number }) => void) | null
}

export interface LinkDeps {
  /** `ws://<this page's host>/socket`. */
  readonly socketUrl: string
  openSocket(url: string): LinkSocket
  /** POST the ticket to the claim path, same-origin; true when the cookie was set. */
  claim(ticket: string): Promise<boolean>
  /** Load the page again (a reconnect mirrors afresh). */
  reload(): void
  setTimeout(run: () => void, ms: number): unknown
  clearTimeout(timer: unknown): void
}

interface Waiting {
  resolve(value: unknown): void
  reject(err: Error): void
}

export class SurfaceLink {
  readonly #deps: LinkDeps
  #state: LinkState = { phase: 'looking' }
  readonly #stateListeners = new Set<() => void>()
  readonly #eventListeners = new Set<(event: SequencedEvent) => void>()
  readonly #waiting = new Map<number, Waiting>()
  #socket: LinkSocket | null = null
  #nextId = 1
  #everConnected = false
  #mac: string | null = null
  #silence: unknown = null
  #retry: unknown = null
  #started = false

  constructor(deps: LinkDeps) {
    this.#deps = deps
  }

  get state(): LinkState {
    return this.#state
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#stateListeners.add(listener)
    return () => {
      this.#stateListeners.delete(listener)
    }
  }

  getState = (): LinkState => this.#state

  /** The Mac's name as it gave it ("borg"); null before it has, or when it has none. */
  get mac(): string | null {
    return this.#mac
  }

  start(): void {
    if (this.#started) return
    this.#started = true
    this.#connect()
  }

  /** After the Mac said no: ask it again. */
  askAgain(): void {
    if (this.#state.phase !== 'answer' || this.#state.note !== 'denied') return
    this.#set({ phase: 'looking' })
    this.#connect()
  }

  /** The bridge the renderer's `usyn` facade calls through. */
  readonly bridge: UsynBridge = {
    invoke: ((channel: string, ...args: unknown[]) =>
      this.#invoke(channel, args)) as UsynBridge['invoke'],
    onEvent: (callback) => {
      this.#eventListeners.add(callback)
      return () => {
        this.#eventListeners.delete(callback)
      }
    },
    // No file ever leaves the iPad for the Mac.
    pathForFile: () => '',
  }

  #invoke(channel: string, args: unknown[]): Promise<unknown> {
    const socket = this.#socket
    if (!socket || this.#state.phase !== 'connected') {
      return Promise.reject(new Error('not connected to the Mac'))
    }
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject })
      try {
        socket.send(JSON.stringify({ id, channel, args }))
      } catch (err) {
        this.#waiting.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  #set(state: LinkState): void {
    this.#state = state
    for (const listener of [...this.#stateListeners]) listener()
  }

  #connect(): void {
    this.#deps.clearTimeout(this.#retry)
    this.#retry = null
    const socket = this.#deps.openSocket(this.#deps.socketUrl)
    this.#socket = socket
    let opened = false
    socket.onopen = () => {
      opened = true
      this.#heard(socket)
    }
    socket.onmessage = (message) => {
      if (this.#socket !== socket) return
      this.#heard(socket)
      if (typeof message.data !== 'string') return
      let frame: Record<string, unknown>
      try {
        frame = JSON.parse(message.data) as Record<string, unknown>
      } catch {
        return
      }
      this.#onFrame(socket, frame)
    }
    socket.onclose = (event) => {
      if (this.#socket !== socket) return
      this.#socket = null
      this.#deps.clearTimeout(this.#silence)
      for (const waiting of this.#waiting.values()) {
        waiting.reject(new Error('the connection to the Mac was lost'))
      }
      this.#waiting.clear()
      // A denied pairing stays on screen until the user asks again.
      if (this.#state.phase === 'answer' && this.#state.note === 'denied') return
      // After the Mac said it closed, a retry that never opens changes nothing:
      // the page keeps saying so until the Mac is back.
      const stillOff = this.#state.phase === 'off' && !opened
      if (event.code === CLOSE_OFF || stillOff) this.#set({ phase: 'off' })
      else this.#set({ phase: 'looking' })
      this.#retry = this.#deps.setTimeout(() => this.#connect(), RETRY_MS)
    }
  }

  /** Any frame proves the Mac is there; SILENCE_MS without one and the socket is dropped. */
  #heard(socket: LinkSocket): void {
    this.#deps.clearTimeout(this.#silence)
    this.#silence = this.#deps.setTimeout(() => {
      // A pulled cable sends no close: end it here, as a lost link.
      if (this.#socket !== socket) return
      socket.onclose?.({ code: 1006 })
      socket.close()
    }, SILENCE_MS)
  }

  #onFrame(socket: LinkSocket, frame: Record<string, unknown>): void {
    if ('event' in frame) {
      const event = frame.event as SequencedEvent
      for (const listener of [...this.#eventListeners]) listener(event)
      return
    }
    if (typeof frame.id === 'number') {
      const waiting = this.#waiting.get(frame.id)
      if (!waiting) return
      this.#waiting.delete(frame.id)
      if (frame.ok === true) waiting.resolve(frame.result)
      else waiting.reject(new Error(typeof frame.error === 'string' ? frame.error : 'refused'))
      return
    }
    const hello = frame.hello as { paired?: unknown; mac?: unknown } | undefined
    if (hello) {
      if (hello.paired === true) {
        if (this.#everConnected) {
          this.#deps.reload()
          return
        }
        this.#everConnected = true
        this.#mac = typeof hello.mac === 'string' ? hello.mac : null
        this.#set({ phase: 'connected' })
      } else {
        this.#set({ phase: 'answer', code: null, note: null })
        socket.send(JSON.stringify({ pair: true }))
      }
      return
    }
    const pairing = frame.pairing as { code?: unknown } | undefined
    if (pairing && typeof pairing.code === 'string') {
      this.#set({ phase: 'answer', code: pairing.code, note: null })
      return
    }
    const claim = frame.claim as { ticket?: unknown } | undefined
    if (claim && typeof claim.ticket === 'string') {
      // The cookie is set by the answer; the socket then closes and the retry connects with it.
      this.#deps
        .claim(claim.ticket)
        .then(
          (ok) => ok,
          () => false,
        )
        .then((ok) => {
          if (ok) return
          // No cookie came back: start over rather than wait for the pairing to time out.
          console.error('[usyn] could not finish pairing with the Mac; asking again')
          socket.close()
        })
      return
    }
    if (frame.unpaired === 'denied') {
      this.#set({ phase: 'answer', code: null, note: 'denied' })
    } else if (frame.unpaired === 'busy') {
      this.#set({ phase: 'answer', code: null, note: 'busy' })
      // Not this browser's pairing: look again shortly.
      socket.close()
    }
  }
}

/** The link for the page it runs in. */
export function browserLink(): SurfaceLink {
  return new SurfaceLink({
    socketUrl: `ws://${location.host}${SURFACE_SOCKET_PATH}`,
    // A browser WebSocket's handlers take full DOM events; the link reads `data` and `code` only.
    openSocket: (url) => new WebSocket(url) as unknown as LinkSocket,
    claim: async (ticket) => {
      const response = await fetch(SURFACE_CLAIM_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ticket }),
        credentials: 'same-origin',
      })
      return response.ok
    },
    reload: () => location.reload(),
    setTimeout: (run, ms) => window.setTimeout(run, ms),
    clearTimeout: (timer) => window.clearTimeout(timer as number | undefined),
  })
}
