import { describe, expect, it } from 'vitest'
import {
  DEFAULT_UI_PREFS,
  MAX_RECENT_PRESETS,
  normalizeUiPrefs,
  withFavourite,
  withRecent,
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
      seenTour: true,
      favourites: { fm: ['Bell'] },
      recents: [{ engine: 'fm', name: 'Bell' }],
    })
    expect(normalizeUiPrefs({ scale: 3, density: 'huge', railNarrow: 'yes' })).toEqual(
      DEFAULT_UI_PREFS,
    )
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
})
