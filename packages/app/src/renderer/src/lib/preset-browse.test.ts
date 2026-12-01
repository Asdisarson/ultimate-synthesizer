import { getEngine } from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import { browsePresets } from './preset-browse.js'

const fm = getEngine('fm')
const factory = fm.presets.map((preset) => preset.name)
const none = { favourites: {}, recents: [] }

describe('browsePresets (#218)', () => {
  it("lists the engine's factory presets, then the user's, and no empty section", () => {
    expect(browsePresets(fm, [], none, '').map((section) => section.id)).toEqual(['factory'])
    const sections = browsePresets(fm, ['Mine', 'Other'], none, '')
    expect(sections.map((section) => section.id)).toEqual(['factory', 'user'])
    expect(sections[0]?.rows.map((row) => row.name)).toEqual(factory)
    expect(sections[1]?.rows.map((row) => row.name)).toEqual(['Mine', 'Other'])
  })

  it('narrows every section by what is typed, anywhere in the name, any case', () => {
    const sections = browsePresets(fm, ['My Bell', 'Pad'], none, '  BELL ')
    const names = sections.flatMap((section) => section.rows.map((row) => row.name))
    expect(names).toContain('My Bell')
    expect(names).not.toContain('Pad')
    expect(names.every((name) => name.toLowerCase().includes('bell'))).toBe(true)
    expect(browsePresets(fm, ['Pad'], none, 'zzzz')).toEqual([])
  })

  it('a starred preset is under Favourites and still in its own section, marked in both', () => {
    const first = factory[0] as string
    const sections = browsePresets(
      fm,
      ['Mine'],
      { favourites: { fm: ['Mine', first] }, recents: [] },
      '',
    )
    expect(sections.map((section) => section.id)).toEqual(['favourites', 'factory', 'user'])
    expect(sections[0]?.rows.map((row) => row.name).sort()).toEqual([first, 'Mine'].sort())
    expect(sections[1]?.rows.find((row) => row.name === first)?.starred).toBe(true)
    expect(sections[2]?.rows[0]?.starred).toBe(true)
  })

  it("recents come first, name another engine's, and drop a preset of this engine that is gone", () => {
    const sections = browsePresets(
      fm,
      ['Mine'],
      {
        favourites: { drum: ['Kit'] },
        recents: [
          { engine: 'drum', name: 'Kit' },
          { engine: 'fm', name: 'Mine' },
          { engine: 'fm', name: 'Deleted since' },
        ],
      },
      '',
    )
    expect(sections[0]?.id).toBe('recent')
    expect(sections[0]?.rows).toEqual([
      { engine: 'drum', name: 'Kit', starred: true, tags: [], from: 'Drum' },
      { engine: 'fm', name: 'Mine', starred: false, tags: [] },
    ])
  })

  it('a tag finds its presets by its start, alone or with a word of the name (#219)', () => {
    const prefs = { ...none, tags: { fm: { Mine: ['dark pad', 'slow'], Other: ['bright'] } } }
    const names = (query: string) =>
      browsePresets(fm, ['Mine', 'Other'], prefs, query).flatMap((section) =>
        section.rows.map((row) => row.name),
      )
    expect(names('dark')).toEqual(['Mine'])
    expect(names('slo mi')).toEqual(['Mine'])
    expect(names('bri')).toEqual(['Other'])
    expect(names('pad')).toEqual([])
    expect(browsePresets(fm, ['Mine'], prefs, '')[1]?.rows[0]?.tags).toEqual(['dark pad', 'slow'])
  })
})
