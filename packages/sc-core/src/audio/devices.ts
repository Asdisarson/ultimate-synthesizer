import { execFile } from 'node:child_process'

/**
 * The machine's audio output devices, as macOS's `system_profiler` lists them
 * (#65). Node-only (it spawns a process): kept out of every browser-safe
 * barrel (`./engines`, `./dsp`).
 *
 * The session boots scsynth on ONE explicit output device (`opts.device`, see
 * lang/bootstrap.ts `buildDeviceBlock`): with no device named, scsynth opens
 * the default input too — the microphone — whatever `numInputBusChannels`
 * says, and a Bluetooth headset's mic drops it into 24 kHz call mode.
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

/** Thrown when a boot can't open the output device it was given, naming that device. */
export class ScDeviceError extends Error {
  readonly device: string
  constructor(device: string, reason: string) {
    super(`audio output device ${JSON.stringify(device)}: ${reason}`)
    this.name = 'ScDeviceError'
    this.device = device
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

/** What scsynth prints when the device it opened has no output stream to read (SC_CoreAudio.cpp). */
const STREAM_FORMAT_ERROR = /kAudioDevicePropertyStreamFormat error/

/**
 * A device error in what scsynth printed before it exited, or null. Only
 * names the cause of a boot that failed already (the post stream is display
 * only, never a protocol): `?ohw` means the name scsynth matched first was a
 * device without output — an input-only one, such as a Bluetooth headset's
 * mic listed under the headset's own name (#65).
 */
export function deviceErrorFromPost(
  lines: readonly string[],
  device: string,
): ScDeviceError | null {
  const line = lines.find((text) => STREAM_FORMAT_ERROR.test(text))
  if (line === undefined) return null
  return new ScDeviceError(
    device,
    `scsynth could not open it for output (${line.trim()}); a device of the same name without output channels may have been picked`,
  )
}
