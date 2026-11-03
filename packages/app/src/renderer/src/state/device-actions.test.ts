import { describe, expect, it, vi } from 'vitest'
import { runDeviceAction } from './device-actions.js'

/** The device notice's buttons (#65): what each asks of main, and what a refusal does. */

function setup() {
  const client = {
    boot: vi.fn(async () => undefined),
    bootDefaultOnce: vi.fn(async () => undefined),
    dismissDeviceNotice: vi.fn(async () => undefined),
  }
  const openSettings = vi.fn()
  return { client, openSettings }
}

describe('runDeviceAction', () => {
  it('Reboot is a boot on the saved output (main clears the notice first)', async () => {
    const { client, openSettings } = setup()
    await runDeviceAction('reboot', client, openSettings)
    expect(client.boot).toHaveBeenCalledOnce()
  })

  it('"Use <default> this time" boots on the system default once', async () => {
    const { client, openSettings } = setup()
    await runDeviceAction('useDefault', client, openSettings)
    expect(client.bootDefaultOnce).toHaveBeenCalledOnce()
    expect(client.boot).not.toHaveBeenCalled()
  })

  it('"Change device…" opens Settings and asks main for nothing', async () => {
    const { client, openSettings } = setup()
    await runDeviceAction('changeDevice', client, openSettings)
    expect(openSettings).toHaveBeenCalledOnce()
    expect(client.boot).not.toHaveBeenCalled()
  })

  it('Dismiss takes the notice down in main', async () => {
    const { client, openSettings } = setup()
    await runDeviceAction('dismiss', client, openSettings)
    expect(client.dismissDeviceNotice).toHaveBeenCalledOnce()
  })

  it('a boot that fails again settles quietly: main posted why and raised the notice again', async () => {
    const { client, openSettings } = setup()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    client.boot.mockRejectedValueOnce(new Error('ScDeviceError: missing'))
    client.bootDefaultOnce.mockRejectedValueOnce(new Error('boot failed'))
    await expect(runDeviceAction('reboot', client, openSettings)).resolves.toBeUndefined()
    await expect(runDeviceAction('useDefault', client, openSettings)).resolves.toBeUndefined()
    expect(errors).not.toHaveBeenCalled()
    errors.mockRestore()
  })

  it('a refused dismiss is reported', async () => {
    const { client, openSettings } = setup()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    client.dismissDeviceNotice.mockRejectedValueOnce(new Error('gone'))
    await runDeviceAction('dismiss', client, openSettings)
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('gone'))
    errors.mockRestore()
  })
})
