import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type CableIpad,
  type CableState,
  CableWatcher,
  type CableWatcherDeps,
  cableAddress,
  type Interfaces,
  parseIpads,
} from './cable-watcher.js'

const DEVICE_CLASS =
  'class IOUSBHostDevice, id 0x10000644f, registered, matched, active, busy 0 (146 ms), retain 58'

/** One `ioreg -r -c IOUSBHostDevice -l -w0` device block, as the registry prints it. */
function deviceBlock(opts: {
  name: string
  vendor: number
  serial?: string
  bsd?: string[]
  /** An extra BSD name on a deeper child, to nest it. */
  deepBsd?: string[]
}): string {
  const lines = [
    `+-o ${opts.name}@02100000  <${DEVICE_CLASS}>`,
    '  |   {',
    `  |     "USB Product Name" = "${opts.name}"`,
    ...(opts.serial ? [`  |     "USB Serial Number" = "${opts.serial}"`] : []),
    `  |     "idVendor" = ${opts.vendor}`,
    '  |     "bDeviceClass" = 0',
    '  |   }',
    '  |',
    '  +-o IOUSBHostInterface@0  <class IOUSBHostInterface, id 0x100006450, registered, matched, active, busy 0 (1 ms), retain 8>',
    '    |   {',
    '    |     "bInterfaceNumber" = 0',
    '    |   }',
  ]
  for (const bsd of opts.bsd ?? []) {
    lines.push(
      '    |',
      '    +-o AppleUSBNCMData@1  <class AppleUSBNCMData, id 0x100006460, registered, matched, active, busy 0 (0 ms), retain 12>',
      '      |   {',
      `      |     "BSD Name" = "${bsd}"`,
      '      |   }',
    )
  }
  for (const bsd of opts.deepBsd ?? []) {
    lines.push(
      '      |',
      '      +-o IONetworkInterface  <class IOEthernetInterface, id 0x100006470, registered, matched, active, busy 0, retain 8>',
      '        |   {',
      `        |     "BSD Name" = "${bsd}"`,
      '        |   }',
    )
  }
  return `${lines.join('\n')}\n\n`
}

const IPAD_SERIAL = '00008110001A2B3C4D5E6F'
const ipadBlock = (extra: Partial<Parameters<typeof deviceBlock>[0]> = {}) =>
  deviceBlock({ name: 'iPad', vendor: 1452, serial: IPAD_SERIAL, ...extra })

describe('parseIpads', () => {
  it('finds an iPad with its serial, name and deduplicated BSD names', () => {
    const text = ipadBlock({ bsd: ['en11', 'en11'], deepBsd: ['en12'] })
    expect(parseIpads(text)).toEqual([
      { serial: IPAD_SERIAL, name: 'iPad', interfaces: ['en11', 'en12'] },
    ])
  })

  it('finds an iPad that names no interface', () => {
    expect(parseIpads(ipadBlock())).toEqual([{ serial: IPAD_SERIAL, name: 'iPad', interfaces: [] }])
  })

  it('ignores other Apple devices', () => {
    const text = deviceBlock({ name: 'AirPods Max USB Audio', vendor: 1452, serial: 'AIRPODS1' })
    expect(parseIpads(text)).toEqual([])
  })

  it('ignores a non-Apple device named iPad', () => {
    expect(parseIpads(deviceBlock({ name: 'iPad', vendor: 1133, serial: 'FAKE1' }))).toEqual([])
  })

  it('ignores an iPad block with no serial', () => {
    expect(parseIpads(deviceBlock({ name: 'iPad', vendor: 1452 }))).toEqual([])
  })

  it('returns two iPads in order', () => {
    const text =
      ipadBlock({ serial: 'FIRST', bsd: ['en11'] }) + ipadBlock({ serial: 'SECOND', bsd: ['en12'] })
    expect(parseIpads(text).map((i) => [i.serial, i.interfaces])).toEqual([
      ['FIRST', ['en11']],
      ['SECOND', ['en12']],
    ])
  })

  it('returns [] for empty text', () => {
    expect(parseIpads('')).toEqual([])
  })

  it("does not attribute another device's BSD name to the iPad", () => {
    const text =
      deviceBlock({ name: 'USB Ethernet', vendor: 3034, serial: 'ETH1', bsd: ['en7'] }) +
      ipadBlock({ bsd: ['en11'] }) +
      deviceBlock({ name: 'Dock', vendor: 1133, serial: 'DOCK1', bsd: ['en8'] })
    expect(parseIpads(text)).toEqual([{ serial: IPAD_SERIAL, name: 'iPad', interfaces: ['en11'] }])
  })

  it('does not take a block whose class is not IOUSBHostDevice', () => {
    const text = ipadBlock().replace('IOUSBHostDevice', 'IOUSBHostInterface')
    expect(parseIpads(text)).toEqual([])
  })
})

const v4 = (address: string) => ({ family: 'IPv4', address, internal: false })
const v6 = (address: string) => ({ family: 'IPv6', address, internal: false })

describe('cableAddress', () => {
  const ipad = (interfaces: string[]): CableIpad => ({ serial: 'S', name: 'iPad', interfaces })

  it('returns the link-local IPv4 of a listed interface', () => {
    const ifaces: Interfaces = { en11: [v6('fe80::1'), v4('169.254.10.5')] }
    expect(cableAddress(ipad(['en11']), ifaces, new Set())).toBe('169.254.10.5')
  })

  it('accepts a numeric family 4', () => {
    const ifaces: Interfaces = { en11: [{ family: 4, address: '169.254.1.2', internal: false }] }
    expect(cableAddress(ipad(['en11']), ifaces, new Set())).toBe('169.254.1.2')
  })

  it('ignores its IPv6 address', () => {
    const ifaces: Interfaces = { en11: [v6('fe80::1')] }
    expect(cableAddress(ipad(['en11']), ifaces, new Set())).toBeNull()
  })

  it('ignores a non-link-local IPv4', () => {
    const ifaces: Interfaces = { en11: [v4('192.168.1.4')] }
    expect(cableAddress(ipad(['en11']), ifaces, new Set())).toBeNull()
  })

  it('is null when the iPad lists interfaces but none is link-local, even if a fresh one is', () => {
    const ifaces: Interfaces = { en11: [v4('192.168.1.4')], en12: [v4('169.254.9.9')] }
    expect(cableAddress(ipad(['en11']), ifaces, new Set())).toBeNull()
  })

  it('with no listed interface, returns the single fresh link-local one', () => {
    const ifaces: Interfaces = {
      en0: [v4('192.168.1.4')],
      en5: [v4('169.254.1.1')],
      en11: [v4('169.254.7.7')],
    }
    expect(cableAddress(ipad([]), ifaces, new Set(['en0', 'en5']))).toBe('169.254.7.7')
  })

  it('with no listed interface, is null when there is no fresh link-local one', () => {
    const ifaces: Interfaces = { en0: [v4('192.168.1.4')], en11: [v6('fe80::1')] }
    expect(cableAddress(ipad([]), ifaces, new Set(['en0']))).toBeNull()
  })

  it('with no listed interface, is null when two fresh ones qualify', () => {
    const ifaces: Interfaces = { en11: [v4('169.254.7.7')], en12: [v4('169.254.8.8')] }
    expect(cableAddress(ipad([]), ifaces, new Set())).toBeNull()
  })

  it('ignores internal interfaces', () => {
    const ifaces: Interfaces = {
      en11: [{ family: 'IPv4', address: '169.254.1.1', internal: true }],
    }
    expect(cableAddress(ipad(['en11']), ifaces, new Set())).toBeNull()
  })
})

describe('CableWatcher', () => {
  let usb: string
  let interfaces: Interfaces
  let onChange: () => void
  let stopWatch: ReturnType<typeof vi.fn>
  let readUsb: ReturnType<typeof vi.fn>
  let deps: CableWatcherDeps
  let changes: CableState[]
  let watcher: CableWatcher

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    usb = ''
    interfaces = { en0: [v4('192.168.1.4')] }
    onChange = () => {}
    stopWatch = vi.fn()
    readUsb = vi.fn(async () => usb)
    deps = {
      readUsb: readUsb as unknown as CableWatcherDeps['readUsb'],
      readInterfaces: () => interfaces,
      watchNetwork: (cb) => {
        onChange = cb
        return stopWatch as unknown as () => void
      },
    }
    changes = []
    watcher = new CableWatcher(deps)
    watcher.on('change', (state) => changes.push(state))
  })
  afterEach(() => {
    watcher.stop()
    vi.restoreAllMocks()
  })

  const settle = async () => {
    await vi.waitFor(() => expect(readUsb).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 5))
  }

  it('reads once at start and emits when an iPad is there', async () => {
    usb = ipadBlock({ bsd: ['en11'] })
    interfaces = { en0: [v4('192.168.1.4')], en11: [v4('169.254.3.4')] }
    watcher.start()
    await vi.waitFor(() => expect(changes).toHaveLength(1))
    expect(readUsb).toHaveBeenCalledTimes(1)
    expect(changes[0]).toEqual({
      ipad: { serial: IPAD_SERIAL, name: 'iPad' },
      address: '169.254.3.4',
    })
    expect(watcher.state).toEqual(changes[0])
  })

  it('emits nothing when nothing changed', async () => {
    watcher.start()
    await settle()
    await watcher.refresh()
    await watcher.refresh()
    expect(changes).toEqual([])
    expect(watcher.state).toEqual({ ipad: null, address: null })
  })

  it('emits again with the address when it appears later', async () => {
    usb = ipadBlock({ bsd: ['en11'] })
    watcher.start()
    await vi.waitFor(() => expect(changes).toHaveLength(1))
    expect(changes[0]).toEqual({ ipad: { serial: IPAD_SERIAL, name: 'iPad' }, address: null })

    interfaces = { ...interfaces, en11: [v4('169.254.3.4')] }
    onChange()
    await vi.waitFor(() => expect(changes).toHaveLength(2))
    expect(changes[1]?.address).toBe('169.254.3.4')
  })

  it('emits ipad null and address null on unplug', async () => {
    usb = ipadBlock({ bsd: ['en11'] })
    interfaces = { en11: [v4('169.254.3.4')] }
    watcher.start()
    await vi.waitFor(() => expect(changes).toHaveLength(1))

    usb = ''
    onChange()
    await vi.waitFor(() => expect(changes).toHaveLength(2))
    expect(changes[1]).toEqual({ ipad: null, address: null })
  })

  it('counts a rejected readUsb as no iPad and logs it', async () => {
    readUsb.mockRejectedValue(new Error('ioreg timed out'))
    usb = ipadBlock()
    watcher.start()
    await settle()
    await watcher.refresh()
    expect(changes).toEqual([])
    expect(watcher.state.ipad).toBeNull()
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('ioreg timed out'))
  })

  it('a rejected read after an iPad was there reports it gone', async () => {
    usb = ipadBlock()
    watcher.start()
    await vi.waitFor(() => expect(changes).toHaveLength(1))
    readUsb.mockRejectedValue(new Error('boom'))
    await watcher.refresh()
    expect(changes[1]).toEqual({ ipad: null, address: null })
  })

  it('folds refresh calls that arrive during a read into one more read', async () => {
    let release: (text: string) => void = () => {}
    readUsb.mockImplementationOnce(() => new Promise<string>((resolve) => (release = resolve)))
    watcher.start()
    await settle()
    expect(readUsb).toHaveBeenCalledTimes(1)

    const a = watcher.refresh()
    const b = watcher.refresh()
    const c = watcher.refresh()
    await Promise.all([a, b, c])
    expect(readUsb).toHaveBeenCalledTimes(1)

    release('')
    await vi.waitFor(() => expect(readUsb).toHaveBeenCalledTimes(2))
    await new Promise((r) => setTimeout(r, 10))
    expect(readUsb).toHaveBeenCalledTimes(2)
  })

  it('stop calls the watch stop function, once', () => {
    watcher.start()
    watcher.stop()
    watcher.stop()
    expect(stopWatch).toHaveBeenCalledTimes(1)
  })

  it('start twice starts one watch', async () => {
    const watchNetwork = vi.fn(deps.watchNetwork)
    const w = new CableWatcher({ ...deps, watchNetwork })
    w.start()
    w.start()
    expect(watchNetwork).toHaveBeenCalledTimes(1)
    w.stop()
  })

  it('does not take interfaces that were there before the iPad as the cable', async () => {
    // A link-local interface (say, another Mac on Thunderbolt) exists while no iPad is plugged in.
    interfaces = { en0: [v4('192.168.1.4')], en5: [v4('169.254.1.1')] }
    watcher.start()
    await settle()
    await watcher.refresh()

    usb = ipadBlock() // the registry names no interface
    onChange()
    await vi.waitFor(() => expect(changes).toHaveLength(1))
    expect(changes[0]?.address).toBeNull()

    interfaces = { ...interfaces, en11: [v4('169.254.9.9')] }
    onChange()
    await vi.waitFor(() => expect(changes).toHaveLength(2))
    expect(changes[1]?.address).toBe('169.254.9.9')
  })
})

describe('untrusted USB strings', () => {
  const block = (name: string, serial: string) =>
    [
      '+-o iPad@02100000  <class IOUSBHostDevice, id 0x10000644f, registered, matched, active, busy 0 (146 ms), retain 58>',
      `  |   "USB Product Name" = "${name}"`,
      `  |   "USB Serial Number" = "${serial}"`,
      '  |   "idVendor" = 1452',
    ].join('\n')

  it('cuts a long product name to what the remembered-iPads file accepts', () => {
    const [ipad] = parseIpads(block(`iPad ${'x'.repeat(300)}`, 'SER1'))
    expect(ipad?.name).toHaveLength(80)
  })

  it('takes no iPad whose serial is too long to be one', () => {
    expect(parseIpads(block('iPad', 's'.repeat(201)))).toEqual([])
  })
})
