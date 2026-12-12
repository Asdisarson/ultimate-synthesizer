import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SurfaceStatus } from '../../shared/ipc-contract.js'
import type { CableState } from './cable-watcher.js'
import {
  type RunningSurface,
  SurfaceController,
  type SurfaceStart,
  surfaceRequestSchema,
} from './surface-controller.js'
import { SurfaceDevices } from './surface-devices.js'

class FakeCable extends EventEmitter {
  state: CableState = { ipad: null, address: null }
  set(state: CableState): void {
    this.state = state
    this.emit('change', state)
  }
}

const IPAD = { serial: 'SER1', name: 'Cy’s iPad' }
const plugged = (address: string | null = null): CableState => ({ ipad: IPAD, address })
const UNPLUGGED: CableState = { ipad: null, address: null }

let dir: string
let devices: SurfaceDevices
let cable: FakeCable
let starts: SurfaceStart[]
let servers: (RunningSurface & {
  forget: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
})[]
let startServer: ReturnType<typeof vi.fn>
let controller: SurfaceController
let changes: SurfaceStatus[]

function make(): SurfaceController {
  const c = new SurfaceController({
    cable,
    devices,
    startServer: startServer as unknown as (s: SurfaceStart) => Promise<RunningSurface>,
    log: () => {},
  })
  c.on('change', (status) => changes.push(status))
  return c
}

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  dir = await mkdtemp(join(tmpdir(), 'usyn-surface-ctl-'))
  devices = SurfaceDevices.open(join(dir, 'surfaces.json'))
  cable = new FakeCable()
  starts = []
  servers = []
  changes = []
  startServer = vi.fn(async (start: SurfaceStart) => {
    starts.push(start)
    const server = {
      address: start.address,
      url: 'http://mac.local:47111/',
      forget: vi.fn(),
      close: vi.fn(async () => {}),
    }
    servers.push(server)
    return server
  })
  controller = make()
})
afterEach(async () => {
  await controller.dispose()
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

const notice = () => controller.status().notice
const lastServer = () => servers[servers.length - 1] as (typeof servers)[number]

/** Plug the iPad in with an address, say Yes, and wait for the server. */
async function running(always = false): Promise<void> {
  cable.set(plugged('169.254.1.1'))
  controller.request({ action: 'yes', always })
  await vi.waitFor(() => expect(notice()?.kind).toBe('ready'))
}

describe('what the notice says', () => {
  it('is null with no iPad', () => {
    expect(notice()).toBeNull()
  })

  it('asks when an unknown iPad is plugged in, and starts nothing', async () => {
    cable.set(plugged('169.254.1.1'))
    expect(notice()).toEqual({ kind: 'ask', ipad: IPAD.name })
    await controller.dispose()
    expect(startServer).not.toHaveBeenCalled()
  })

  it('on Yes before the address is up says linking and starts no server; ready when it arrives', async () => {
    cable.set(plugged(null))
    controller.request({ action: 'yes', always: false })
    expect(notice()).toEqual({ kind: 'linking', ipad: IPAD.name })
    await new Promise((r) => setTimeout(r, 5))
    expect(startServer).not.toHaveBeenCalled()

    cable.set(plugged('169.254.5.6'))
    await vi.waitFor(() => expect(notice()?.kind).toBe('ready'))
    expect(startServer).toHaveBeenCalledTimes(1)
    expect(starts[0]).toMatchObject({
      address: '169.254.5.6',
      usbSerial: 'SER1',
      deviceName: IPAD.name,
    })
    expect(notice()).toEqual({ kind: 'ready', ipad: IPAD.name, url: 'http://mac.local:47111/' })
  })

  it('ready.url is null once a device with that serial is remembered', async () => {
    devices.add({ name: 'iPad', usbSerial: 'SER1', always: false })
    await running()
    expect(notice()).toEqual({ kind: 'ready', ipad: IPAD.name, url: null })
  })

  it('shows a pairing code and clears it on null', async () => {
    await running()
    const approve = vi.fn()
    const deny = vi.fn()
    starts[0]?.onPairing({ code: '4821', approve, deny })
    expect(notice()).toEqual({ kind: 'pairing', ipad: IPAD.name, code: '4821' })

    // An answer for another code (a pairing the user never saw) answers nothing.
    controller.request({ action: 'approve', code: '0000' })
    controller.request({ action: 'deny', code: '0000' })
    expect(approve).not.toHaveBeenCalled()
    expect(deny).not.toHaveBeenCalled()

    controller.request({ action: 'approve', code: '4821' })
    expect(approve).toHaveBeenCalledTimes(1)
    expect(deny).not.toHaveBeenCalled()
    controller.request({ action: 'deny', code: '4821' })
    expect(deny).toHaveBeenCalledTimes(1)

    starts[0]?.onPairing(null)
    expect(notice()?.kind).toBe('ready')
  })

  it('approve and deny with no pairing do nothing', async () => {
    await running()
    expect(() => controller.request({ action: 'approve', code: '1234' })).not.toThrow()
    expect(() => controller.request({ action: 'deny', code: '1234' })).not.toThrow()
  })

  it('says connected while a browser is connected, ready at 0', async () => {
    await running()
    starts[0]?.onConnections?.(1)
    expect(notice()).toEqual({ kind: 'connected', ipad: IPAD.name })
    starts[0]?.onConnections?.(0)
    expect(notice()?.kind).toBe('ready')
  })
})

describe('when the server runs', () => {
  it('No: no notice, no server; a re-plug asks again', async () => {
    cable.set(plugged('169.254.1.1'))
    controller.request({ action: 'no' })
    expect(notice()).toBeNull()
    await new Promise((r) => setTimeout(r, 5))
    expect(startServer).not.toHaveBeenCalled()

    cable.set(UNPLUGGED)
    cable.set(plugged('169.254.1.1'))
    expect(notice()).toEqual({ kind: 'ask', ipad: IPAD.name })
  })

  it('Off while running closes the server and clears the notice', async () => {
    await running()
    controller.request({ action: 'off' })
    expect(notice()).toBeNull()
    await vi.waitFor(() => expect(lastServer().close).toHaveBeenCalledTimes(1))
  })

  it('unplugging closes the server and clears the notice', async () => {
    await running()
    cable.set(UNPLUGGED)
    expect(notice()).toBeNull()
    await vi.waitFor(() => expect(lastServer().close).toHaveBeenCalledTimes(1))
  })

  it('an address change closes the old server and starts a new one on the new address', async () => {
    await running()
    const first = lastServer()
    cable.set(plugged('169.254.9.9'))
    await vi.waitFor(() => expect(servers).toHaveLength(2))
    expect(first.close).toHaveBeenCalledTimes(1)
    expect(starts[1]?.address).toBe('169.254.9.9')
    await vi.waitFor(() => expect(notice()?.kind).toBe('ready'))
  })

  it('does not start a second server for the same address', async () => {
    await running()
    cable.set(plugged('169.254.1.1'))
    await new Promise((r) => setTimeout(r, 5))
    expect(startServer).toHaveBeenCalledTimes(1)
  })

  it('an iPad remembered with always:true starts without a Yes once the address is up', async () => {
    devices.add({ name: 'iPad', usbSerial: 'SER1', always: true })
    cable.set(plugged(null))
    expect(notice()?.kind).toBe('linking')
    cable.set(plugged('169.254.2.2'))
    await vi.waitFor(() => expect(startServer).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(notice()?.kind).toBe('ready'))
  })

  it('an iPad remembered with always:false asks', () => {
    devices.add({ name: 'iPad', usbSerial: 'SER1', always: false })
    cable.set(plugged('169.254.2.2'))
    expect(notice()).toEqual({ kind: 'ask', ipad: IPAD.name })
  })

  it('a controller built while an always-iPad is already plugged in starts it', async () => {
    devices.add({ name: 'iPad', usbSerial: 'SER1', always: true })
    cable.state = plugged('169.254.2.2')
    await controller.dispose()
    controller = make()
    await vi.waitFor(() => expect(notice()?.kind).toBe('ready'))
  })
})

describe('Always', () => {
  it('Yes with always:true sets always on a remembered iPad', async () => {
    const { device } = devices.add({ name: 'iPad', usbSerial: 'SER1', always: false })
    cable.set(plugged('169.254.1.1'))
    controller.request({ action: 'yes', always: true })
    expect(devices.list().find((d) => d.id === device.id)?.always).toBe(true)
    await vi.waitFor(() => expect(notice()?.kind).toBe('ready'))
  })

  it('the always() given to startServer reflects the last Yes', async () => {
    await running(true)
    expect(starts[0]?.always()).toBe(true)
    controller.request({ action: 'yes', always: false })
    expect(starts[0]?.always()).toBe(false)
  })

  it('always() is the remembered value for an iPad that starts by itself', async () => {
    devices.add({ name: 'iPad', usbSerial: 'SER1', always: true })
    cable.set(plugged('169.254.2.2'))
    await vi.waitFor(() => expect(startServer).toHaveBeenCalled())
    expect(starts[0]?.always()).toBe(true)
  })

  it('setAlways persists it', () => {
    const { device } = devices.add({ name: 'iPad', usbSerial: 'SER1', always: false })
    const status = controller.request({ action: 'setAlways', id: device.id, always: true })
    expect(devices.list()[0]?.always).toBe(true)
    expect(status.remembered[0]?.always).toBe(true)
  })

  it('setAlways for the plugged-in iPad is what always() reads when it pairs again', async () => {
    const { device } = devices.add({ name: 'iPad', usbSerial: 'SER1', always: true })
    cable.set(plugged('169.254.2.2'))
    await vi.waitFor(() => expect(startServer).toHaveBeenCalled())
    expect(starts[0]?.always()).toBe(true)
    controller.request({ action: 'setAlways', id: device.id, always: false })
    expect(starts[0]?.always()).toBe(false)
    controller.request({ action: 'setAlways', id: device.id, always: true })
    expect(starts[0]?.always()).toBe(true)
  })
})

describe('failure', () => {
  it('start rejecting says failed with the reason, tries once, and a later Yes tries again', async () => {
    startServer.mockRejectedValueOnce(new Error('port 47111 is taken'))
    cable.set(plugged('169.254.1.1'))
    controller.request({ action: 'yes', always: false })
    await vi.waitFor(() =>
      expect(notice()).toEqual({ kind: 'failed', ipad: IPAD.name, reason: 'port 47111 is taken' }),
    )
    await new Promise((r) => setTimeout(r, 20))
    expect(startServer).toHaveBeenCalledTimes(1)

    controller.request({ action: 'yes', always: false })
    await vi.waitFor(() => expect(startServer).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(notice()?.kind).toBe('ready'))
  })

  it('a non-Error rejection is shown as text', async () => {
    startServer.mockRejectedValueOnce('nope')
    cable.set(plugged('169.254.1.1'))
    controller.request({ action: 'yes', always: false })
    await vi.waitFor(() => expect(notice()).toMatchObject({ kind: 'failed', reason: 'nope' }))
  })

  it('unplugging clears the failure', async () => {
    startServer.mockRejectedValueOnce(new Error('taken'))
    cable.set(plugged('169.254.1.1'))
    controller.request({ action: 'yes', always: false })
    await vi.waitFor(() => expect(notice()?.kind).toBe('failed'))
    cable.set(UNPLUGGED)
    expect(notice()).toBeNull()
    cable.set(plugged('169.254.1.1'))
    expect(notice()?.kind).toBe('ask')
  })
})

describe('remembered iPads', () => {
  it('forget removes the device and tells the running server', async () => {
    const { device } = devices.add({ name: 'iPad', usbSerial: 'SER1', always: false })
    await running()
    const status = controller.request({ action: 'forget', id: device.id })
    expect(devices.list()).toEqual([])
    expect(lastServer().forget).toHaveBeenCalledWith(device.id)
    expect(status.remembered).toEqual([])
  })

  it('forget of an unknown id touches nothing', async () => {
    await running()
    controller.request({ action: 'forget', id: 'nope' })
    expect(lastServer().forget).not.toHaveBeenCalled()
  })

  it('status().remembered lists id, name, always and lastSeenAt only', () => {
    const { device } = devices.add({ name: 'Studio iPad', usbSerial: 'SER9', always: true })
    const { remembered } = controller.status()
    expect(remembered).toHaveLength(1)
    expect(Object.keys(remembered[0] ?? {}).sort()).toEqual(['always', 'id', 'lastSeenAt', 'name'])
    expect(remembered[0]).toMatchObject({ id: device.id, name: 'Studio iPad', always: true })
    expect(JSON.stringify(remembered)).not.toContain('tokenSha256')
    expect(JSON.stringify(remembered)).not.toContain('SER9')
  })
})

describe('events and disposal', () => {
  it('emits change with the status on every state change', async () => {
    cable.set(plugged('169.254.1.1'))
    expect(changes.at(-1)?.notice).toEqual({ kind: 'ask', ipad: IPAD.name })
    const before = changes.length
    controller.request({ action: 'yes', always: false })
    expect(changes.length).toBeGreaterThan(before)
    expect(changes.at(-1)?.notice?.kind).toBe('linking')
    await vi.waitFor(() => expect(changes.at(-1)?.notice?.kind).toBe('ready'))
    starts[0]?.onConnections?.(2)
    expect(changes.at(-1)?.notice?.kind).toBe('connected')
    cable.set(UNPLUGGED)
    expect(changes.at(-1)?.notice).toBeNull()
  })

  it('request returns the status after the action', () => {
    cable.set(plugged(null))
    expect(controller.request({ action: 'get' }).notice?.kind).toBe('ask')
    expect(controller.request({ action: 'yes', always: false }).notice?.kind).toBe('linking')
  })

  it('Yes with no iPad does nothing', () => {
    controller.request({ action: 'yes', always: true })
    cable.set(plugged('169.254.1.1'))
    expect(notice()?.kind).toBe('ask')
  })

  it('dispose closes a running server and later cable changes start nothing', async () => {
    await running()
    await controller.dispose()
    expect(lastServer().close).toHaveBeenCalledTimes(1)
    expect(notice()).toBeNull()

    cable.set(plugged('169.254.7.7'))
    controller.request({ action: 'yes', always: false })
    await new Promise((r) => setTimeout(r, 10))
    expect(startServer).toHaveBeenCalledTimes(1)
  })

  it('a close that rejects does not wedge the controller', async () => {
    await running()
    lastServer().close.mockRejectedValueOnce(new Error('already closed'))
    cable.set(plugged('169.254.9.9'))
    await vi.waitFor(() => expect(servers).toHaveLength(2))
  })
})

describe('surfaceRequestSchema', () => {
  it('accepts every action', () => {
    for (const request of [
      { action: 'get' },
      { action: 'yes', always: true },
      { action: 'no' },
      { action: 'off' },
      { action: 'approve', code: '4821' },
      { action: 'deny', code: '4821' },
      { action: 'setAlways', id: 'x', always: false },
      { action: 'forget', id: 'x' },
    ]) {
      expect(surfaceRequestSchema.safeParse(request).success).toBe(true)
    }
  })

  it('rejects an unknown action', () => {
    expect(surfaceRequestSchema.safeParse({ action: 'reboot' }).success).toBe(false)
    expect(surfaceRequestSchema.safeParse({}).success).toBe(false)
  })

  it('rejects extra keys', () => {
    expect(surfaceRequestSchema.safeParse({ action: 'get', extra: 1 }).success).toBe(false)
    expect(surfaceRequestSchema.safeParse({ action: 'yes', always: true, x: 1 }).success).toBe(
      false,
    )
  })

  it('rejects missing or mistyped fields', () => {
    expect(surfaceRequestSchema.safeParse({ action: 'yes' }).success).toBe(false)
    expect(surfaceRequestSchema.safeParse({ action: 'yes', always: 'true' }).success).toBe(false)
    expect(surfaceRequestSchema.safeParse({ action: 'forget', id: '' }).success).toBe(false)
  })
})
