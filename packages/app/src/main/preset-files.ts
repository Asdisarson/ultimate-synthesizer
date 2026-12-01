/**
 * Presets as files (#219): an engine's knob values written to a JSON file the
 * user can keep or send, and read back from one. Main names and writes the
 * export under its own `exports` folder; an import's path comes from main's
 * own open dialog, never from a page. A file is untrusted: it is parsed
 * strictly, and its values still go through the rack's `setParams`, which
 * clamps each to its param's range and drops what the engine doesn't have.
 *
 * A file carries the knobs and switches only: not a sample, not the effects
 * chain, not the playing settings.
 */
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ENGINE_IDS, type EngineId, MAX_PRESET_NAME } from '@usyn/sc-core/engines'
import type { BrowserWindow, OpenDialogOptions } from 'electron'
import { z } from 'zod'

export const PRESET_FILE_FORMAT = 'ultimate-synthesizer-preset'
export const PRESET_FILE_EXTENSION = 'usynpreset.json'
/** A preset file is a few hundred bytes; anything near this is not one. */
export const MAX_PRESET_FILE_BYTES = 256 * 1024
const MAX_PARAMS = 256

const presetFileSchema = z.strictObject({
  format: z.literal(PRESET_FILE_FORMAT),
  version: z.literal(1),
  engine: z.enum(ENGINE_IDS),
  name: z.string().trim().min(1).max(MAX_PRESET_NAME),
  params: z
    .record(z.string().min(1).max(64), z.number().finite())
    .refine((params) => Object.keys(params).length <= MAX_PARAMS, 'too many params'),
})
export type PresetFile = z.infer<typeof presetFileSchema>

export function presetFile(
  engine: EngineId,
  name: string,
  params: Readonly<Record<string, number>>,
): PresetFile {
  return {
    format: PRESET_FILE_FORMAT,
    version: 1,
    engine,
    name: name.trim(),
    params: { ...params },
  }
}

/** The preset a file's text holds. Throws with a reason a user can read. */
export function parsePresetFile(text: string): PresetFile {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error('the file is not a preset: it is not JSON')
  }
  const parsed = presetFileSchema.safeParse(json)
  if (!parsed.success) throw new Error('the file is not a preset this version can read')
  return parsed.data
}

/** A name safe as a file name: letters, digits, spaces, dashes; never empty, never a path. */
export function exportFileName(
  engine: EngineId,
  name: string,
  taken: (file: string) => boolean,
): string {
  const safe = name
    .replace(/[^\p{L}\p{N} _-]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 60)
  const stem = `${engine} - ${safe || 'preset'}`
  for (let n = 1; ; n++) {
    const file = `${n === 1 ? stem : `${stem} ${n}`}.${PRESET_FILE_EXTENSION}`
    if (!taken(file)) return file
  }
}

export interface PresetFiles {
  /** Write the preset under the exports folder; resolves with its full path. */
  export(file: PresetFile): Promise<string>
  /** Ask the user for a file and read the preset in it; null on a cancel. */
  import(): Promise<PresetFile | null>
}

export interface PresetDialog {
  showOpenDialog(
    window: BrowserWindow | null,
    options: OpenDialogOptions,
  ): Promise<{ readonly canceled: boolean; readonly filePaths: readonly string[] }>
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

export function createPresetFiles(
  dir: string,
  dialog: PresetDialog,
  getWindow: () => BrowserWindow | null,
): PresetFiles {
  let open = false
  return {
    async export(file) {
      await mkdir(dir, { recursive: true })
      const written = new Set<string>()
      let name = exportFileName(file.engine, file.name, (candidate) => written.has(candidate))
      // Never over a file that is there: the next free name.
      while (await exists(join(dir, name))) {
        written.add(name)
        name = exportFileName(file.engine, file.name, (candidate) => written.has(candidate))
      }
      const path = join(dir, name)
      await writeFile(path, `${JSON.stringify(file, null, 2)}\n`, { flag: 'wx' })
      return path
    },
    async import() {
      if (open) return null
      open = true
      try {
        const picked = await dialog.showOpenDialog(getWindow(), {
          title: 'Import a preset',
          properties: ['openFile'],
          filters: [{ name: 'Presets', extensions: ['json'] }],
        })
        const path = picked.canceled ? undefined : picked.filePaths[0]
        if (!path) return null
        if ((await stat(path)).size > MAX_PRESET_FILE_BYTES) {
          throw new Error('the file is too large to be a preset')
        }
        return parsePresetFile(await readFile(path, 'utf8'))
      } finally {
        open = false
      }
    },
  }
}

/** `name`, or `name 2`, `name 3`… when a preset of the engine already has it (any case). */
export function importName(name: string, taken: readonly string[]): string {
  const has = (candidate: string) =>
    taken.some((existing) => existing.toLowerCase() === candidate.toLowerCase())
  if (!has(name)) return name
  for (let n = 2; ; n++) {
    const candidate = `${name.slice(0, MAX_PRESET_NAME - 4)} ${n}`
    if (!has(candidate)) return candidate
  }
}
