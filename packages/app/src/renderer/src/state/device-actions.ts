/**
 * What the device notice's buttons ask of main (#65). A boot that fails again
 * (Reboot, "Use <default> this time") settles quietly: main has posted
 * `[usyn] boot failed: …` and raised the notice again, which is what the user
 * sees — an error here would say it twice.
 */
import type { DeviceAction } from '../lib/audio-output.js'

/** The slice of the usyn client the buttons use. */
export interface DeviceClient {
  boot(): Promise<unknown>
  bootDefaultOnce(): Promise<unknown>
  dismissDeviceNotice(): Promise<unknown>
}

export async function runDeviceAction(
  action: DeviceAction,
  client: DeviceClient,
  openSettings: () => void,
): Promise<void> {
  switch (action) {
    case 'reboot':
      await client.boot().catch(() => {})
      return
    case 'useDefault':
      await client.bootDefaultOnce().catch(() => {})
      return
    case 'changeDevice':
      openSettings()
      return
    case 'dismiss':
      await client.dismissDeviceNotice().catch((err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err)
        console.error(`[usyn] could not dismiss the device notice: ${reason}`)
      })
  }
}
