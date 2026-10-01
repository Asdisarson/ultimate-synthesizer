import { join, resolve } from 'node:path'
import {
  DebouncedJsonWriter,
  defaultAppSupportDir,
  type JsonLoadOutcome,
  readJsonFile,
} from '@usyn/sc-core'
import { z } from 'zod'
import type { AppSettings } from '../shared/ipc-contract.js'

/** A-row C of octave −1 is MIDI 0; of octave 8, the top key (+16) is MIDI 124. */
const QWERTY_OCTAVE_MIN = -1
const QWERTY_OCTAVE_MAX = 8

const fields = {
  autoBoot: z.boolean(),
  midiInput: z.string().min(1).nullable(),
  qwertyOctave: z.number().int().min(QWERTY_OCTAVE_MIN).max(QWERTY_OCTAVE_MAX),
}

/** On disk: a field an older file lacks takes its default; a wrong value sets the file aside. */
const settingsSchema: z.ZodType<AppSettings> = z.object({
  version: z.literal(1),
  autoBoot: fields.autoBoot.default(true),
  midiInput: fields.midiInput.default(null),
  qwertyOctave: fields.qwertyOctave.default(4),
})

/**
 * Over IPC the renderer is untrusted: only known fields, each absent or fully valid.
 * Not `.partial()` — that admits a key present as `undefined` (structured clone keeps
 * it), and merging one would blank the field in memory and drop it from disk.
 */
const patchSchema = z.strictObject({
  autoBoot: fields.autoBoot.exactOptional(),
  midiInput: fields.midiInput.exactOptional(),
  qwertyOctave: fields.qwertyOctave.exactOptional(),
})

function defaultSettings(): AppSettings {
  return { version: 1, autoBoot: true, midiInput: null, qwertyOctave: 4 }
}

/** `settings.json` in the app-support dir; `USYN_APP_SUPPORT_DIR` moves it (hermetic runs). */
export function settingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.USYN_APP_SUPPORT_DIR
  return join(override ? resolve(override) : defaultAppSupportDir(), 'settings.json')
}

/** Boot SC at launch? The setting, unless `USYN_NO_AUTOBOOT=1|true` keeps a scripted run silent. */
export function autoBootEnabled(
  settings: AppSettings,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const veto = env.USYN_NO_AUTOBOOT?.toLowerCase()
  return settings.autoBoot && veto !== '1' && veto !== 'true'
}

/**
 * The app's persisted preferences, owned by main. Reads are synchronous from
 * memory; updates are validated, applied at once and written debounced and
 * atomically — `flush()` on quit makes the last change durable.
 */
export class SettingsStore {
  /** What loading found — main reports a set-aside or unreadable file. */
  readonly loadOutcome: JsonLoadOutcome
  #settings: AppSettings
  readonly #writer: DebouncedJsonWriter

  private constructor(path: string, settings: AppSettings, loadOutcome: JsonLoadOutcome) {
    this.#settings = settings
    this.loadOutcome = loadOutcome
    this.#writer = new DebouncedJsonWriter(path)
  }

  static async open(path: string): Promise<SettingsStore> {
    const { value, outcome } = await readJsonFile(path, settingsSchema, defaultSettings)
    return new SettingsStore(path, value, outcome)
  }

  get(): AppSettings {
    return this.#settings
  }

  /**
   * Apply a partial change; throws (changing nothing) unless every field present is
   * valid — a field sent as `undefined` is invalid, not "unchanged".
   */
  update(patch: unknown): AppSettings {
    const changes = patchSchema.parse(patch)
    this.#settings = { ...this.#settings, ...changes }
    this.#writer.save(this.#settings)
    return this.#settings
  }

  flush(): Promise<void> {
    return this.#writer.flush()
  }
}
