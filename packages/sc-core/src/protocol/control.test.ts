import { describe, expect, it } from 'vitest'
import { defaultMixState } from '../engines/mix/mix-state.js'
import { DEFAULT_MODULATION } from '../engines/mix/modulation.js'
import { DEFAULT_PERFORMANCE } from '../engines/perform/schema.js'
import {
  appStateSchema,
  clockParamsSchema,
  clockStatus,
  controlMethodSchema,
  PROTOCOL_VERSION,
  performParamsSchema,
  serverFrameSchema,
} from './control.js'

const APP_STATE = {
  sessionState: 'off',
  booted: false,
  masterVolumeDb: 0,
  masterMono: false,
  masterMonoNote: null,
  lastEval: null,
  activeEngine: 'fm',
  perform: { engine: 'fm', performance: DEFAULT_PERFORMANCE, transpose: 0 },
  clock: { bpm: 120, source: 'internal', locked: true, running: true, sync: 'internal' },
  mix: defaultMixState(),
  mod: DEFAULT_MODULATION,
}

describe('control protocol v6', () => {
  it('speaks protocol version 6 (seq is not wire-compatible with v5)', () => {
    expect(PROTOCOL_VERSION).toBe(6)
  })

  it.each(['engine', 'perform', 'clock', 'mix', 'mod', 'bench', 'seq'])(
    'has a %s method',
    (method) => {
      expect(controlMethodSchema.safeParse(method).success).toBe(true)
    },
  )

  // The MCP's AppClient drops any frame serverFrameSchema rejects.
  it.each(['engine', 'voices', 'perform', 'clock', 'mix', 'mod', 'bench', 'seq'])(
    'passes %s event frames through serverFrameSchema',
    (event) => {
      const frame = { event, data: { kind: event } }
      expect(serverFrameSchema.parse(frame)).toEqual(frame)
    },
  )

  it('still rejects an event kind it does not know', () => {
    expect(serverFrameSchema.safeParse({ event: 'bogus', data: {} }).success).toBe(false)
  })

  it('carries the active engine, its performance block with transpose, the clock, the mix and the modulation in the app state', () => {
    expect(appStateSchema.parse(APP_STATE)).toEqual(APP_STATE)
    expect(appStateSchema.safeParse({ ...APP_STATE, activeEngine: undefined }).success).toBe(false)
    expect(appStateSchema.safeParse({ ...APP_STATE, activeEngine: 'theremin' }).success).toBe(false)
    expect(appStateSchema.safeParse({ ...APP_STATE, perform: undefined }).success).toBe(false)
    expect(appStateSchema.safeParse({ ...APP_STATE, clock: undefined }).success).toBe(false)
    expect(appStateSchema.safeParse({ ...APP_STATE, mix: undefined }).success).toBe(false)
    expect(appStateSchema.safeParse({ ...APP_STATE, mod: undefined }).success).toBe(false)
  })
})

describe('the perform method (50.7)', () => {
  it('gets the active engine, or a named one', () => {
    expect(performParamsSchema.parse({ action: 'get' })).toEqual({ action: 'get' })
    expect(performParamsSchema.parse({ action: 'get', engine: 'fm' })).toEqual({
      action: 'get',
      engine: 'fm',
    })
    expect(performParamsSchema.safeParse({ action: 'get', engine: 'theremin' }).success).toBe(false)
  })

  it('sets a partial block and the global transpose', () => {
    const set = {
      action: 'set',
      engine: 'subtractive',
      performance: { arp: { on: true, division: '1/8t' }, scale: { root: 2, name: 'dorian' } },
      transpose: -12,
    }
    expect(performParamsSchema.parse(set)).toEqual(set)
  })

  it('refuses a set that changes nothing', () => {
    expect(performParamsSchema.safeParse({ action: 'set' }).success).toBe(false)
    expect(performParamsSchema.safeParse({ action: 'set', engine: 'fm' }).success).toBe(false)
  })

  it('refuses an empty performance patch with no transpose: a set must change something', () => {
    const empty = performParamsSchema.safeParse({ action: 'set', performance: {} })
    expect(empty.success).toBe(false)
    expect(empty.error?.issues[0]?.message).toMatch(/must change something/)
    expect(
      performParamsSchema.safeParse({ action: 'set', engine: 'fm', performance: {} }).success,
    ).toBe(false)
    // An empty patch beside a transpose still changes something.
    expect(
      performParamsSchema.safeParse({ action: 'set', performance: {}, transpose: 2 }).success,
    ).toBe(true)
  })

  it.each([
    ['an unknown field', { performance: { tempo: 120 } }],
    ['an arp field out of range', { performance: { arp: { octaves: 5 } } }],
    ['a division the clock lacks', { performance: { arp: { division: '1/64' } } }],
    ['a transpose past two octaves', { transpose: 25 }],
    ['a fractional transpose', { transpose: 1.5 }],
    ['a glide over 2 s', { performance: { glide: 3 } }],
  ])('refuses %s', (_what, fields) => {
    expect(performParamsSchema.safeParse({ action: 'set', ...fields }).success).toBe(false)
  })
})

describe('the arp pattern on the wire (#135, 74.11)', () => {
  const ROW = [
    { kind: 'play', accent: true },
    { kind: 'rest', accent: false },
    { kind: 'tie', accent: false },
  ]
  const withRow = (pattern: unknown) => ({
    ...APP_STATE,
    perform: {
      ...APP_STATE.perform,
      performance: { ...DEFAULT_PERFORMANCE, arp: { ...DEFAULT_PERFORMANCE.arp, pattern } },
    },
  })

  it('a perform set carries a whole row, or an empty one to clear it', () => {
    const set = { action: 'set', engine: 'fm', performance: { arp: { pattern: ROW } } }
    expect(performParamsSchema.parse(set)).toEqual(set)
    const clear = { action: 'set', performance: { arp: { pattern: [] } } }
    expect(performParamsSchema.parse(clear)).toEqual(clear)
  })

  it('a cell sent without an accent arrives not accented', () => {
    const parsed = performParamsSchema.parse({
      action: 'set',
      performance: { arp: { pattern: [{ kind: 'tie' }] } },
    })
    expect(parsed).toMatchObject({
      performance: { arp: { pattern: [{ kind: 'tie', accent: false }] } },
    })
  })

  it.each([
    ['seventeen cells', Array.from({ length: 17 }, () => ({ kind: 'play', accent: false }))],
    ['an unknown kind', [{ kind: 'slide', accent: false }]],
    ['an octave per cell', [{ kind: 'play', accent: false, octave: 1 }]],
    ['a row that is not a list', 'x.-X'],
  ])('refuses a set with %s', (_what, pattern) => {
    expect(
      performParamsSchema.safeParse({ action: 'set', performance: { arp: { pattern } } }).success,
    ).toBe(false)
  })

  it('the app state passes with a row and with none: the field is optional, so an app from before it still passes', () => {
    expect(appStateSchema.parse(withRow(ROW))).toEqual(withRow(ROW))
    const none = appStateSchema.parse(APP_STATE)
    expect(none).toEqual(APP_STATE)
    expect('pattern' in none.perform.performance.arp).toBe(false)
    expect(appStateSchema.safeParse(withRow([{ kind: 'slide', accent: false }])).success).toBe(
      false,
    )
  })
})

describe('the clock method (50.7)', () => {
  it('gets, sets bpm and source, and taps', () => {
    expect(clockParamsSchema.parse({ action: 'get' })).toEqual({ action: 'get' })
    expect(clockParamsSchema.parse({ action: 'set', bpm: 98.5, source: 'midi' })).toEqual({
      action: 'set',
      bpm: 98.5,
      source: 'midi',
    })
    expect(clockParamsSchema.parse({ action: 'tap' })).toEqual({ action: 'tap' })
  })

  it.each([
    ['a set that changes nothing', { action: 'set' }],
    ['a tempo under 20', { action: 'set', bpm: 10 }],
    ['a tempo over 300', { action: 'set', bpm: 301 }],
    ['an unknown source', { action: 'set', source: 'link' }],
    ['an unknown field', { action: 'tap', bpm: 120 }],
  ])('refuses %s', (_what, params) => {
    expect(clockParamsSchema.safeParse(params).success).toBe(false)
  })

  it('reads a status from the clock event: no beat, no time base', () => {
    expect(
      clockStatus({
        bpm: 97,
        source: 'midi',
        locked: false,
        running: true,
        sync: 'lost',
        beat: 12,
        beatAtMs: 1_000_000,
        beatsPerBar: 4,
      }),
    ).toEqual({ bpm: 97, source: 'midi', locked: false, running: true, sync: 'lost' })
  })
})
