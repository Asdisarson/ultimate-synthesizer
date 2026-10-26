/**
 * The app smoke's seam for the audio outputs (#65): a hermetic instance given
 * `USYN_FAKE_AUDIO_OUTPUTS` (app-paths.ts) lists the outputs in that JSON file
 * instead of asking system_profiler. The file is read on every listing, so a
 * script can make a device appear, vanish or become the default mid-run. A
 * file that can't be read or parsed throws: the host counts a failed listing
 * as no information (never a vanish), and `sc:listAudioOutputs` rejects.
 */
import { readFile } from 'node:fs/promises'
import type { AudioOutput } from '@usyn/sc-core'

export function parseFakeAudioOutputs(text: string): AudioOutput[] {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (err) {
    throw new Error(`fake audio outputs: not JSON (${err instanceof Error ? err.message : err})`)
  }
  if (!Array.isArray(value)) throw new Error('fake audio outputs: not an array')
  return value.map((entry, i) => {
    const output = entry as Partial<Record<keyof AudioOutput, unknown>> | null
    if (
      typeof output?.name !== 'string' ||
      output.name === '' ||
      typeof output.outputChannels !== 'number' ||
      typeof output.inputChannels !== 'number' ||
      typeof output.transport !== 'string' ||
      typeof output.isDefault !== 'boolean'
    ) {
      throw new Error(`fake audio outputs: entry ${i} is not an output`)
    }
    return {
      name: output.name,
      outputChannels: output.outputChannels,
      inputChannels: output.inputChannels,
      transport: output.transport,
      isDefault: output.isDefault,
    }
  })
}

/** A lister for the host's `audioDevices.list` that reads `file` each time. */
export function fileAudioOutputs(file: string): () => Promise<readonly AudioOutput[]> {
  return async () => parseFakeAudioOutputs(await readFile(file, 'utf8'))
}
