import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SurfaceDevices } from './surface-devices.js'

let dir: string
let path: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-surfaces-'))
  path = join(dir, 'surfaces.json')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

const input = { name: 'iPad', usbSerial: 'SER1', always: false }

describe('SurfaceDevices', () => {
  it('stores only a 64-hex hash of the token, never the token', async () => {
    const devices = SurfaceDevices.open(path)
    const { token, device } = devices.add(input)
    const text = await readFile(path, 'utf8')
    expect(text).not.toContain(token)
    const file = JSON.parse(text)
    expect(file.version).toBe(1)
    expect(file.devices).toHaveLength(1)
    expect(file.devices[0].tokenSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(file.devices[0].id).toBe(device.id)
    expect(device).not.toHaveProperty('tokenSha256')
    expect(devices.list()[0]).not.toHaveProperty('tokenSha256')
  })

  it('writes the file with mode 0600', async () => {
    SurfaceDevices.open(path).add(input)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
  })

  it('verify accepts the token and rejects anything else', () => {
    const devices = SurfaceDevices.open(path)
    const { token, device } = devices.add(input)
    expect(devices.verify(token)?.id).toBe(device.id)
    expect(devices.verify(`${token}x`)).toBeNull()
    expect(devices.verify('nope')).toBeNull()
    expect(devices.verify('')).toBeNull()
    expect(devices.verify(undefined)).toBeNull()
    expect(devices.verify(null)).toBeNull()
    expect(devices.verify(42)).toBeNull()
    expect(devices.verify({})).toBeNull()
    expect(devices.verify('a'.repeat(201))).toBeNull()
  })

  it('does not accept the stored hash as a token', async () => {
    const devices = SurfaceDevices.open(path)
    devices.add(input)
    const hash = JSON.parse(await readFile(path, 'utf8')).devices[0].tokenSha256
    expect(devices.verify(hash)).toBeNull()
  })

  it('forget makes verify fail and reports whether it was there', () => {
    const devices = SurfaceDevices.open(path)
    const { token, device } = devices.add(input)
    expect(devices.forget(device.id)).toBe(true)
    expect(devices.verify(token)).toBeNull()
    expect(devices.list()).toEqual([])
    expect(devices.forget(device.id)).toBe(false)
  })

  it('adding the same usbSerial replaces the earlier record', () => {
    const devices = SurfaceDevices.open(path)
    const first = devices.add(input)
    const second = devices.add(input)
    expect(devices.list()).toHaveLength(1)
    expect(devices.verify(first.token)).toBeNull()
    expect(devices.verify(second.token)?.id).toBe(second.device.id)
  })

  it('records with a null serial never replace each other; other serials stay', () => {
    const devices = SurfaceDevices.open(path)
    const a = devices.add({ ...input, usbSerial: null })
    const b = devices.add({ ...input, usbSerial: null })
    const c = devices.add({ ...input, usbSerial: 'OTHER' })
    expect(devices.list()).toHaveLength(3)
    for (const x of [a, b, c]) expect(devices.verify(x.token)).not.toBeNull()
  })

  it('bySerial, setAlways and seen persist across a reopen', () => {
    let clock = 1000
    const devices = SurfaceDevices.open(path, () => clock)
    const { device, token } = devices.add(input)
    expect(devices.bySerial('SER1')?.id).toBe(device.id)
    expect(devices.bySerial('missing')).toBeNull()
    clock = 5000
    devices.seen(device.id)
    devices.setAlways(device.id, true)

    const reopened = SurfaceDevices.open(path)
    const again = reopened.bySerial('SER1')
    expect(again).toMatchObject({
      id: device.id,
      name: 'iPad',
      always: true,
      approvedAt: 1000,
      lastSeenAt: 5000,
    })
    expect(reopened.verify(token)?.id).toBe(device.id)
  })

  it('seen and setAlways on an unknown id change nothing', async () => {
    const devices = SurfaceDevices.open(path)
    devices.seen('ghost')
    devices.setAlways('ghost', true)
    await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('opens a missing file as empty without complaint', () => {
    expect(SurfaceDevices.open(path).list()).toEqual([])
    expect(console.error).not.toHaveBeenCalled()
  })

  it.each([
    ['not json', '{nope'],
    ['wrong version', JSON.stringify({ version: 2, devices: [] })],
    ['not an object', JSON.stringify([1, 2])],
    ['extra key', JSON.stringify({ version: 1, devices: [], extra: 1 })],
    [
      'bad hash',
      JSON.stringify({
        version: 1,
        devices: [
          {
            id: 'x',
            name: 'n',
            usbSerial: null,
            tokenSha256: 'abc',
            always: false,
            approvedAt: 1,
            lastSeenAt: 1,
          },
        ],
      }),
    ],
    [
      'extra device key',
      JSON.stringify({
        version: 1,
        devices: [
          {
            id: 'x',
            name: 'n',
            usbSerial: null,
            tokenSha256: 'a'.repeat(64),
            always: false,
            approvedAt: 1,
            lastSeenAt: 1,
            admin: true,
          },
        ],
      }),
    ],
  ])('a corrupt or wrong-shaped file (%s) opens as empty', async (_label, body) => {
    await writeFile(path, body)
    const devices = SurfaceDevices.open(path)
    expect(devices.list()).toEqual([])
    expect(console.error).toHaveBeenCalled()
  })

  it('creates the parent directory on save', async () => {
    const nested = join(dir, 'a', 'b', 'surfaces.json')
    SurfaceDevices.open(nested).add(input)
    expect(JSON.parse(await readFile(nested, 'utf8')).devices).toHaveLength(1)
  })

  it('keeps working in memory when the file cannot be written', async () => {
    // A directory where the file should be: rename fails.
    await mkdir(path)
    const devices = SurfaceDevices.open(path)
    const { token } = devices.add(input)
    expect(devices.verify(token)).not.toBeNull()
    expect(console.error).toHaveBeenCalled()
  })
})
