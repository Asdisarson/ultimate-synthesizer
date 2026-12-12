import {
  type ClockState,
  emptyPattern,
  emptySeqSnapshot,
  type Pattern,
  type SeqSnapshot,
  SLICE_NONE,
  type Step,
  sliceNote,
} from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import {
  bankView,
  barsRequest,
  beatAt,
  cellAt,
  chainRepeatsBy,
  chainWithLink,
  chainWithoutLink,
  clampPage,
  divisionRequest,
  dragVelocity,
  lanesFor,
  lengthRequest,
  lockCandidates,
  NOTE_DEFAULTS,
  pageCount,
  pageSteps,
  patternWithOverlay,
  playheadStep,
  playheads,
  slotClickRequest,
  slotLetter,
  stepEdit,
  stepIsUnwritten,
  stepKey,
  stepsRequest,
  withLock,
  withNoteChanged,
  withNoteToggled,
  withNudge,
  withoutLock,
  withProbability,
} from './sequencer-view.js'

const EMPTY: Step = emptyPattern().tracks.fm.steps[0] ?? {
  notes: [],
  probability: 1,
  nudge: 0,
}

function snapshot(patch: Partial<SeqSnapshot>): SeqSnapshot {
  return { ...emptySeqSnapshot(), ...patch }
}

describe('pages', () => {
  it('counts sixteen steps a page and keeps a page inside the track', () => {
    expect(pageCount(16)).toBe(1)
    expect(pageCount(17)).toBe(2)
    expect(pageCount(64)).toBe(4)
    expect(clampPage(9, 32)).toBe(1)
    expect(clampPage(-2, 32)).toBe(0)
    expect(pageSteps(24, 1)).toEqual({ first: 16, inLength: 8 })
  })
})

describe('cellAt', () => {
  const box = { width: 160, height: 120 }
  it('maps a point to a column of sixteen and a row', () => {
    expect(cellAt({ x: 0, y: 0 }, box, 12)).toEqual({ column: 0, row: 0 })
    expect(cellAt({ x: 159, y: 119 }, box, 12)).toEqual({ column: 15, row: 11 })
    expect(cellAt({ x: 85, y: 35 }, box, 12)).toEqual({ column: 8, row: 3 })
  })
  it('refuses a point outside', () => {
    expect(cellAt({ x: -1, y: 5 }, box, 12)).toBeNull()
    expect(cellAt({ x: 160, y: 5 }, box, 12)).toBeNull()
    expect(cellAt({ x: 5, y: 5 }, { width: 0, height: 0 }, 12)).toBeNull()
  })
})

describe('step edits', () => {
  it('toggles a note in at the defaults and out again', () => {
    const on = withNoteToggled(EMPTY, 60)
    expect(on.notes).toEqual([{ note: 60, ...NOTE_DEFAULTS }])
    expect(withNoteToggled(on, 60).notes).toEqual([])
  })
  it('keeps a step’s notes sorted', () => {
    const step = withNoteToggled(withNoteToggled(EMPTY, 64), 60)
    expect(step.notes.map((n) => n.note)).toEqual([60, 64])
  })
  it('clamps a velocity and rounds a gate', () => {
    const step = withNoteToggled(EMPTY, 60)
    expect(withNoteChanged(step, 60, { velocity: 300 }).notes[0]?.velocity).toBe(127)
    expect(withNoteChanged(step, 60, { velocity: -4 }).notes[0]?.velocity).toBe(1)
    expect(withNoteChanged(step, 60, { gate: 0.512 }).notes[0]?.gate).toBeCloseTo(0.5)
  })
  it('turns a vertical drag into a velocity', () => {
    expect(dragVelocity(100, 10)).toBe(110)
    expect(dragVelocity(100, 90)).toBe(127)
    expect(dragVelocity(10, -50)).toBe(1)
  })
  it('knows an unwritten step', () => {
    expect(stepIsUnwritten(EMPTY)).toBe(true)
    expect(stepIsUnwritten(withNoteToggled(EMPTY, 60))).toBe(false)
    expect(stepIsUnwritten(withProbability(EMPTY, 0.5))).toBe(false)
    expect(stepIsUnwritten(withNudge(EMPTY, 0.1))).toBe(false)
  })
  it('adds and removes a lock', () => {
    const [param] = lockCandidates('fm', EMPTY)
    expect(param).toBeDefined()
    if (!param) return
    const locked = withLock(EMPTY, { param: param.id, value: param.default })
    expect(locked.locks).toHaveLength(1)
    expect(lockCandidates('fm', locked).some((p) => p.id === param.id)).toBe(false)
    expect(stepIsUnwritten(locked)).toBe(false)
    expect(withoutLock(locked, param.id).locks ?? []).toHaveLength(0)
  })
})

describe('edits to requests', () => {
  it('an unwritten step goes as a clear, a written one whole', () => {
    expect(stepEdit('fm', 3, EMPTY, 2)).toEqual({
      op: 'clearStep',
      engine: 'fm',
      index: 3,
      slot: 2,
    })
    const written = withNoteToggled(EMPTY, 60)
    expect(stepEdit('fm', 3, written)).toMatchObject({
      op: 'step',
      engine: 'fm',
      index: 3,
      notes: written.notes,
      locks: [],
    })
    expect(stepEdit('fm', 3, written)).not.toHaveProperty('slot')
  })
  it('wraps edits in one request', () => {
    const edit = stepEdit('fm', 0, EMPTY)
    expect(stepsRequest([edit, edit])).toEqual({ steps: [edit, edit] })
  })
  it('range-checks length, bars and answers a division', () => {
    expect(lengthRequest('fm', 32)).toEqual({ steps: [{ op: 'track', engine: 'fm', length: 32 }] })
    expect(lengthRequest('fm', 0)).toBeNull()
    expect(lengthRequest('fm', 9999)).toBeNull()
    expect(barsRequest(2)).toEqual({ steps: [{ op: 'bars', bars: 2 }] })
    expect(barsRequest(0)).toBeNull()
    expect(divisionRequest('fm', '1/8')).toEqual({
      steps: [{ op: 'track', engine: 'fm', division: '1/8' }],
    })
  })
  it('lays the overlay over the slot it names only', () => {
    const base: Pattern = emptyPattern()
    const step = withNoteToggled(EMPTY, 60)
    const shown = patternWithOverlay(base, 1, {
      [stepKey(1, 'fm', 2)]: step,
      [stepKey(0, 'fm', 5)]: step,
    })
    expect(shown.tracks.fm.steps[2]).toEqual(step)
    expect(shown.tracks.fm.steps[5]).not.toEqual(step)
    expect(patternWithOverlay(base, 1, {})).toBe(base)
  })
  it('the overlay can write a step the pattern lacks', () => {
    const base = emptyPattern()
    const step = withNoteToggled(EMPTY, 62)
    const length = base.tracks.fm.length
    const shown = patternWithOverlay(base, 0, { [stepKey(0, 'fm', length + 4)]: step })
    expect(shown.tracks.fm.steps[length + 4]).toEqual(step)
  })
})

describe('lanes', () => {
  it('has none for a pitched engine', () => {
    expect(lanesFor('fm', undefined, undefined)).toBeNull()
    expect(lanesFor('sampler', undefined, undefined)).toBeNull()
  })
  it('gives the Drum one lane a piece in Kit, by note', () => {
    const lanes = lanesFor('drum', { map: 0 }, undefined)
    expect(lanes).not.toBeNull()
    if (lanes === null) return
    expect(lanes.length).toBeGreaterThan(1)
    const notes = lanes.map((l) => l.note)
    expect([...notes].sort((a, b) => a - b)).toEqual(notes)
    expect(new Set(notes).size).toBe(notes.length)
    expect(lanes[0]?.note).toBeGreaterThanOrEqual(36)
  })
  it('gives the Drum no lanes in Pitched', () => {
    expect(lanesFor('drum', { map: 1 }, undefined)).toBeNull()
  })
  it('gives a Sampler with slices one lane a slice, and none without', () => {
    expect(lanesFor('sampler', undefined, SLICE_NONE)).toBeNull()
    const lanes = lanesFor('sampler', undefined, { points: [0, 0.5], frames: null })
    expect(lanes).toEqual([
      { note: sliceNote(0), label: 'Slice 1' },
      { note: sliceNote(1), label: 'Slice 2' },
    ])
  })
})

describe('the bank', () => {
  it('marks live, queued, empty and chained slots', () => {
    const base = emptySeqSnapshot()
    const slots = base.slots.map((s, i) => (i === 2 ? { ...s, empty: false, bars: 2 } : s))
    const view = bankView(
      snapshot({
        current: 2,
        queued: 5,
        slots,
        chain: { links: [{ pattern: 5, repeats: 1 }], loop: true },
      }),
    )
    expect(view).toHaveLength(16)
    expect(view[2]).toMatchObject({ state: 'live', empty: false, bars: 2, letter: 'C' })
    expect(view[5]).toMatchObject({ state: 'queued', chained: true })
    expect(view[0]).toMatchObject({ state: 'idle', empty: true, chained: false })
    expect(slotLetter(0)).toBe('A')
    expect(slotLetter(15)).toBe('P')
  })
  it('queues from the bank, takes a queued one back, ignores the live one', () => {
    expect(slotClickRequest(snapshot({ current: 0, queued: null }), 3)).toEqual({
      transport: { queue: 3 },
    })
    expect(slotClickRequest(snapshot({ current: 0, queued: 3 }), 3)).toEqual({
      transport: { queue: null },
    })
    expect(slotClickRequest(snapshot({ current: 0, queued: null }), 0)).toBeNull()
    expect(slotClickRequest(snapshot({ current: 0, queued: 3 }), 0)).toEqual({
      transport: { queue: null },
    })
  })
})

describe('the chain', () => {
  const chain = { links: [{ pattern: 0, repeats: 1 }], loop: true }
  it('adds, removes and counts repeats within bounds', () => {
    const more = chainWithLink(chain, 3)
    expect(more?.links).toHaveLength(2)
    expect(chainWithoutLink(more ?? chain, 0).links).toEqual([{ pattern: 3, repeats: 1 }])
    expect(chainRepeatsBy(chain, 0, 2).links[0]?.repeats).toBe(3)
    expect(chainRepeatsBy(chain, 0, -5).links[0]?.repeats).toBe(1)
    expect(chainRepeatsBy(chain, 0, 9999).links[0]?.repeats).toBeLessThan(9999)
  })
})

describe('the playhead', () => {
  const clock = (patch: Partial<ClockState>): ClockState =>
    ({
      bpm: 120,
      beat: 4,
      beatAtMs: 1000,
      running: true,
      ...patch,
    }) as ClockState
  it('interpolates the beat from the last beat event', () => {
    expect(beatAt(clock({}), 1500)).toBeCloseTo(5)
    expect(beatAt(clock({ running: false }), 99999)).toBe(4)
  })
  it('steps on from the last read by the divisions the clock has passed', () => {
    // 1/16: four steps a beat. A read at step 3 on beat 4; half a beat later: step 5.
    expect(playheadStep({ step: 3, beat: 4 }, 4.5, '1/16', 16)).toBe(5)
    expect(playheadStep({ step: 3, beat: 4 }, 4, '1/16', 16)).toBe(3)
    // wraps at the track's length
    expect(playheadStep({ step: 15, beat: 4 }, 4.25, '1/16', 16)).toBe(0)
  })
  it('gives none for a track without a step and none without a read', () => {
    const pattern = emptyPattern()
    expect(playheads(null, 5, pattern)).toEqual({})
    const heads = playheads({ steps: { fm: 2, drum: null }, beat: 4 }, 4, pattern)
    expect(heads.fm).toBe(2)
    expect(heads.drum).toBeUndefined()
  })
})
