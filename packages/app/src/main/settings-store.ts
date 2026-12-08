import { join } from 'node:path'
import { type DebouncedJsonWriter, type JsonLoadOutcome, openJsonFile } from '@usyn/sc-core'
import {
  ENGINE_IDS,
  normalizeRollLocks,
  PARAM_GROUP_IDS,
  type ParamGroup,
} from '@usyn/sc-core/engines'
import { z } from 'zod'
import {
  type AppSettings,
  isTypingLayout,
  isTypingVelocity,
  QWERTY_OCTAVE_DEFAULT,
  QWERTY_OCTAVE_MAX,
  QWERTY_OCTAVE_MIN,
  TYPING_LAYOUT_DEFAULT,
  TYPING_LAYOUTS,
  TYPING_VELOCITY_DEFAULT,
} from '../shared/ipc-contract.js'
import { DEFAULT_UI_PREFS, normalizeUiPrefs } from '../shared/ui-prefs.js'
import { DEFAULT_XONE_K2, normalizeXoneK2 } from '../shared/xone-k2.js'
import { resolveAppEnv } from './app-paths.js'

const fields = {
  autoBoot: z.boolean(),
  midiInput: z.string().min(1).nullable(),
  midiClockOut: z.string().min(1).nullable(),
  xoneK2: z.strictObject({ on: z.boolean(), channel: z.number().int().min(1).max(16) }),
  qwertyOctave: z.number().int().min(QWERTY_OCTAVE_MIN).max(QWERTY_OCTAVE_MAX),
  typingVelocity: z.number().refine(isTypingVelocity, 'not a rung of the typing velocity ladder'),
  typingLayout: z.enum(TYPING_LAYOUTS),
  audioOutput: z.string().min(1).nullable(),
  rollLocks: z.partialRecord(
    z.enum(ENGINE_IDS),
    z.array(z.enum(PARAM_GROUP_IDS as [ParamGroup, ...ParamGroup[]])).max(PARAM_GROUP_IDS.length),
  ),
}

/** On disk: a field an older file lacks takes its default; a wrong value sets the file aside. */
const settingsSchema: z.ZodType<AppSettings> = z.object({
  version: z.literal(1),
  autoBoot: fields.autoBoot.default(true),
  midiInput: fields.midiInput.default(null),
  // #134: the MIDI output the internal clock's pulses go to; null = off, and an older file sends none.
  midiClockOut: fields.midiClockOut.default(null),
  // The Xone:K2 layout: tolerant, so a file from before it (or a hand-edited one) takes the defaults.
  xoneK2: z.unknown().optional().transform(normalizeXoneK2),
  qwertyOctave: fields.qwertyOctave.default(QWERTY_OCTAVE_DEFAULT),
  // #163: read tolerantly, so a hand-edited or future value never sets the file aside; it plays at the default.
  typingVelocity: z
    .unknown()
    .optional()
    .transform((value) => (isTypingVelocity(value) ? value : TYPING_VELOCITY_DEFAULT)),
  // #166: tolerant the same way: a layout this build doesn't know plays Piano.
  typingLayout: z
    .unknown()
    .optional()
    .transform((value) => (isTypingLayout(value) ? value : TYPING_LAYOUT_DEFAULT)),
  // #65: a file from before the output picker plays on the system default.
  audioOutput: fields.audioOutput.default(null),
  // #142: read tolerantly (an engine or a group this build doesn't know is dropped), so a
  // file from a build with other engines or groups is never set aside for its locks.
  rollLocks: z.unknown().optional().transform(normalizeRollLocks),
  // The window's own block (#206): tolerant too, a field it doesn't know takes its default.
  ui: z.unknown().optional().transform(normalizeUiPrefs),
})

/**
 * Over IPC the renderer is untrusted: only known fields, each absent or fully valid.
 * Not `.partial()` — that admits a key present as `undefined` (structured clone keeps
 * it), and merging one would blank the field in memory and drop it from disk.
 */
const patchSchema = z.strictObject({
  autoBoot: fields.autoBoot.exactOptional(),
  midiInput: fields.midiInput.exactOptional(),
  midiClockOut: fields.midiClockOut.exactOptional(),
  xoneK2: fields.xoneK2.exactOptional(),
  qwertyOctave: fields.qwertyOctave.exactOptional(),
  typingVelocity: fields.typingVelocity.exactOptional(),
  typingLayout: fields.typingLayout.exactOptional(),
  audioOutput: fields.audioOutput.exactOptional(),
  rollLocks: fields.rollLocks.exactOptional(),
  // Normalized, never refused: the block is the window's taste, and a bad part of it is dropped.
  ui: z.record(z.string(), z.unknown()).transform(normalizeUiPrefs).exactOptional(),
})

function defaultSettings(): AppSettings {
  return {
    version: 1,
    autoBoot: true,
    midiInput: null,
    midiClockOut: null,
    xoneK2: DEFAULT_XONE_K2,
    qwertyOctave: QWERTY_OCTAVE_DEFAULT,
    typingVelocity: TYPING_VELOCITY_DEFAULT,
    typingLayout: TYPING_LAYOUT_DEFAULT,
    audioOutput: null,
    rollLocks: {},
    ui: DEFAULT_UI_PREFS,
  }
}

/**
 * `settings.json` in the instance's support dir — `USYN_APP_SUPPORT_DIR` moves it
 * (hermetic runs). app-paths.ts is the one parser of that variable.
 */
export function settingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveAppEnv(env).supportDir, 'settings.json')
}

/**
 * Boot SC at launch? The setting, unless `USYN_NO_AUTOBOOT=1|true` keeps a scripted
 * run silent — the veto is app-paths.ts's `autoBoot`, so there is one parser of it.
 */
export function autoBootEnabled(
  settings: AppSettings,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return settings.autoBoot && resolveAppEnv(env).autoBoot
}

/**
 * The app's persisted preferences, owned by main. Reads are synchronous from
 * memory; updates are validated, applied at once and written debounced and
 * atomically — `flush()` on quit makes the last change durable, or rejects.
 * A settings file the load could not read (or could not set aside) is never
 * overwritten: the store is then read-only for the session (see openJsonFile).
 */
export class SettingsStore {
  /** What loading found — main reports a set-aside or unreadable file. */
  readonly loadOutcome: JsonLoadOutcome
  #settings: AppSettings
  readonly #writer: DebouncedJsonWriter

  private constructor(
    settings: AppSettings,
    loadOutcome: JsonLoadOutcome,
    writer: DebouncedJsonWriter,
  ) {
    this.#settings = settings
    this.loadOutcome = loadOutcome
    this.#writer = writer
  }

  static async open(path: string): Promise<SettingsStore> {
    const { value, outcome, writer } = await openJsonFile(path, settingsSchema, defaultSettings)
    return new SettingsStore(value, outcome, writer)
  }

  /** True when changes apply in memory but are never written (the file was left unread). */
  get readOnly(): boolean {
    return this.#writer.readOnly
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
