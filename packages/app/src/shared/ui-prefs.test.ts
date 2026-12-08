import { describe, expect, it } from 'vitest'
import {
  cleanTags,
  DEFAULT_UI_PREFS,
  MAX_RECENT_PRESETS,
  normalizeUiPrefs,
  UI_ENGINE_VIEWS,
  withFavourite,
  withoutPreset,
  withRecent,
  withTags,
} from './ui-prefs.js'

describe("the window's preferences (#206)", () => {
  it('anything that is no block reads as the defaults', () => {
    for (const bad of [undefined, null, 3, 'narrow', []]) {
      expect(normalizeUiPrefs(bad)).toEqual(DEFAULT_UI_PREFS)
    }
  })

  it('keeps what it knows and drops the rest, field by field', () => {
    expect(
      normalizeUiPrefs({
        railNarrow: true,
        scale: 1.25,
        density: 'compact',
        engineView: 'sliders',
        seenTour: true,
        favourites: { fm: ['Bell', 'Bell', '', 7], theremin: ['x'], drum: 'Kit' },
        recents: [
          { engine: 'fm', name: 'Bell' },
          { engine: 'fm', name: 'Bell' },
          { engine: 'nope', name: 'x' },
          { engine: 'drum' },
        ],
        extra: 'ignored',
      }),
    ).toEqual({
      railNarrow: true,
      scale: 1.25,
      density: 'compact',
      engineView: 'sliders',
      seenTour: true,
      favourites: { fm: ['Bell'] },
      recents: [{ engine: 'fm', name: 'Bell' }],
      tags: {},
    })
    expect(normalizeUiPrefs({ scale: 3, density: 'huge', railNarrow: 'yes' })).toEqual(
      DEFAULT_UI_PREFS,
    )
  })

  it('the engine view: each known one is kept, anything else is the knobs', () => {
    expect(DEFAULT_UI_PREFS.engineView).toBe('knobs')
    for (const engineView of UI_ENGINE_VIEWS) {
      expect(normalizeUiPrefs({ engineView }).engineView).toBe(engineView)
    }
    for (const bad of ['faders', 'Sliders', 'K2', '', 1, null, ['sliders'], { view: 'sliders' }]) {
      expect(normalizeUiPrefs({ engineView: bad }).engineView).toBe('knobs')
    }
  })

  it('the K2 grid is a known engine view, and the knobs stay the default', () => {
    expect(UI_ENGINE_VIEWS).toEqual(['knobs', 'sliders', 'performance', 'k2'])
    expect(normalizeUiPrefs({ engineView: 'k2' }).engineView).toBe('k2')
    expect(normalizeUiPrefs({ ...DEFAULT_UI_PREFS, engineView: 'k2' })).toEqual({
      ...DEFAULT_UI_PREFS,
      engineView: 'k2',
    })
  })

  it('a recent goes first, once, and the list stays at its cap', () => {
    let recents = withRecent([], { engine: 'fm', name: 'Bell' })
    recents = withRecent(recents, { engine: 'drum', name: 'Kit' })
    recents = withRecent(recents, { engine: 'fm', name: 'Bell' })
    expect(recents).toEqual([
      { engine: 'fm', name: 'Bell' },
      { engine: 'drum', name: 'Kit' },
    ])
    for (let i = 0; i < 20; i++) recents = withRecent(recents, { engine: 'fm', name: `P${i}` })
    expect(recents).toHaveLength(MAX_RECENT_PRESETS)
    expect(recents[0]).toEqual({ engine: 'fm', name: 'P19' })
  })

  it('a star is set and cleared per engine, and an engine with none is left out', () => {
    let favourites = withFavourite({}, 'fm', 'Bell', true)
    favourites = withFavourite(favourites, 'fm', 'Glass', true)
    favourites = withFavourite(favourites, 'fm', 'Bell', true)
    expect(favourites).toEqual({ fm: ['Glass', 'Bell'] })
    favourites = withFavourite(favourites, 'fm', 'Glass', false)
    favourites = withFavourite(favourites, 'fm', 'Bell', false)
    expect(favourites).toEqual({})
  })

  it('tags are cleaned as typed, kept per engine and preset, and cleared by an empty list (#219)', () => {
    expect(cleanTags(' Pad, dark  pad ,PAD,, ')).toEqual(['pad', 'dark pad'])
    expect(cleanTags(3)).toEqual([])
    let tags = withTags({}, 'fm', 'Bell', ['bright', 'bell'])
    tags = withTags(tags, 'fm', 'Glass', ['bright'])
    expect(tags).toEqual({ fm: { Bell: ['bright', 'bell'], Glass: ['bright'] } })
    tags = withTags(tags, 'fm', 'Bell', [])
    tags = withTags(tags, 'fm', 'Glass', [])
    expect(tags).toEqual({})
    expect(
      normalizeUiPrefs({ tags: { fm: { Bell: ['Bright', 7, ''], '': ['x'] }, nope: { a: ['b'] } } })
        .tags,
    ).toEqual({ fm: { Bell: ['bright'] } })
  })

  it("a preset named like one of Object's own keys is never a key of the block", () => {
    const prefs = normalizeUiPrefs({
      favourites: { fm: ['constructor', '__proto__', 'Bell'] },
      recents: [{ engine: 'fm', name: 'toString' }],
      tags: { fm: { constructor: ['x'], Bell: ['bright'] } },
    })
    expect(prefs.favourites).toEqual({ fm: ['Bell'] })
    expect(prefs.recents).toEqual([])
    expect(prefs.tags).toEqual({ fm: { Bell: ['bright'] } })
  })
})

describe('a preset that is gone', () => {
  it('loses its star, its tags and its place in the recents; others keep theirs', () => {
    const prefs = normalizeUiPrefs({
      favourites: { fm: ['Bell', 'Glass'], drum: ['Bell'] },
      tags: { fm: { Bell: ['bright'], Glass: ['pad'] } },
      recents: [
        { engine: 'fm', name: 'Bell' },
        { engine: 'drum', name: 'Bell' },
      ],
    })
    expect(withoutPreset(prefs, 'fm', 'Bell')).toEqual({
      favourites: { fm: ['Glass'], drum: ['Bell'] },
      tags: { fm: { Glass: ['pad'] } },
      recents: [{ engine: 'drum', name: 'Bell' }],
    })
  })
})
