import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  createPresetFiles,
  exportFileName,
  importName,
  MAX_PRESET_FILE_BYTES,
  parsePresetFile,
  presetFile,
} from './preset-files.js'

const BELL = presetFile('fm', 'Bell', { ratio: 3.5, index: 4 })

describe('presets as files (#219)', () => {
  it('a written preset parses back to itself', () => {
    expect(parsePresetFile(JSON.stringify(BELL))).toEqual(BELL)
  })

  it('refuses what is not a preset, with a reason and no detail of the file', () => {
    const bad = [
      'not json',
      '{}',
      JSON.stringify({ ...BELL, engine: 'theremin' }),
      JSON.stringify({ ...BELL, version: 2 }),
      JSON.stringify({ ...BELL, name: '' }),
      JSON.stringify({ ...BELL, params: { ratio: 'high' } }),
      JSON.stringify({ ...BELL, params: { ratio: null } }),
      JSON.stringify({ ...BELL, extra: { path: '/etc/passwd' } }),
      JSON.stringify({
        ...BELL,
        params: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`p${i}`, 1])),
      }),
    ]
    for (const text of bad) expect(() => parsePresetFile(text)).toThrow(/not a preset/)
  })

  it('names an export by engine and preset, safely, and never twice', () => {
    expect(exportFileName('fm', 'Bell', () => false)).toBe('fm - Bell.usynpreset.json')
    expect(exportFileName('fm', '../../etc/passwd', () => false)).toBe(
      'fm - etc passwd.usynpreset.json',
    )
    expect(exportFileName('drum', '///', () => false)).toBe('drum - preset.usynpreset.json')
    expect(exportFileName('fm', 'Bell', (file) => file === 'fm - Bell.usynpreset.json')).toBe(
      'fm - Bell 2.usynpreset.json',
    )
  })

  it('an imported name that is taken gets a number, whatever its case', () => {
    expect(importName('Bell', ['Glass'])).toBe('Bell')
    expect(importName('Bell', ['bell', 'Bell 2'])).toBe('Bell 3')
  })

  it('exports into its folder without overwriting, and imports what the dialog picks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'usyn-presets-'))
    try {
      let pick: string | null = null
      const files = createPresetFiles(
        join(dir, 'exports'),
        {
          showOpenDialog: async () => ({ canceled: pick === null, filePaths: pick ? [pick] : [] }),
        },
        () => null,
      )
      const first = await files.export(BELL)
      const second = await files.export(BELL)
      expect((await readdir(join(dir, 'exports'))).sort()).toEqual([
        'fm - Bell 2.usynpreset.json',
        'fm - Bell.usynpreset.json',
      ])
      expect(parsePresetFile(await readFile(first, 'utf8'))).toEqual(BELL)
      expect(second).not.toBe(first)

      expect(await files.import()).toBeNull()
      pick = first
      expect(await files.import()).toEqual(BELL)
      const huge = join(dir, 'huge.json')
      await writeFile(huge, 'x'.repeat(MAX_PRESET_FILE_BYTES + 1))
      pick = huge
      await expect(files.import()).rejects.toThrow(/too large/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
