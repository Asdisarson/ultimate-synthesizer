import type { RackVoice } from '@usyn/sc-core'
import {
  ARP_SOURCE,
  type ArpCell,
  CHORD_SHAPES,
  type ClockState,
  DEFAULT_PERFORMANCE,
  DIVISIONS,
  type PerformanceBlock,
  SCALE_NAMES,
} from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import {
  ARP_STEP_DOTS,
  arpRowRemembered,
  arpRowResized,
  arpRowSummary,
  arpRowView,
  arpRowWithCell,
  arpSummary,
  beatFlashes,
  chordIgnored,
  chordSummary,
  clockSummary,
  clockTag,
  DIVISION_BASES,
  divisionLabel,
  INITIAL_ARP_STEP,
  joinDivision,
  nextArpCellKind,
  nextArpStep,
  percent,
  SCALE_LABELS,
  SHAPE_LABELS,
  scaleChoice,
  scaleSummary,
  signed,
  splitDivision,
  stepBpm,
  stepTranspose,
  stepWheelHint,
  toggleUserDegree,
  userScaleDegrees,
  voiceSummary,
  wheelCanStep,
} from './perform-strip.js'

const block = (patch: Partial<PerformanceBlock> = {}): PerformanceBlock => ({
  ...DEFAULT_PERFORMANCE,
  ...patch,
})

const clock = (patch: Partial<ClockState> = {}): ClockState => ({
  bpm: 120,
  source: 'internal',
  locked: true,
  running: true,
  sync: 'internal',
  beat: 0,
  beatAtMs: 0,
  beatsPerBar: 4,
  ...patch,
})

const voice = (nodeId: number, note: number, patch: Partial<RackVoice> = {}): RackVoice => ({
  nodeId,
  note,
  source: ARP_SOURCE,
  state: 'held',
  engine: 'subtractive',
  ...patch,
})

describe('pill summaries', () => {
  it('voice: the mode, and the glide only when it is on', () => {
    expect(voiceSummary(block())).toBe('Poly')
    expect(voiceSummary(block({ voiceMode: 'mono', glide: 0.12 }))).toBe('Mono · 0.12 s')
    expect(voiceSummary(block({ voiceMode: 'legato', glide: 0 }))).toBe('Legato')
  })

  it('scale: chromatic is the lock off; otherwise root and scale', () => {
    expect(scaleSummary({ root: 0, name: 'chromatic' })).toBe('Off')
    expect(scaleSummary({ root: 9, name: 'naturalMinor' })).toBe('A minor')
    expect(scaleSummary({ root: 2, name: 'dorian' })).toBe('D dorian')
    expect(scaleSummary({ root: 1, name: 'majorPentatonic' })).toBe('C♯ major pentatonic')
    // A stored mask is the user scale (50.2); a full mask is chromatic all the same.
    expect(scaleSummary({ root: 4, mask: 0b101 })).toBe('E user')
    expect(scaleSummary({ root: 4, mask: 0xfff })).toBe('Off')
  })

  it('the stepped wheel hint (#170): it needs scale lock, else it says what the wheel does', () => {
    const major = { root: 0, name: 'major' } as const
    expect(stepWheelHint(block({ stepWheel: true }))).toBe('The wheel steps only under a scale.')
    expect(stepWheelHint(block({ scale: major, stepWheel: false }))).toBe(
      'The wheel bends smoothly.',
    )
    expect(stepWheelHint(block({ scale: major, stepWheel: true }))).toBe(
      'The wheel moves each note up to two scale degrees.',
    )
  })

  it('the stepped wheel switch is live only under a scale: a user scale of all twelve notes is chromatic', () => {
    expect(wheelCanStep({ root: 0, name: 'major' })).toBe(true)
    expect(wheelCanStep({ root: 0, name: 'chromatic' })).toBe(false)
    expect(wheelCanStep({ root: 3, mask: 0xfff })).toBe(false)
    expect(wheelCanStep({ root: 3, mask: 0x7ff })).toBe(true)
  })

  it('scale labels cover every named scale; the choice of a mask is the user scale', () => {
    for (const name of SCALE_NAMES) expect(SCALE_LABELS[name]).toBeTruthy()
    expect(scaleChoice({ root: 0, name: 'blues' })).toBe('blues')
    expect(scaleChoice({ root: 0, mask: 0b1001 })).toBe('user')
  })

  it('chord: off, the shape, and the spread when set', () => {
    expect(chordSummary(block())).toBe('Off')
    expect(chordSummary(block({ chord: { shape: 'triad', spread: 0, user: [0] } }))).toBe('Triad')
    expect(chordSummary(block({ chord: { shape: 'seventh', spread: 2, user: [0] } }))).toBe(
      'Seventh · spread 2',
    )
    expect(chordSummary(block({ chord: { shape: 'user', spread: 0, user: [0, 2, 4] } }))).toBe(
      'User',
    )
    for (const shape of CHORD_SHAPES) expect(SHAPE_LABELS[shape]).toBeTruthy()
    expect(SHAPE_LABELS.user).toBe('User')
  })

  it('chord mode is ignored in mono and legato (49.6), never in poly or with no chord', () => {
    const triad: PerformanceBlock['chord'] = { shape: 'triad', spread: 0, user: [0] }
    expect(chordIgnored(block({ voiceMode: 'mono', chord: triad }))).toBe(true)
    expect(chordIgnored(block({ voiceMode: 'legato', chord: triad }))).toBe(true)
    expect(chordIgnored(block({ voiceMode: 'poly', chord: triad }))).toBe(false)
    expect(chordIgnored(block({ voiceMode: 'mono' }))).toBe(false)
  })

  it('arp: off, or mode, division and octaves', () => {
    expect(arpSummary(DEFAULT_PERFORMANCE.arp)).toBe('Off')
    const on = { ...DEFAULT_PERFORMANCE.arp, on: true }
    expect(arpSummary({ ...on, mode: 'up', division: '1/16', octaves: 2 })).toBe('Up 1/16 ×2')
    expect(arpSummary({ ...on, mode: 'upDown', division: '1/8t', octaves: 3 })).toBe(
      'Up-Dn 1/8T ×3',
    )
    expect(arpSummary({ ...on, mode: 'asPlayed', division: '1/4d', octaves: 1 })).toBe(
      'Played 1/4. ×1',
    )
  })

  it('transpose and spread read signed', () => {
    expect(signed(0)).toBe('0')
    expect(signed(12)).toBe('+12')
    expect(signed(-7)).toBe('−7')
  })

  it('gate and swing fractions read as whole percents', () => {
    expect(percent(0.5)).toBe('50 %')
    expect(percent(0.05)).toBe('5 %')
    expect(percent(0.583)).toBe('58 %')
  })
})

describe('divisions', () => {
  it('split into a base and a feel, and join back, for all 18', () => {
    expect(DIVISION_BASES).toEqual(['1/1', '1/2', '1/4', '1/8', '1/16', '1/32'])
    for (const division of DIVISIONS) {
      const { base, feel } = splitDivision(division)
      expect(joinDivision(base, feel)).toBe(division)
    }
    expect(splitDivision('1/16t')).toEqual({ base: '1/16', feel: 't' })
    expect(splitDivision('1/4')).toEqual({ base: '1/4', feel: '' })
    expect(divisionLabel('1/32d')).toBe('1/32.')
  })
})

describe('clock', () => {
  it('reads the tempo to 0.1 BPM', () => {
    expect(clockSummary(clock({ bpm: 98.44 }))).toBe('98.4 BPM')
  })

  it('tags the source and the lock (46.1, 46.2)', () => {
    expect(clockTag(clock())).toEqual({ text: 'Int', tone: 'internal' })
    expect(clockTag(clock({ source: 'midi', sync: 'waiting', locked: false }))).toEqual({
      text: 'MIDI waiting',
      tone: 'waiting',
    })
    expect(clockTag(clock({ source: 'midi', sync: 'locked' }))).toEqual({
      text: 'MIDI locked',
      tone: 'locked',
    })
    expect(clockTag(clock({ source: 'midi', sync: 'lost', locked: false }))).toEqual({
      text: 'MIDI lost',
      tone: 'lost',
    })
  })

  it('flashes the beat while running and followed; frozen when lost, waiting or stopped (51.4)', () => {
    expect(beatFlashes(clock())).toBe(true)
    expect(beatFlashes(clock({ source: 'midi', sync: 'locked' }))).toBe(true)
    expect(beatFlashes(clock({ source: 'midi', sync: 'lost' }))).toBe(false)
    expect(beatFlashes(clock({ source: 'midi', sync: 'waiting' }))).toBe(false)
    expect(beatFlashes(clock({ source: 'midi', sync: 'locked', running: false }))).toBe(false)
    expect(beatFlashes(null)).toBe(false)
  })

  it('steps the tempo by 0.1 inside 20-300', () => {
    expect(stepBpm(120, 1)).toBe(120.1)
    expect(stepBpm(120.1, -1)).toBe(120)
    expect(stepBpm(300, 1)).toBe(300)
    expect(stepBpm(20, -1)).toBe(20)
    expect(stepBpm(99.95, 10)).toBe(101)
  })
})

describe('transpose', () => {
  it('steps whole semitones inside ±24', () => {
    expect(stepTranspose(0, 1)).toBe(1)
    expect(stepTranspose(20, 12)).toBe(24)
    expect(stepTranspose(-20, -12)).toBe(-24)
  })
})

describe('user scale (48.1)', () => {
  it('reads the degrees a scale holds from its root, a named one too', () => {
    expect(userScaleDegrees({ root: 5, mask: 0b10010001 })).toEqual([0, 4, 7])
    expect(userScaleDegrees({ root: 0, name: 'majorPentatonic' })).toEqual([0, 2, 4, 7, 9])
  })

  it('toggles one degree into a mask, keeping the root, never emptying it', () => {
    expect(toggleUserDegree({ root: 3, name: 'chromatic' }, 1)).toEqual({ root: 3, mask: 0xffd })
    expect(toggleUserDegree({ root: 3, mask: 0b1 }, 4)).toEqual({ root: 3, mask: 0b10001 })
    // The last degree can't go: a mask of 0 is no scale.
    expect(toggleUserDegree({ root: 3, mask: 0b1 }, 0)).toEqual({ root: 3, mask: 0b1 })
  })
})

describe('the arp pattern editor (#135, 74.11)', () => {
  const P: ArpCell = { kind: 'play', accent: false }
  const A: ArpCell = { kind: 'play', accent: true }
  const R: ArpCell = { kind: 'rest', accent: false }
  const T: ArpCell = { kind: 'tie', accent: false }
  const plays = (count: number) => Array.from({ length: count }, () => P)

  it('a cell cycles play, rest, tie and back to play', () => {
    expect(nextArpCellKind('play')).toBe('rest')
    expect(nextArpCellKind('rest')).toBe('tie')
    expect(nextArpCellKind('tie')).toBe('play')
  })

  it('with no row it shows sixteen cells that all play, and says so', () => {
    for (const none of [undefined, []]) {
      const view = arpRowView(none, undefined)
      expect(view).toEqual({ slots: plays(16), length: 16, stored: false })
      expect(arpRowSummary(view)).toBe('Every step plays')
    }
  })

  it('a stored row fills its cells; the slots past its end would come back as plays', () => {
    const view = arpRowView([A, R, T], undefined)
    expect(view).toEqual({ slots: [A, R, T, ...plays(13)], length: 3, stored: true })
    expect(arpRowSummary(view)).toBe('3 cells')
    expect(arpRowSummary(arpRowView([R], undefined))).toBe('1 cell')
  })

  it('editing a cell sends the whole row; the first edit of no row makes all sixteen', () => {
    expect(arpRowWithCell(arpRowView([A, R, T], undefined), 1, T)).toEqual([A, T, T])
    const first = arpRowWithCell(arpRowView(undefined, undefined), 4, R)
    expect(first).toHaveLength(16)
    expect(first[4]).toEqual(R)
    expect(first.filter((cell) => cell.kind === 'play')).toHaveLength(15)
  })

  it('a shorter length keeps the cells before it; the length stays inside 1-16', () => {
    const view = arpRowView([A, R, T, P, R], undefined)
    expect(arpRowResized(view, 2)).toEqual([A, R])
    expect(arpRowResized(view, 0)).toEqual([A])
    expect(arpRowResized(view, -3)).toEqual([A])
    expect(arpRowResized(view, 7)).toEqual([A, R, T, P, R, P, P])
    expect(arpRowResized(view, 40)).toHaveLength(16)
    expect(arpRowResized(arpRowView(undefined, undefined), 8)).toEqual(plays(8))
  })

  it('a shortened row remembers the cells it cut: lengthening brings them back', () => {
    const before = arpRowView([A, R, T, R, A, T], undefined)
    const shorter = arpRowResized(before, 2)
    const remembered = arpRowRemembered(shorter, before)
    expect(remembered).toEqual([A, R, T, R, A, T, ...plays(10)])
    const view = arpRowView(shorter, remembered)
    expect(view.length).toBe(2)
    expect(view.slots.slice(0, 6)).toEqual([A, R, T, R, A, T])
    expect(arpRowResized(view, 5)).toEqual([A, R, T, R, A])
  })

  it('a cell edited after shortening keeps the cut cells remembered behind it', () => {
    const before = arpRowView([A, R, T, R], undefined)
    const short = arpRowView([A, R], arpRowRemembered([A, R], before))
    const edited = arpRowWithCell(short, 0, T)
    const view = arpRowView(edited, arpRowRemembered(edited, short))
    expect(arpRowResized(view, 4)).toEqual([T, R, T, R])
  })

  it('a row that changed elsewhere (a preset, the MCP) drops what was remembered', () => {
    const remembered = [A, R, T, R, ...plays(12)]
    expect(arpRowView([R, R], remembered).slots).toEqual([R, R, ...plays(14)])
    expect(arpRowView(undefined, remembered).slots).toEqual(plays(16))
  })
})

describe('the arp step dots (47.10: from the voices event)', () => {
  it('has eight dots', () => {
    expect(ARP_STEP_DOTS).toBe(8)
  })

  it("reads the arp's own source from the browser-safe engines entry, and only it lights a dot", () => {
    expect(ARP_SOURCE).toBe('arp')
    expect(nextArpStep(INITIAL_ARP_STEP, [voice(10, 60)], 'subtractive').step).toBe(0)
    const typed = voice(10, 60, { source: 'typing' })
    expect(nextArpStep(INITIAL_ARP_STEP, [typed], 'subtractive')).toBe(INITIAL_ARP_STEP)
  })

  it('advances one dot per new arp step on the engine, wrapping after eight', () => {
    let step = INITIAL_ARP_STEP
    step = nextArpStep(step, [voice(10, 60)], 'subtractive')
    expect(step.step).toBe(0)
    // The same voice again (another voices event) is not a new step.
    step = nextArpStep(step, [voice(10, 60)], 'subtractive')
    expect(step.step).toBe(0)
    // A released step ringing out beside the next one: the newest counts.
    step = nextArpStep(step, [voice(10, 60, { state: 'released' }), voice(11, 64)], 'subtractive')
    expect(step.step).toBe(1)
    for (let n = 12; n < 18; n++) step = nextArpStep(step, [voice(n, 60)], 'subtractive')
    expect(step.step).toBe(7)
    step = nextArpStep(step, [voice(18, 60)], 'subtractive')
    expect(step.step).toBe(0)
  })

  it('counts a legato retune (the same node, a new note) as a step (47.7)', () => {
    let step = nextArpStep(INITIAL_ARP_STEP, [voice(10, 60)], 'subtractive')
    step = nextArpStep(step, [voice(10, 64)], 'subtractive')
    expect(step.step).toBe(1)
  })

  it('ignores voices from other sources and other engines', () => {
    const step = nextArpStep(
      INITIAL_ARP_STEP,
      [voice(10, 60, { source: 'typing' }), voice(11, 60, { engine: 'fm' })],
      'subtractive',
    )
    expect(step).toBe(INITIAL_ARP_STEP)
  })

  it('goes dark once no arp voice sounds, and starts over at the first dot', () => {
    let step = nextArpStep(INITIAL_ARP_STEP, [voice(10, 60)], 'subtractive')
    step = nextArpStep(step, [voice(11, 62)], 'subtractive')
    step = nextArpStep(step, [], 'subtractive')
    expect(step.step).toBeNull()
    step = nextArpStep(step, [voice(12, 60)], 'subtractive')
    expect(step.step).toBe(0)
  })

  it('hands back the same object when nothing changed', () => {
    const step = nextArpStep(INITIAL_ARP_STEP, [voice(10, 60)], 'subtractive')
    expect(nextArpStep(step, [voice(10, 60)], 'subtractive')).toBe(step)
    expect(nextArpStep(INITIAL_ARP_STEP, [], 'subtractive')).toBe(INITIAL_ARP_STEP)
  })
})
