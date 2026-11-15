import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'

const deviceSchema = z.strictObject({
  id: z.string().min(1),
  /** What Settings shows; never taken from the browser. */
  name: z.string().min(1).max(80),
  /** The iPad's USB serial, as the Mac read it on plug-in; null when it could not. */
  usbSerial: z.string().min(1).max(200).nullable(),
  /** sha256 of the browser's cookie token, hex. The token itself is never stored. */
  tokenSha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** "Always for this iPad": plugging it in turns the surface on with no question. */
  always: z.boolean(),
  approvedAt: z.number(),
  lastSeenAt: z.number(),
})
const fileSchema = z.strictObject({ version: z.literal(1), devices: z.array(deviceSchema) })

/** A remembered iPad: its USB serial and its browser's cookie, hashed (#106). */
export type SurfaceDevice = z.infer<typeof deviceSchema>
/** What Settings and the notice may see of one: never the hash. */
export type SurfaceDeviceInfo = Omit<SurfaceDevice, 'tokenSha256'>

function sha256Hex(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/**
 * The remembered iPads, in `<support dir>/surfaces.json` (mode 0600). Never in
 * the audio dir (any local user writes there through scsynth) and never in the
 * run dir (per session). A file that can't be read or parsed counts as empty:
 * every iPad pairs again, nothing is let in.
 */
export class SurfaceDevices {
  readonly #path: string
  #devices: SurfaceDevice[]
  readonly #now: () => number

  private constructor(path: string, devices: SurfaceDevice[], now: () => number) {
    this.#path = path
    this.#devices = devices
    this.#now = now
  }

  static open(path: string, now: () => number = Date.now): SurfaceDevices {
    let devices: SurfaceDevice[] = []
    try {
      devices = fileSchema.parse(JSON.parse(readFileSync(path, 'utf8'))).devices
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        const reason = err instanceof Error ? err.message : String(err)
        console.error(`[usyn] cannot read ${path} (${reason}); no iPad is remembered`)
      }
    }
    return new SurfaceDevices(path, devices, now)
  }

  list(): SurfaceDeviceInfo[] {
    return this.#devices.map(({ tokenSha256: _hash, ...info }) => info)
  }

  /** The remembered iPad with this USB serial, if any. */
  bySerial(usbSerial: string): SurfaceDeviceInfo | null {
    return this.list().find((device) => device.usbSerial === usbSerial) ?? null
  }

  /**
   * Remember a browser: returns its record and the cookie token, the only time
   * the token exists outside the browser. An earlier record with the same USB
   * serial is replaced (the iPad's Safari lost its cookie and paired again).
   */
  add(input: { name: string; usbSerial: string | null; always: boolean }): {
    device: SurfaceDeviceInfo
    token: string
    /** The ids of the records this one replaced. */
    replaced: string[]
  } {
    const token = randomBytes(32).toString('base64url')
    const at = this.#now()
    const device: SurfaceDevice = {
      id: randomUUID(),
      name: input.name,
      usbSerial: input.usbSerial,
      tokenSha256: sha256Hex(token),
      always: input.always,
      approvedAt: at,
      lastSeenAt: at,
    }
    const same = (d: SurfaceDevice) => input.usbSerial !== null && d.usbSerial === input.usbSerial
    const replaced = this.#devices.filter(same).map((d) => d.id)
    this.#devices = [...this.#devices.filter((d) => !same(d)), device]
    this.#save()
    const { tokenSha256: _hash, ...info } = device
    return { device: info, token, replaced }
  }

  /** The device whose cookie this is, or null. Every hash is compared, in constant time each. */
  verify(token: unknown): SurfaceDeviceInfo | null {
    if (typeof token !== 'string' || token.length === 0 || token.length > 200) return null
    const given = Buffer.from(sha256Hex(token), 'hex')
    let found: SurfaceDevice | null = null
    for (const device of this.#devices) {
      if (timingSafeEqual(given, Buffer.from(device.tokenSha256, 'hex'))) found = device
    }
    if (!found) return null
    const { tokenSha256: _hash, ...info } = found
    return info
  }

  /** A connection from it just now. */
  seen(id: string): void {
    this.#patch(id, { lastSeenAt: this.#now() })
  }

  setAlways(id: string, always: boolean): void {
    this.#patch(id, { always })
  }

  /** Forget one: its cookie no longer opens anything. False when it was not there. */
  forget(id: string): boolean {
    const before = this.#devices.length
    this.#devices = this.#devices.filter((device) => device.id !== id)
    if (this.#devices.length === before) return false
    this.#save()
    return true
  }

  #patch(id: string, patch: Partial<SurfaceDevice>): void {
    if (!this.#devices.some((device) => device.id === id)) return
    this.#devices = this.#devices.map((device) =>
      device.id === id ? { ...device, ...patch } : device,
    )
    this.#save()
  }

  #save(): void {
    // Whole file, written beside it and renamed over it: never a half-written list.
    const body = JSON.stringify({ version: 1, devices: this.#devices }, null, 2)
    const tmp = `${this.#path}.tmp`
    try {
      mkdirSync(dirname(this.#path), { recursive: true })
      writeFileSync(tmp, body, { mode: 0o600 })
      renameSync(tmp, this.#path)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      console.error(
        `[usyn] cannot save ${this.#path} (${reason}); remembered iPads last until quit`,
      )
    }
  }
}
