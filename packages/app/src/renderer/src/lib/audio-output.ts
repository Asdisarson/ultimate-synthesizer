/**
 * The audio output as the window shows it (#65), as pure data: the Settings
 * Output picker's options, and the header's device notice — its text and the
 * buttons it offers. The components render these; main decides everything.
 */
import type {
  AudioOutputInfo,
  AudioOutputList,
  DeviceNotice,
} from '../../../shared/ipc-contract.js'

/** The picker's value for System default (the setting's null), as `ALL_INPUTS` is MIDI's. */
export const SYSTEM_DEFAULT = '\u0000system-default'

/** Bluetooth transports as sc-core normalises them (`audio/devices.ts`). */
const BLUETOOTH = new Set(['bluetooth', 'bluetoothle'])

export interface OutputOption {
  readonly value: string
  readonly label: string
}

/**
 * An output's name, a Bluetooth one marked: scsynth can use a headset only
 * while it is the macOS output (its input and output twins share a name).
 */
export function outputLabel(output: AudioOutputInfo): string {
  return BLUETOOTH.has(output.transport) ? `${output.name} (Bluetooth)` : output.name
}

/**
 * System default (naming the current one), each output once by name, and the
 * saved output when it isn't listed. `list` null: not loaded (or the listing
 * failed), so whether the saved output is connected is unknown.
 */
export function outputOptions(list: AudioOutputList | null, saved: string | null): OutputOption[] {
  const defaultName = list?.defaultName ?? null
  const options: OutputOption[] = [
    {
      value: SYSTEM_DEFAULT,
      label: defaultName ? `System default (${defaultName})` : 'System default',
    },
  ]
  const seen = new Set<string>()
  for (const output of list?.outputs ?? []) {
    if (seen.has(output.name)) continue
    seen.add(output.name)
    options.push({ value: output.name, label: outputLabel(output) })
  }
  if (saved !== null && !seen.has(saved)) {
    options.push({ value: saved, label: list ? `Saved: ${saved} (not connected)` : saved })
  }
  return options
}

/** The select's value for the setting. */
export function selectedOutputValue(saved: string | null): string {
  return saved ?? SYSTEM_DEFAULT
}

/** The setting for a picked value. */
export function pickedOutput(value: string): string | null {
  return value === SYSTEM_DEFAULT ? null : value
}

export type DeviceAction = 'useDefault' | 'changeDevice' | 'reboot' | 'dismiss'

export interface DeviceNoticeView {
  readonly text: string
  /** The longer story, for the tooltip and screen readers; null when the text says it all. */
  readonly detail: string | null
  /** `danger`: SC is stopped until the user acts; `warn`: it plays. */
  readonly tone: 'danger' | 'warn'
  readonly actions: readonly { readonly action: DeviceAction; readonly label: string }[]
}

const REBOOT = { action: 'reboot', label: 'Reboot' } as const

export function deviceNoticeView(notice: DeviceNotice): DeviceNoticeView {
  switch (notice.kind) {
    case 'missingAtBoot':
      return {
        text:
          notice.reason === 'notSelectable'
            ? `${notice.device} must be the macOS output to use it`
            : `${notice.device} isn't connected`,
        detail:
          notice.reason === 'notSelectable'
            ? 'A Bluetooth headset plays only while it is the output chosen in macOS. SuperCollider was not started.'
            : 'The saved audio output is not connected. SuperCollider was not started.',
        tone: 'danger',
        actions: [
          {
            action: 'useDefault',
            label: `Use ${notice.fallback ?? 'the system default'} this time`,
          },
          { action: 'changeDevice', label: 'Change device…' },
        ],
      }
    case 'disconnected':
      return {
        text: notice.device ? `${notice.device} disconnected` : 'Audio output disconnected',
        detail: 'SuperCollider was stopped. Reboot when the output is back.',
        tone: 'danger',
        actions: [REBOOT],
      }
    case 'startFailed':
      return {
        text: `Couldn't start ${notice.device ?? 'the audio output'}`,
        detail: 'SuperCollider found the output but could not start it.',
        tone: 'danger',
        actions: [REBOOT],
      }
    case 'degraded':
      return {
        text: 'Audio input may use the microphone',
        detail: notice.detail,
        tone: 'warn',
        actions: [{ action: 'dismiss', label: 'Dismiss' }],
      }
  }
}
