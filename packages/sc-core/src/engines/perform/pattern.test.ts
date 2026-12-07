import { describe, expect, it } from 'vitest'
import { ENGINE_IDS } from '../catalog.js'
import {
  assertStepLocks,
  EMPTY_STEP,
  emptyPattern,
  emptyTrack,
  gateBeats,
  NUDGE_MAX,
  nudgeBeats,
  patternSchema,
  STEP_GATE_MAX,
  STEP_LOCKS_MAX,
  STEP_NOTES_MAX,
  type Step,
  stepAt,
  stepPlays,
  stepSchema,
  TRACK_LENGTH_MAX,
  trackSchema,
  withStep,
} from './pattern.js'

const note = (n: number, velocity = 100, gate = 0.5) => ({ note: n, velocity, gate })
const step = (patch: Partial<Step> = {}): Step => ({ ...EMPTY_STEP, notes: [note(60)], ...patch })

describe('the pattern', () => {
  it('holds one track per engine, each sixteen empty 1/16 steps', () => {
    const pattern = emptyPattern()
    expect(Object.keys(pattern.tracks)).toEqual([...ENGINE_IDS])
    for (const engine of ENGINE_IDS) {
      expect(pattern.tracks[engine]).toEqual({ length: 16, division: '1/16', steps: [] })
    }
    expect(patternSchema.parse(pattern)).toEqual(pattern)
  })

  it('refuses a pattern missing a track', () => {
    const { subtractive: _gone, ...rest } = emptyPattern().tracks
    expect(patternSchema.safeParse({ tracks: rest }).success).toBe(false)
  })
})

describe('a track', () => {
  it('reads a step it never wrote as empty', () => {
    expect(stepAt(emptyTrack(), 5)).toEqual(EMPTY_STEP)
    expect(EMPTY_STEP).toEqual({ notes: [], probability: 1, nudge: 0 })
  })

  it('writes a step at its position, leaving the track it came from alone', () => {
    const before = emptyTrack()
    const after = withStep(before, 3, step())
    expect(stepAt(after, 3)).toEqual(step())
    expect(stepAt(after, 2)).toEqual(EMPTY_STEP)
    expect(before.steps).toEqual([])
  })

  it('refuses a step outside 0-63', () => {
    expect(() => withStep(emptyTrack(), TRACK_LENGTH_MAX, step())).toThrow(RangeError)
    expect(() => withStep(emptyTrack(), -1, step())).toThrow(RangeError)
    expect(() => withStep(emptyTrack(), 1.5, step())).toThrow(RangeError)
  })

  it('has a length of 1-64 and one of the clock’s divisions', () => {
    const ok = (patch: object) => trackSchema.safeParse({ ...emptyTrack(), ...patch }).success
    expect(ok({ length: 1 })).toBe(true)
    expect(ok({ length: 64 })).toBe(true)
    expect(ok({ length: 0 })).toBe(false)
    expect(ok({ length: 65 })).toBe(false)
    expect(ok({ length: 7.5 })).toBe(false)
    expect(ok({ division: '1/8t' })).toBe(true)
    expect(ok({ division: '1/7' })).toBe(false)
    expect(ok({ steps: Array.from({ length: 65 }, () => EMPTY_STEP) })).toBe(false)
  })

  it('keeps the steps past its length: shortening it loses nothing', () => {
    const track = { ...withStep(emptyTrack(), 12, step()), length: 4 }
    expect(trackSchema.parse(track)).toEqual(track)
    expect(stepAt(track, 12)).toEqual(step())
  })
})

describe('a step', () => {
  const ok = (patch: Partial<Step>) => stepSchema.safeParse(step(patch)).success

  it('holds up to eight notes', () => {
    const notes = (count: number) => Array.from({ length: count }, (_, i) => note(60 + i))
    expect(ok({ notes: notes(STEP_NOTES_MAX) })).toBe(true)
    expect(ok({ notes: notes(STEP_NOTES_MAX + 1) })).toBe(false)
  })

  it('gives each note a velocity of 1-127 and a gate in steps', () => {
    expect(ok({ notes: [note(60, 1, 0.05)] })).toBe(true)
    expect(ok({ notes: [note(60, 127, STEP_GATE_MAX)] })).toBe(true)
    expect(ok({ notes: [note(60, 0)] })).toBe(false)
    expect(ok({ notes: [note(128)] })).toBe(false)
    expect(ok({ notes: [note(60, 100, 0)] })).toBe(false)
    expect(ok({ notes: [note(60, 100, STEP_GATE_MAX + 1)] })).toBe(false)
  })

  it('has a probability of 0-1 and a nudge of up to half a step either way', () => {
    expect(ok({ probability: 0 })).toBe(true)
    expect(ok({ probability: 1.01 })).toBe(false)
    expect(ok({ nudge: NUDGE_MAX })).toBe(true)
    expect(ok({ nudge: -NUDGE_MAX })).toBe(true)
    expect(ok({ nudge: 0.51 })).toBe(false)
    expect(ok({ nudge: -0.51 })).toBe(false)
  })

  it('always plays at 100 % and never at 0 %, without a draw', () => {
    const never = () => {
      throw new Error('drawn')
    }
    expect(stepPlays(step({ probability: 1 }), never)).toBe(true)
    expect(stepPlays(step({ probability: 0 }), never)).toBe(false)
  })

  it('plays when the draw falls under its probability', () => {
    expect(stepPlays(step({ probability: 0.3 }), () => 0.29)).toBe(true)
    expect(stepPlays(step({ probability: 0.3 }), () => 0.3)).toBe(false)
  })
})

describe('a step’s times, in beats', () => {
  it.each([
    ['1/16', 0.25],
    ['1/8', 0.5],
    ['1/8t', 1 / 3],
    ['1/16d', 0.375],
    ['1/1', 4],
  ] as const)('on a %s track, half a step of nudge is half of %f beats', (division, beats) => {
    expect(nudgeBeats(step({ nudge: 0.5 }), division)).toBeCloseTo(beats / 2, 12)
    expect(nudgeBeats(step({ nudge: -0.5 }), division)).toBeCloseTo(-beats / 2, 12)
    expect(nudgeBeats(step(), division)).toBe(0)
  })

  it('holds a note for its gate in steps of the track', () => {
    expect(gateBeats(note(60, 100, 0.5), '1/8')).toBe(0.25)
    expect(gateBeats(note(60, 100, 3), '1/8')).toBe(1.5)
  })
})

describe('a step’s param locks (#128)', () => {
  const ok = (locks: unknown) => stepSchema.safeParse({ ...step(), locks }).success
  const lock = (param: string, value: number) => ({ param, value })
  /** The whole pattern with `locks` on the subtractive track's first step. */
  const lockedPattern = (
    locks: Step['locks'],
    engine: 'subtractive' | 'sampler' = 'subtractive',
  ) => {
    const pattern = emptyPattern()
    return {
      tracks: { ...pattern.tracks, [engine]: withStep(emptyTrack(), 0, step({ locks })) },
    }
  }
  const patternOk = (locks: Step['locks'], engine?: 'subtractive' | 'sampler') =>
    patternSchema.safeParse(lockedPattern(locks, engine)).success

  it('are optional: a step written before them is still a step, and keeps none', () => {
    expect(stepSchema.parse(step())).toEqual(step())
    expect(ok([lock('cutoff', 400)])).toBe(true)
  })

  it('hold up to eight, never two on one param', () => {
    const params = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']
    expect(ok(params.slice(0, STEP_LOCKS_MAX).map((p) => lock(p, 0)))).toBe(true)
    expect(ok(params.slice(0, STEP_LOCKS_MAX + 1).map((p) => lock(p, 0)))).toBe(false)
    expect(ok([lock('cutoff', 400), lock('cutoff', 800)])).toBe(false)
  })

  it('never name a control the rack sets on every voice', () => {
    for (const reserved of ['freq', 'gate', 'amp', 'out', 'bend', 'glide']) {
      expect(ok([lock(reserved, 1)])).toBe(false)
    }
  })

  it('carry a finite value', () => {
    expect(ok([lock('cutoff', Number.NaN)])).toBe(false)
    expect(ok([lock('cutoff', Number.POSITIVE_INFINITY)])).toBe(false)
  })

  it('in a pattern, name one of the track engine’s params, inside its range', () => {
    expect(patternOk([lock('cutoff', 30), lock('res', 0.9)])).toBe(true)
    expect(patternOk([lock('cutoff', 18_000)])).toBe(true)
    expect(patternOk([lock('cutoff', 18_001)])).toBe(false)
    expect(patternOk([lock('cutoff', 29)])).toBe(false)
    // FM's, not the subtractive's.
    expect(patternOk([lock('index', 2)])).toBe(false)
    expect(patternOk([lock('nope', 1)])).toBe(false)
  })

  it('never lock a param that picks the voice’s SynthDef (a note-on param)', () => {
    // Unison picks the def from the engine's params, before any lock could reach the voice.
    expect(patternOk([lock('unison', 3)])).toBe(false)
  })

  it('may name a slice control: a kit ignores it at the voice, a plain Sampler plays it', () => {
    expect(patternOk([lock('start', 0.25)], 'sampler')).toBe(true)
  })

  it('assertStepLocks checks one engine’s locks the same way, throwing what is wrong', () => {
    expect(() => assertStepLocks('subtractive', [lock('cutoff', 400)])).not.toThrow()
    expect(() => assertStepLocks('subtractive', [lock('cutoff', 99_999)])).toThrow(/cutoff/)
    expect(() => assertStepLocks('subtractive', [lock('freq', 400)])).toThrow(/freq/)
    expect(() => assertStepLocks('subtractive', [lock('unison', 2)])).toThrow(/unison/)
    expect(() =>
      assertStepLocks('subtractive', [lock('cutoff', 400), lock('cutoff', 500)]),
    ).toThrow(/cutoff/)
    expect(() =>
      assertStepLocks(
        'subtractive',
        Array.from({ length: STEP_LOCKS_MAX + 1 }, () => lock('cutoff', 400)),
      ),
    ).toThrow(RangeError)
  })
})
