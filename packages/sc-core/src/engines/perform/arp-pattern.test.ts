import { describe, expect, it } from 'vitest'
import {
  ARP_ACCENT_LIFT,
  ARP_CELL_KINDS,
  ARP_PATTERN_MAX,
  ARP_PLAY_CELL,
  type ArpCell,
  arpAccentVelocity,
  arpCellAt,
  arpPatternSchema,
  normalizeArpPattern,
} from './arp-pattern.js'

const play: ArpCell = { kind: 'play', accent: false }
const accent: ArpCell = { kind: 'play', accent: true }
const rest: ArpCell = { kind: 'rest', accent: false }
const tie: ArpCell = { kind: 'tie', accent: false }

describe('the arp pattern (#135, 74.11)', () => {
  it('a cell plays, rests or ties; a row holds up to sixteen; an accent lifts velocity by 24', () => {
    expect(ARP_CELL_KINDS).toEqual(['play', 'rest', 'tie'])
    expect(ARP_PATTERN_MAX).toBe(16)
    expect(ARP_ACCENT_LIFT).toBe(24)
    expect(ARP_PLAY_CELL).toEqual({ kind: 'play', accent: false })
  })

  it('the row cycles under the step count: step n plays cell n mod its length', () => {
    const row = [play, rest, tie, accent]
    expect(Array.from({ length: 9 }, (_, i) => arpCellAt(row, i))).toEqual([
      play,
      rest,
      tie,
      accent,
      play,
      rest,
      tie,
      accent,
      play,
    ])
  })

  it('no row, or an empty one, plays every step', () => {
    for (const row of [undefined, []]) {
      expect([0, 1, 17].map((i) => arpCellAt(row, i))).toEqual([play, play, play])
    }
  })

  it('an accent lifts a velocity by the fixed amount, never past 127', () => {
    expect(arpAccentVelocity(64)).toBe(88)
    expect(arpAccentVelocity(103)).toBe(127)
    expect(arpAccentVelocity(120)).toBe(127)
    expect(arpAccentVelocity(127)).toBe(127)
    expect(arpAccentVelocity(1)).toBe(25)
  })
})

describe('arpPatternSchema: what a caller sends', () => {
  it('takes 0 to 16 cells; an empty row is how a caller clears it', () => {
    expect(arpPatternSchema.parse([])).toEqual([])
    expect(arpPatternSchema.parse([rest])).toEqual([rest])
    const full = Array.from({ length: 16 }, (_, i) => (i % 2 === 0 ? play : tie))
    expect(arpPatternSchema.parse(full)).toEqual(full)
  })

  it('a cell sent without an accent is not accented', () => {
    expect(arpPatternSchema.parse([{ kind: 'play' }, { kind: 'tie' }])).toEqual([play, tie])
  })

  it.each([
    ['seventeen cells', Array.from({ length: 17 }, () => play)],
    ['an unknown kind', [{ kind: 'slide', accent: false }]],
    ['a cell with no kind', [{ accent: true }]],
    ['an accent that is not a boolean', [{ kind: 'play', accent: 1 }]],
    ['an unknown field (octave or gate per cell was rejected, 74.11)', [{ ...play, gate: 0.5 }]],
    ['a cell that is a string', ['play']],
    ['a row that is not an array', { 0: play }],
  ])('refuses %s', (_, row) => {
    expect(arpPatternSchema.safeParse(row).success).toBe(false)
  })
})

describe('normalizeArpPattern: the tolerant load', () => {
  it('a missing row, an empty one or anything that is not an array is no row', () => {
    for (const raw of [undefined, null, [], 'x.-X', 4, { length: 2 }]) {
      expect(normalizeArpPattern(raw)).toBeUndefined()
    }
  })

  it('a good row loads as it is', () => {
    expect(normalizeArpPattern([play, rest, tie, accent])).toEqual([play, rest, tie, accent])
  })

  it('each cell falls back on its own: a bad kind plays, a bad accent is none, the others stay put', () => {
    expect(
      normalizeArpPattern([
        { kind: 'slide', accent: true },
        'rest',
        { kind: 'rest', accent: 'yes' },
        { kind: 'tie' },
        { kind: 'play', accent: true, gate: 0.2 },
      ]),
    ).toEqual([accent, play, rest, tie, accent])
  })

  it('a row longer than sixteen keeps its first sixteen cells', () => {
    const long = Array.from({ length: 20 }, (_, i) => (i === 15 ? rest : i === 16 ? tie : play))
    const row = normalizeArpPattern(long)
    expect(row).toHaveLength(16)
    expect(row?.[15]).toEqual(rest)
  })
})
