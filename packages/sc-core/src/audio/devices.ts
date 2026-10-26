import { execFile } from 'node:child_process'

/**
 * The machine's audio output devices, as macOS's `system_profiler` lists them
 * (#65). Node-only (it spawns a process): kept out of every browser-safe
 * barrel (`./engines`, `./dsp`).
 *
 * scsynth's input side is always named (lang/bootstrap.ts `buildDeviceBlock`):
 * with none, scsynth opens the default input — the microphone — whatever
 * `numInputBusChannels` says, and a Bluetooth headset's mic drops it into
 * 24 kHz call mode. Node asks for these only to tell whether a pinned device
 * is the default output; the boot itself picks from scsynth's own list.
 */

/** A device with output channels. `transport` is normalised (`builtin`, `bluetooth`, …) or raw when unknown. */
export interface AudioOutput {
  readonly name: string
  readonly outputChannels: number
  readonly inputChannels: number
  readonly transport: string
  /** macOS's current default output device. */
  readonly isDefault: boolean
}

/** Runs `file` with `args` — no shell — and resolves with its stdout. The seam unit tests replace. */
export type CommandRunner = (file: string, args: readonly string[]) => Promise<string>

export const SYSTEM_PROFILER_PATH = '/usr/sbin/system_profiler'
export const SYSTEM_PROFILER_ARGS: readonly string[] = ['SPAudioDataType', '-json']
/** system_profiler answers in ~0.15 s; anything near this is a hung process. */
export const SYSTEM_PROFILER_TIMEOUT_MS = 10_000

const TRANSPORT_PREFIX = 'coreaudio_device_type_'
/** `coreaudio_device_type_<x>` values normalised to `<x>`; any other value is kept raw. */
const KNOWN_TRANSPORTS: ReadonlySet<string> = new Set([
  'builtin',
  'virtual',
  'unknown',
  'bluetooth',
  'bluetoothle',
  'usb',
  'hdmi',
  'displayport',
  'thunderbolt',
  'airplay',
  'aggregate',
  'pci',
  'firewire',
  'avb',
  'continuitycapture',
])

/**
 * Why a boot could not use its audio device:
 * - `missing`: no output device of the pinned name;
 * - `notSelectable`: scsynth can't be pointed at it by name — a Bluetooth
 *   headset's two same-named devices, while macOS doesn't route its output;
 * - `startFailed`: scsynth found the device and could not start it, every try.
 */
export type ScDeviceErrorReason = 'missing' | 'notSelectable' | 'startFailed'

/** Thrown when a boot can't open its audio device. `device` null: macOS's default output (default mode). */
export class ScDeviceError extends Error {
  readonly device: string | null
  readonly reason: ScDeviceErrorReason
  constructor(device: string | null, reason: ScDeviceErrorReason, detail: string) {
    const what =
      device === null
        ? 'the system default audio output'
        : `audio output device ${JSON.stringify(device)}`
    super(`${what}: ${detail}`)
    this.name = 'ScDeviceError'
    this.device = device
    this.reason = reason
  }
}

function normaliseTransport(value: unknown): string {
  if (typeof value !== 'string' || value === '') return 'unknown'
  const short = value.startsWith(TRANSPORT_PREFIX) ? value.slice(TRANSPORT_PREFIX.length) : value
  return KNOWN_TRANSPORTS.has(short) ? short : value
}

const channelCount = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0

/**
 * The output devices in `system_profiler SPAudioDataType -json` output (text or
 * parsed), in its order. A device without output channels — a microphone, or
 * the input-only twin a Bluetooth headset lists under the output's own name —
 * is not one. Throws only on text that is not JSON.
 */
export function parseAudioOutputs(json: unknown): AudioOutput[] {
  const doc: unknown = typeof json === 'string' ? JSON.parse(json) : json
  const sections = (doc as { SPAudioDataType?: unknown } | null)?.SPAudioDataType
  if (!Array.isArray(sections)) return []
  const outputs: AudioOutput[] = []
  for (const section of sections) {
    const items = (section as { _items?: unknown } | null)?._items
    if (!Array.isArray(items)) continue
    for (const item of items as Record<string, unknown>[]) {
      if (item === null || typeof item !== 'object') continue
      const name = item._name
      const outputChannels = channelCount(item.coreaudio_device_output)
      if (typeof name !== 'string' || name === '' || outputChannels === 0) continue
      outputs.push({
        name,
        outputChannels,
        inputChannels: channelCount(item.coreaudio_device_input),
        transport: normaliseTransport(item.coreaudio_device_transport),
        isDefault: item.coreaudio_default_audio_output_device === 'spaudio_yes',
      })
    }
  }
  return outputs
}

const runFile: CommandRunner = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { timeout: SYSTEM_PROFILER_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    )
  })

/** The machine's output devices, from `system_profiler` (execFile, no shell, with a timeout). */
export async function listAudioOutputs(run: CommandRunner = runFile): Promise<AudioOutput[]> {
  return parseAudioOutputs(await run(SYSTEM_PROFILER_PATH, SYSTEM_PROFILER_ARGS))
}

/** The name of macOS's default output device; null when none is marked the default. */
export async function defaultOutputName(run: CommandRunner = runFile): Promise<string | null> {
  return (await listAudioOutputs(run)).find((output) => output.isDefault)?.name ?? null
}

/**
 * Why scsynth ended before it booted, from what it printed (#65):
 * - `deviceStart`: the device would not start (`AudioDeviceStart failed`,
 *   `start audio failed`, `'!dev'` — seen right after a Bluetooth headset
 *   changed modes, when its device ids are recreated);
 * - `noOutputStream`: `?ohw`, the device it matched has no output stream (a
 *   headset's input-only twin, listed under the same name).
 * Both are the device, never a UDP port clash, and worth another try on a
 * fresh enumeration. Null: nothing about the device (a port clash, a silent
 * exit). Diagnosis of a boot that failed already — the post stream is display
 * only, never a protocol.
 */
export interface BootFailure {
  readonly kind: 'deviceStart' | 'noOutputStream'
  /** scsynth's line, trimmed. */
  readonly line: string
}

const BOOT_FAILURE_PATTERNS: readonly (readonly [BootFailure['kind'], RegExp])[] = [
  ['deviceStart', /AudioDeviceStart failed|start audio failed|'!dev'/],
  ['noOutputStream', /kAudioDevicePropertyStreamFormat error|\?ohw/],
]

export function classifyBootFailure(lines: readonly string[]): BootFailure | null {
  for (const text of lines) {
    for (const [kind, pattern] of BOOT_FAILURE_PATTERNS) {
      if (pattern.test(text)) return { kind, line: text.trim() }
    }
  }
  return null
}
