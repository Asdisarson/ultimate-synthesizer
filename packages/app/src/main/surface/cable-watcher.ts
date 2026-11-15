import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { networkInterfaces } from 'node:os'

/** An iPad on a USB cable, as the Mac's USB registry lists it. */
export interface CableIpad {
  /** Its USB serial: what "Always for this iPad" remembers it by. */
  readonly serial: string
  /** The product name ("iPad"). */
  readonly name: string
  /** The network interfaces the registry puts under it (`en11`); empty when it names none. */
  readonly interfaces: readonly string[]
}

/** What the cable carries now. */
export interface CableState {
  /** The plugged-in iPad; null when none is. The first, if there are several. */
  readonly ipad: Omit<CableIpad, 'interfaces'> | null
  /**
   * The Mac's IPv4 address on the cable's link, once it is up (about 20 s
   * after plug-in, and a new one on every plug-in, #102); null until then.
   */
  readonly address: string | null
}

const APPLE_VENDOR_ID = 1452
/** The limits `surface-devices.ts` stores a remembered iPad under. */
const MAX_NAME_CHARS = 80
const MAX_SERIAL_CHARS = 200

function field(block: string, key: string): string | null {
  const match = new RegExp(`"${key}" = "([^"\\n]*)"`).exec(block)
  return match ? (match[1] as string) : null
}

/**
 * The iPads in `ioreg -r -c IOUSBHostDevice -l -w0`: each USB device is a
 * block starting at column 0 (`+-o iPad@02100000  <class IOUSBHostDevice…`),
 * with its properties and its interfaces under it. An iPad is an Apple device
 * whose product name says so; one with no serial is left out (nothing to
 * remember it by).
 */
export function parseIpads(ioreg: string): CableIpad[] {
  const ipads: CableIpad[] = []
  for (const block of ioreg.split(/^(?=\+-o )/m)) {
    if (!/^\+-o [^\n]*<class IOUSBHostDevice[,>]/.test(block)) continue
    const name = field(block, 'USB Product Name')
    const serial = field(block, 'USB Serial Number')
    const vendor = /"idVendor" = (\d+)/.exec(block)
    if (!name || !serial || !/\biPad\b/.test(name)) continue
    // What a USB device says about itself is untrusted: a serial too long to be one is no iPad's.
    if (serial.length > MAX_SERIAL_CHARS) continue
    if (!vendor || Number(vendor[1]) !== APPLE_VENDOR_ID) continue
    const interfaces = [...block.matchAll(/"BSD Name" = "([a-z]+\d+)"/g)].map((m) => m[1] as string)
    ipads.push({
      serial,
      name: name.slice(0, MAX_NAME_CHARS),
      interfaces: [...new Set(interfaces)],
    })
  }
  return ipads
}

/** An interface's addresses, as `os.networkInterfaces()` gives them. */
export type Interfaces = Readonly<
  Record<
    string,
    readonly { family: string | number; address: string; internal: boolean }[] | undefined
  >
>

function linkLocalV4(name: string, interfaces: Interfaces): string | null {
  for (const info of interfaces[name] ?? []) {
    const v4 = info.family === 'IPv4' || info.family === 4
    if (v4 && !info.internal && info.address.startsWith('169.254.')) return info.address
  }
  return null
}

/**
 * The Mac's address on the iPad's cable: the link-local IPv4 address of an
 * interface the registry lists under the iPad. If the registry names none, the
 * one interface with a link-local address that was not there before the iPad
 * (`before`); with none or several such, null. It never guesses between two
 * links, and never returns an address that is not link-local.
 */
export function cableAddress(
  ipad: CableIpad,
  interfaces: Interfaces,
  before: ReadonlySet<string>,
): string | null {
  for (const name of ipad.interfaces) {
    const address = linkLocalV4(name, interfaces)
    if (address) return address
  }
  if (ipad.interfaces.length > 0) return null
  const fresh = Object.keys(interfaces)
    .filter((name) => !before.has(name))
    .map((name) => linkLocalV4(name, interfaces))
    .filter((address): address is string => address !== null)
  return fresh.length === 1 ? (fresh[0] as string) : null
}

export interface CableWatcherDeps {
  /** `ioreg -r -c IOUSBHostDevice -l -w0`. */
  readUsb(): Promise<string>
  readInterfaces(): Interfaces
  /** Calls `onChange` whenever the network setup may have changed; returns the stop. */
  watchNetwork(onChange: () => void): () => void
}

const IOREG = '/usr/sbin/ioreg'
const ROUTE = '/sbin/route'

/** The real thing: `ioreg`, `os.networkInterfaces()` and `route -n monitor`. No native module. */
export function systemCableDeps(log: (line: string) => void): CableWatcherDeps {
  return {
    readUsb: () =>
      new Promise((resolve, reject) => {
        execFile(
          IOREG,
          ['-r', '-c', 'IOUSBHostDevice', '-l', '-w0'],
          { maxBuffer: 16 * 1024 * 1024, timeout: 10_000 },
          (err, stdout) => (err ? reject(err) : resolve(stdout)),
        )
      }),
    readInterfaces: () => networkInterfaces(),
    watchNetwork: (onChange) => {
      // The kernel's routing socket reports an interface coming, going or
      // getting an address: an event, not a poll (Node has none for this).
      let child: ChildProcess | null = spawn(ROUTE, ['-n', 'monitor'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      child.stdout?.on('data', onChange)
      child.on('error', (err) => log(`cannot watch the network for an iPad: ${err.message}`))
      child.on('exit', () => {
        if (child) log('the network watch ended; a newly plugged-in iPad will not be noticed')
      })
      return () => {
        const running = child
        child = null
        running?.kill()
      }
    },
  }
}

/**
 * Watches for an iPad on a USB cable and for the Mac's address on its link
 * (#98). Event-driven: it reads the USB registry and the interfaces once at
 * start and again on each routing message, never on a timer. Emits `change`
 * with the new `CableState` when the iPad or the address changed.
 */
export class CableWatcher extends EventEmitter<{ change: [CableState] }> {
  readonly #deps: CableWatcherDeps
  #state: CableState = { ipad: null, address: null }
  /** The interfaces seen while no iPad was plugged in. */
  #before = new Set<string>()
  #stop: (() => void) | null = null
  #reading = false
  #again = false

  constructor(deps: CableWatcherDeps) {
    super()
    this.#deps = deps
  }

  get state(): CableState {
    return this.#state
  }

  start(): void {
    if (this.#stop) return
    this.#stop = this.#deps.watchNetwork(() => void this.refresh())
    void this.refresh()
  }

  stop(): void {
    this.#stop?.()
    this.#stop = null
  }

  /** Read the cable's state again; calls that arrive during a read fold into one more. */
  async refresh(): Promise<void> {
    if (this.#reading) {
      this.#again = true
      return
    }
    this.#reading = true
    try {
      do {
        this.#again = false
        await this.#read()
      } while (this.#again)
    } finally {
      this.#reading = false
    }
  }

  async #read(): Promise<void> {
    let ipad: CableIpad | null
    try {
      ipad = parseIpads(await this.#deps.readUsb())[0] ?? null
    } catch (err) {
      // The registry could not be read: say nothing is plugged in, never guess.
      console.error(
        `[usyn] cannot read the USB registry: ${err instanceof Error ? err.message : err}`,
      )
      ipad = null
    }
    let interfaces: Interfaces
    try {
      interfaces = this.#deps.readInterfaces()
    } catch (err) {
      // No interfaces, no address: the surface stays off rather than main throwing.
      console.error(
        `[usyn] cannot read the network interfaces: ${err instanceof Error ? err.message : err}`,
      )
      interfaces = {}
    }
    if (!ipad) this.#before = new Set(Object.keys(interfaces))
    const next: CableState = ipad
      ? {
          ipad: { serial: ipad.serial, name: ipad.name },
          address: cableAddress(ipad, interfaces, this.#before),
        }
      : { ipad: null, address: null }
    const prev = this.#state
    if (prev.ipad?.serial === next.ipad?.serial && prev.address === next.address) return
    this.#state = next
    this.emit('change', next)
  }
}
