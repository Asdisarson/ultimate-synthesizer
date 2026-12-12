import { EventEmitter } from 'node:events'
import { z } from 'zod'
import type { SurfaceNotice, SurfaceRequest, SurfaceStatus } from '../../shared/ipc-contract.js'
import type { CableState } from './cable-watcher.js'
import type { SurfaceDevices } from './surface-devices.js'
import type { PairingRequest, SurfaceServerOptions } from './surface-server.js'

/** `sc:surface`'s request, checked in main: the window is untrusted input too. */
export const surfaceRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('get') }),
  z.strictObject({ action: z.literal('yes'), always: z.boolean() }),
  z.strictObject({ action: z.literal('no') }),
  z.strictObject({ action: z.literal('off') }),
  z.strictObject({ action: z.literal('approve'), code: z.string().regex(/^\d{4}$/) }),
  z.strictObject({ action: z.literal('deny'), code: z.string().regex(/^\d{4}$/) }),
  z.strictObject({ action: z.literal('setAlways'), id: z.string().min(1), always: z.boolean() }),
  z.strictObject({ action: z.literal('forget'), id: z.string().min(1) }),
])

/** The slice of SurfaceServer the controller drives (tests pass a fake). */
export interface RunningSurface {
  readonly address: string
  readonly url: string
  forget(deviceId: string): void
  close(): Promise<void>
}

/** What the controller decides per start; the rest of the server's options are main's (`index.ts`). */
export type SurfaceStart = Pick<
  SurfaceServerOptions,
  'address' | 'usbSerial' | 'deviceName' | 'always' | 'onPairing' | 'onConnections'
>

export interface SurfaceControllerDeps {
  /** The cable: its state now, and `change` when it moves (`CableWatcher`). */
  readonly cable: {
    readonly state: CableState
    on(event: 'change', listener: (state: CableState) => void): unknown
  }
  readonly devices: SurfaceDevices
  /** Start the surface server on the cable's address. Rejects when it can't (port taken). */
  startServer(start: SurfaceStart): Promise<RunningSurface>
  readonly log?: (line: string) => void
}

/**
 * The control surface's switch (#98, #106). Nothing listens until an iPad is on
 * the cable and the user said Yes on the Mac (or that iPad is remembered with
 * "Always"); the server then runs on the cable's address, follows it when it
 * changes, and stops when the iPad is unplugged. Emits `change` with the status
 * the Mac window shows.
 */
export class SurfaceController extends EventEmitter<{ change: [SurfaceStatus] }> {
  readonly #deps: SurfaceControllerDeps
  #cable: CableState
  /** The user said Yes for the plugged-in iPad, or it is remembered with Always. */
  #wanted = false
  /** "Not now" or "Stop using": no notice until the iPad is plugged in again. */
  #declined = false
  /** The notice's "Always for this iPad" as last given: what a pairing records. */
  #always = false
  #server: RunningSurface | null = null
  #pairing: PairingRequest | null = null
  #connections = 0
  #failed: string | null = null
  /** Starts and stops run one after another, never across each other. */
  #work: Promise<void> = Promise.resolve()
  #disposed = false

  constructor(deps: SurfaceControllerDeps) {
    super()
    this.#deps = deps
    this.#cable = { ipad: null, address: null }
    deps.cable.on('change', (state) => this.#onCable(state))
    this.#onCable(deps.cable.state)
  }

  status(): SurfaceStatus {
    return {
      notice: this.#notice(),
      remembered: this.#deps.devices
        .list()
        .map(({ id, name, always, lastSeenAt }) => ({ id, name, always, lastSeenAt })),
    }
  }

  /** One request from the Mac window (already parsed by `surfaceRequestSchema`). */
  request(request: SurfaceRequest): SurfaceStatus {
    const ipad = this.#cable.ipad
    switch (request.action) {
      case 'get':
        return this.status()
      case 'yes': {
        if (!ipad) break
        this.#wanted = true
        this.#declined = false
        this.#failed = null
        this.#always = request.always
        const known = this.#deps.devices.bySerial(ipad.serial)
        if (known) this.#deps.devices.setAlways(known.id, request.always)
        this.#log(`the user chose to use '${ipad.name}' as a control surface`)
        break
      }
      case 'no':
      case 'off':
        this.#wanted = false
        this.#declined = true
        // Dismissing a failure takes it down too.
        this.#failed = null
        if (ipad) {
          this.#log(
            request.action === 'off'
              ? `the user stopped using '${ipad.name}'; the control surface is off`
              : `the user chose not to use '${ipad.name}'`,
          )
        }
        break
      case 'approve':
        // Only the pairing the user saw: a newer one has another code.
        if (this.#pairing?.code === request.code) this.#pairing.approve()
        break
      case 'deny':
        if (this.#pairing?.code === request.code) this.#pairing.deny()
        break
      case 'setAlways':
        this.#deps.devices.setAlways(request.id, request.always)
        // The plugged-in iPad's own pairing reads `#always` when it re-pairs.
        if (ipad && this.#deps.devices.bySerial(ipad.serial)?.id === request.id) {
          this.#always = request.always
        }
        this.#log(`"Always" was turned ${request.always ? 'on' : 'off'} for a remembered iPad`)
        break
      case 'forget':
        if (this.#deps.devices.forget(request.id)) {
          this.#server?.forget(request.id)
          this.#log('a remembered iPad was forgotten')
        }
        break
    }
    this.#reconcile()
    return this.#changed()
  }

  /** The app is quitting: the surface goes off for good. */
  async dispose(): Promise<void> {
    this.#disposed = true
    this.#reconcile()
    await this.#work
  }

  #log(line: string): void {
    ;(this.#deps.log ?? console.error)(`[usyn] ${line}`)
  }

  #onCable(next: CableState): void {
    const prev = this.#cable
    this.#cable = next
    if (prev.ipad?.serial !== next.ipad?.serial) {
      // Another iPad, or none: every answer was for the one before.
      this.#declined = false
      this.#failed = null
      this.#pairing = null
      this.#connections = 0
      const known = next.ipad ? this.#deps.devices.bySerial(next.ipad.serial) : null
      this.#always = known?.always ?? false
      this.#wanted = known?.always === true
      if (next.ipad) {
        this.#log(
          this.#wanted
            ? `'${next.ipad.name}' is on the cable; it is remembered, so the surface turns on`
            : `'${next.ipad.name}' is on the cable; asking whether to use it`,
        )
      } else if (prev.ipad) {
        this.#log(`'${prev.ipad.name}' was unplugged; the control surface is off`)
      }
    }
    if (prev.ipad?.serial === next.ipad?.serial && prev.address !== next.address && next.ipad) {
      this.#log(
        next.address
          ? `the cable's link is up at ${next.address}`
          : "the cable's link went down; the surface waits for it",
      )
    }
    this.#reconcile()
    this.#changed()
  }

  /** The address the server should be on now; null: off. */
  #target(): string | null {
    if (this.#disposed || !this.#wanted || !this.#cable.ipad) return null
    return this.#cable.address
  }

  /** Bring the server to the target, after whatever start or stop is already running. */
  #reconcile(): void {
    this.#work = this.#work.then(async () => {
      // The target is read here, not when asked: only the latest one matters.
      for (;;) {
        const target = this.#target()
        if ((this.#server?.address ?? null) === target) return
        if (this.#server) {
          const server = this.#server
          this.#server = null
          this.#pairing = null
          this.#connections = 0
          await server.close().catch((err: unknown) => {
            this.#log(
              `the surface server did not close cleanly: ${err instanceof Error ? err.message : err}`,
            )
          })
          this.#changed()
          continue
        }
        const ipad = this.#cable.ipad
        if (!target || !ipad) return
        try {
          this.#server = await this.#deps.startServer({
            address: target,
            usbSerial: ipad.serial,
            deviceName: ipad.name,
            always: () => this.#always,
            onPairing: (request) => {
              this.#pairing = request
              this.#changed()
            },
            onConnections: (count) => {
              this.#connections = count
              this.#changed()
            },
          })
          this.#failed = null
        } catch (err) {
          // No other port is tried: the bookmark and the cookie are for this one.
          this.#failed = err instanceof Error ? err.message : String(err)
          this.#wanted = false
          this.#log(`the control surface could not start: ${this.#failed}`)
        }
        this.#changed()
      }
    })
  }

  #notice(): SurfaceNotice | null {
    const ipad = this.#cable.ipad
    if (!ipad || this.#disposed) return null
    const name = ipad.name
    if (this.#failed) return { kind: 'failed', ipad: name, reason: this.#failed }
    if (this.#declined) return null
    if (!this.#wanted) return { kind: 'ask', ipad: name }
    if (!this.#server) return { kind: 'linking', ipad: name }
    if (this.#pairing) return { kind: 'pairing', ipad: name, code: this.#pairing.code }
    if (this.#connections > 0) return { kind: 'connected', ipad: name }
    // The address is shown until this iPad's browser has paired once.
    const paired = this.#deps.devices.bySerial(ipad.serial) !== null
    return { kind: 'ready', ipad: name, url: paired ? null : this.#server.url }
  }

  #changed(): SurfaceStatus {
    const status = this.status()
    this.emit('change', status)
    return status
  }
}
