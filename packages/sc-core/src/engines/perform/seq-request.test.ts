import { describe, expect, it } from 'vitest'
import { ENGINE_IDS } from '../catalog.js'
import { emptyBank } from './bank.js'
import { emptyPattern } from './pattern.js'
import {
  planStepEdits,
  projectSeqSurface,
  type SeqState,
  seqIsRead,
  seqParamsSchema,
  seqSnapshotOf,
  slotSummary,
} from './seq-request.js'

const note = (value: number) => ({ note: value, velocity: 100, gate: 0.5 })
const ok = (request: unknown) => seqParamsSchema.safeParse(request).success

describe('seqParamsSchema (#136)', () => {
  it('takes no part at all: that is a read', () => {
    expect(ok({})).toBe(true)
    expect(seqIsRead(seqParamsSchema.parse({}))).toBe(true)
    expect(seqIsRead(seqParamsSchema.parse({ pattern: 3 }))).toBe(true)
    expect(seqIsRead(seqParamsSchema.parse({ pattern: 3, keep: true }))).toBe(false)
  })

  it('takes every part', () => {
    expect(
      ok({
        pattern: 2,
        steps: [
          { op: 'step', engine: 'drum', index: 0, notes: [note(36)] },
          { op: 'clearStep', slot: 1, engine: 'drum', index: 0 },
          { op: 'track', engine: 'fm', length: 8, division: '1/8t' },
          { op: 'bars', bars: 2 },
          { op: 'pattern', slot: 4, pattern: emptyPattern() },
          { op: 'clearPattern' },
        ],
        chain: { links: [{ pattern: 0, repeats: 2 }], loop: false },
        transport: { play: true, queue: 3 },
        mutes: { drum: true },
        record: true,
        keep: true,
        metronome: { on: true, level: -6 },
        set: { save: 'A' },
      }),
    ).toBe(true)
  })

  it.each([
    ['an unknown part', { holdStep: { engine: 'fm', index: 0 } }],
    ['an empty steps list', { steps: [] }],
    ['a step edit with no field', { steps: [{ op: 'step', engine: 'fm', index: 0 }] }],
    ['a step past 63', { steps: [{ op: 'clearStep', engine: 'fm', index: 64 }] }],
    ['a slot past 15', { steps: [{ op: 'bars', slot: 16, bars: 1 }] }],
    ['an engine that is not one', { steps: [{ op: 'clearStep', engine: 'theremin', index: 0 }] }],
    [
      'nine notes',
      { steps: [{ op: 'step', engine: 'fm', index: 0, notes: Array(9).fill(note(60)) }] },
    ],
    ['a track edit with nothing in it', { steps: [{ op: 'track', engine: 'fm' }] }],
    ['a bad division', { steps: [{ op: 'track', engine: 'fm', division: '1/5' }] }],
    ['bars 0', { steps: [{ op: 'bars', bars: 0 }] }],
    [
      'an unknown field in an edit',
      { steps: [{ op: 'clearStep', engine: 'fm', index: 0, step: 1 }] },
    ],
    ['a chain with nothing in it', { chain: {} }],
    ['a chain link past the bank', { chain: { links: [{ pattern: 16, repeats: 1 }] } }],
    ['a transport with nothing in it', { transport: {} }],
    ['play and stop together', { transport: { play: true, stop: true } }],
    ['a queue past the bank', { transport: { queue: 16 } }],
    ['mutes naming no engine', { mutes: {} }],
    ['a mute of a made-up engine', { mutes: { theremin: true } }],
    ['keep: false', { keep: false }],
    ['a metronome with nothing in it', { metronome: {} }],
    ['a metronome level below the range', { metronome: { level: -100 } }],
    ['two set actions', { set: { save: 'a', load: 'b' } }],
    ['an empty set name', { set: { save: '' } }],
    ['undefined fields (the wire has none)', { keep: undefined }],
  ])('refuses %s', (_name, request) => {
    expect(ok(request)).toBe(false)
  })
})

describe('planStepEdits (#136)', () => {
  const patterns = emptyBank().patterns

  it('plays the edits over the patterns without touching them, answering each touched slot', () => {
    const planned = planStepEdits(
      [
        { op: 'step', engine: 'drum', index: 2, notes: [note(36)] },
        { op: 'step', slot: 7, engine: 'fm', index: 0, notes: [note(60)], probability: 0.5 },
        { op: 'step', engine: 'drum', index: 2, nudge: 0.25 },
      ],
      patterns,
      3,
    )
    expect([...planned.keys()]).toEqual([3, 7])
    expect(planned.get(3)?.tracks.drum.steps[2]).toEqual({
      notes: [note(36)],
      probability: 1,
      nudge: 0.25,
    })
    expect(planned.get(7)?.tracks.fm.steps[0]?.probability).toBe(0.5)
    expect(patterns[3]?.tracks.drum.steps).toEqual([])
  })

  it('names the edit that breaks the model, and checks a lock against its track’s engine', () => {
    expect(() =>
      planStepEdits(
        [
          { op: 'step', engine: 'drum', index: 0, notes: [note(36)] },
          { op: 'step', engine: 'fm', index: 0, locks: [{ param: 'cutoff', value: 1 }] },
        ],
        patterns,
        0,
      ),
    ).toThrow(/steps\[1\].*no param 'cutoff'/)
    // The same lock on the engine that has it is fine.
    expect(() =>
      planStepEdits(
        [{ op: 'step', engine: 'subtractive', index: 0, locks: [{ param: 'cutoff', value: 900 }] }],
        patterns,
        0,
      ),
    ).not.toThrow()
  })

  it('a step edit never makes locks of an empty list, and a cleared step trims the track', () => {
    const planned = planStepEdits(
      [
        { op: 'step', engine: 'fm', index: 5, notes: [note(60)] },
        { op: 'step', engine: 'fm', index: 5, locks: [] },
        { op: 'step', engine: 'fm', index: 9, notes: [note(62)] },
        { op: 'clearStep', engine: 'fm', index: 9 },
      ],
      patterns,
      0,
    )
    const steps = planned.get(0)?.tracks.fm.steps ?? []
    expect(steps).toHaveLength(6)
    expect(steps[5]).not.toHaveProperty('locks')
  })

  it('refuses a slot that is not in the bank', () => {
    expect(() => planStepEdits([{ op: 'bars', bars: 2 }], patterns, 16)).toThrow(/no pattern 16/)
  })
})

describe('the state’s projections (#136)', () => {
  const state: SeqState = {
    playing: true,
    countingIn: false,
    current: 2,
    queued: 3,
    chainPosition: { link: 1, repeat: 2 },
    mutes: Object.fromEntries(ENGINE_IDS.map((id) => [id, id === 'fm'])) as SeqState['mutes'],
    slots: emptyBank().patterns.map(slotSummary),
    following: true,
    chain: { links: [{ pattern: 1, repeats: 2 }], loop: true },
    pattern: emptyPattern(),
    recordArmed: true,
    metronome: { on: true, level: -6 },
    sets: ['Secret name'],
    kept: 4,
    position: { countingIn: false, bar: 1, beat: 2, steps: {} as never },
    read: { slot: 0, pattern: emptyPattern() },
    keep: { written: 1, dropped: 0, engines: ['fm'] },
  }

  it('a surface hears the transport, the live and queued slot, the mutes and the slots: nothing else, no chain place', () => {
    const surface = projectSeqSurface(state)
    expect(Object.keys(surface).sort()).toEqual(
      ['countingIn', 'current', 'mutes', 'playing', 'queued', 'slots'].sort(),
    )
    expect(JSON.stringify(surface)).not.toMatch(/Secret|pattern"|tracks|steps|recordArmed|kept/)
  })

  it('the event carries the answer without its position and its one-off fields', () => {
    const snapshot = seqSnapshotOf(state)
    expect(snapshot).not.toHaveProperty('position')
    expect(snapshot).not.toHaveProperty('read')
    expect(snapshot).not.toHaveProperty('keep')
    expect(snapshot.pattern).toBeDefined()
    expect(snapshot.sets).toEqual(['Secret name'])
  })
})
