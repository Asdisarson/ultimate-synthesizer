import { describe, expect, it } from 'vitest'
import { ENGINE_IDS } from './catalog.js'
import { isTrackSource, TRACK_SOURCE_PREFIX, trackSource } from './track-source.js'

describe("a track's own source", () => {
  it('is one per engine, under the reserved prefix', () => {
    const sources = ENGINE_IDS.map(trackSource)
    expect(new Set(sources).size).toBe(ENGINE_IDS.length)
    expect(trackSource('fm')).toBe(`${TRACK_SOURCE_PREFIX}fm`)
    for (const source of sources) expect(isTrackSource(source)).toBe(true)
  })

  it('the whole prefix is reserved, whatever follows it', () => {
    expect(isTrackSource('track:')).toBe(true)
    expect(isTrackSource('track:theremin')).toBe(true)
  })

  it.each(['arp', 'typing', 'midi:track:fm', 'track', 'Track:fm', 'play:1'])(
    'leaves a source that only looks like one alone (%s)',
    (source) => {
      expect(isTrackSource(source)).toBe(false)
    },
  )
})
