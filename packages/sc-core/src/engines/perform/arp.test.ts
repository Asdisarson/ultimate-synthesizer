import { describe, expect, it } from 'vitest'
import {
  ARP_GATE_MAX,
  ARP_GATE_MIN,
  ARP_MODES,
  ARP_OCTAVES_MAX,
  type ArpMode,
  type ArpNote,
  applyArpPatch,
  arpCycle,
  arpSettingsPatchSchema,
  arpStep,
  DEFAULT_ARP_SETTINGS,
} from './arp.js'

/** Held notes in press order, velocity = note + 1 so a step shows which key it came from. */
const held = (...notes: number[]): ArpNote[] => notes.map((note) => ({ note, velocity: note + 1 }))
const notesOf = (steps: readonly (readonly ArpNote[])[]) => steps.map((s) => s.map((n) => n.note))
/** `count` steps from index 0, as notes. */
const run = (h: readonly ArpNote[], mode: ArpMode, octaves: number, count: number) =>
  Array.from({ length: count }, (_, i) => arpStep(h, mode, octaves, i).map((n) => n.note))

// C E G, pressed G first: order of press differs from pitch order on purpose.
const GCE = held(67, 60, 64)

describe('arp settings (47.1-47.4)', () => {
  it('defaults: off, up, one octave, 1/16, gate 50 %, straight, no latch', () => {
    expect(DEFAULT_ARP_SETTINGS).toEqual({
      on: false,
      mode: 'up',
      octaves: 1,
      division: '1/16',
      gate: 0.5,
      swing: 0.5,
      latch: false,
    })
  })

  it('seven modes; octaves 1-4; gate 5-100 %', () => {
    expect(ARP_MODES).toEqual(['up', 'down', 'upDown', 'downUp', 'asPlayed', 'random', 'chord'])
    expect(ARP_OCTAVES_MAX).toBe(4)
    expect([ARP_GATE_MIN, ARP_GATE_MAX]).toEqual([0.05, 1])
  })

  it('a patch is validated field by field and applied over the settings', () => {
    const patch = arpSettingsPatchSchema.parse({ on: true, mode: 'downUp', division: '1/8t' })
    expect(applyArpPatch(DEFAULT_ARP_SETTINGS, patch)).toEqual({
      ...DEFAULT_ARP_SETTINGS,
      on: true,
      mode: 'downUp',
      division: '1/8t',
    })
    expect(applyArpPatch(DEFAULT_ARP_SETTINGS, {})).toEqual(DEFAULT_ARP_SETTINGS)
  })

  it.each([
    [{ mode: 'updown' }],
    [{ octaves: 0 }],
    [{ octaves: 5 }],
    [{ octaves: 1.5 }],
    [{ gate: 0.04 }],
    [{ gate: 1.01 }],
    [{ gate: Number.NaN }],
    [{ swing: 0.49 }],
    [{ swing: 0.76 }],
    [{ division: '1/64' }],
    [{ division: 4 }],
    [{ latch: 'yes' }],
    [{ on: undefined }],
    [{ tempo: 120 }],
  ])('refuses %j', (patch) => {
    expect(arpSettingsPatchSchema.safeParse(patch).success).toBe(false)
  })

  it('accepts the edges', () => {
    for (const patch of [
      { octaves: 1 },
      { octaves: 4 },
      { gate: 0.05 },
      { gate: 1 },
      { swing: 0.5 },
      { swing: 0.75 },
      { division: '1/1d' },
      { division: '1/32t' },
    ]) {
      expect(arpSettingsPatchSchema.safeParse(patch).success).toBe(true)
    }
  })
})

describe('arp settings: the arp pattern (#135, 74.11)', () => {
  const ROW = [
    { kind: 'play', accent: true },
    { kind: 'rest', accent: false },
    { kind: 'tie', accent: false },
  ] as const

  it('the default has no row: every step plays', () => {
    expect('pattern' in DEFAULT_ARP_SETTINGS).toBe(false)
  })

  it('a patch that carries a row replaces the whole row', () => {
    const first = applyArpPatch(
      DEFAULT_ARP_SETTINGS,
      arpSettingsPatchSchema.parse({ pattern: ROW }),
    )
    expect(first).toEqual({ ...DEFAULT_ARP_SETTINGS, pattern: ROW })
    const second = applyArpPatch(
      first,
      arpSettingsPatchSchema.parse({ pattern: [{ kind: 'rest' }] }),
    )
    expect(second.pattern).toEqual([{ kind: 'rest', accent: false }])
  })

  it('a patch without a row leaves the row in place', () => {
    const settings = { ...DEFAULT_ARP_SETTINGS, pattern: ROW }
    expect(applyArpPatch(settings, arpSettingsPatchSchema.parse({ on: true, gate: 0.8 }))).toEqual({
      ...settings,
      on: true,
      gate: 0.8,
    })
  })

  it('an empty row clears it: the settings hold no row again, not an empty one', () => {
    const settings = { ...DEFAULT_ARP_SETTINGS, on: true, pattern: ROW }
    const cleared = applyArpPatch(settings, arpSettingsPatchSchema.parse({ pattern: [] }))
    expect(cleared).toEqual({ ...DEFAULT_ARP_SETTINGS, on: true })
    expect('pattern' in cleared).toBe(false)
  })

  it.each([
    [{ pattern: Array.from({ length: 17 }, () => ({ kind: 'play', accent: false })) }],
    [{ pattern: [{ kind: 'slide', accent: false }] }],
    [{ pattern: [{ kind: 'play', accent: false, octave: 1 }] }],
    [{ pattern: 'x.-X' }],
    [{ pattern: undefined }],
  ])('refuses %j', (patch) => {
    expect(arpSettingsPatchSchema.safeParse(patch).success).toBe(false)
  })
})

describe('arpCycle: the directional modes over 1-4 octaves (47.1, 47.2)', () => {
  it('up: the set low to high, then shifted +12 per octave', () => {
    expect(notesOf(arpCycle(GCE, 'up', 1))).toEqual([[60], [64], [67]])
    expect(notesOf(arpCycle(GCE, 'up', 2))).toEqual([[60], [64], [67], [72], [76], [79]])
    expect(notesOf(arpCycle(GCE, 'up', 3)).flat()).toEqual([60, 64, 67, 72, 76, 79, 84, 88, 91])
    expect(notesOf(arpCycle(GCE, 'up', 4)).flat()).toEqual([
      60, 64, 67, 72, 76, 79, 84, 88, 91, 96, 100, 103,
    ])
  })

  it('down: from the top shift down to the base', () => {
    expect(notesOf(arpCycle(GCE, 'down', 1)).flat()).toEqual([67, 64, 60])
    expect(notesOf(arpCycle(GCE, 'down', 2)).flat()).toEqual([79, 76, 72, 67, 64, 60])
    expect(notesOf(arpCycle(GCE, 'down', 4)).flat()).toEqual([
      103, 100, 96, 91, 88, 84, 79, 76, 72, 67, 64, 60,
    ])
  })

  it('upDown turns around without repeating the end notes', () => {
    expect(notesOf(arpCycle(GCE, 'upDown', 1)).flat()).toEqual([60, 64, 67, 64])
    expect(notesOf(arpCycle(GCE, 'upDown', 2)).flat()).toEqual([
      60, 64, 67, 72, 76, 79, 76, 72, 67, 64,
    ])
    expect(notesOf(arpCycle(GCE, 'upDown', 3))).toHaveLength(16)
  })

  it('downUp turns around without repeating the end notes', () => {
    expect(notesOf(arpCycle(GCE, 'downUp', 1)).flat()).toEqual([67, 64, 60, 64])
    expect(notesOf(arpCycle(GCE, 'downUp', 2)).flat()).toEqual([
      79, 76, 72, 67, 64, 60, 64, 67, 72, 76,
    ])
  })

  it('upDown and downUp of one or two notes just alternate', () => {
    expect(notesOf(arpCycle(held(60), 'upDown', 1)).flat()).toEqual([60])
    expect(notesOf(arpCycle(held(60, 64), 'upDown', 1)).flat()).toEqual([60, 64])
    expect(notesOf(arpCycle(held(60), 'upDown', 2)).flat()).toEqual([60, 72])
    expect(notesOf(arpCycle(held(64, 60), 'downUp', 1)).flat()).toEqual([64, 60])
  })

  it('asPlayed: press order, the shift per pass', () => {
    expect(notesOf(arpCycle(GCE, 'asPlayed', 1)).flat()).toEqual([67, 60, 64])
    expect(notesOf(arpCycle(GCE, 'asPlayed', 2)).flat()).toEqual([67, 60, 64, 79, 72, 76])
    expect(notesOf(arpCycle(GCE, 'asPlayed', 4)).flat()).toEqual([
      67, 60, 64, 79, 72, 76, 91, 84, 88, 103, 96, 100,
    ])
  })

  it('chord: every held note on each step, one octave per step', () => {
    expect(notesOf(arpCycle(GCE, 'chord', 1))).toEqual([[60, 64, 67]])
    expect(notesOf(arpCycle(GCE, 'chord', 3))).toEqual([
      [60, 64, 67],
      [72, 76, 79],
      [84, 88, 91],
    ])
  })

  it('drops notes above MIDI 127, never wraps them', () => {
    expect(notesOf(arpCycle(held(110, 118), 'up', 3)).flat()).toEqual([110, 118, 122])
    expect(notesOf(arpCycle(held(118, 110), 'asPlayed', 2)).flat()).toEqual([118, 110, 122])
    expect(notesOf(arpCycle(held(120, 127), 'chord', 2))).toEqual([[120, 127]])
    expect(notesOf(arpCycle(held(127), 'down', 4)).flat()).toEqual([127])
  })

  it('a note held by two keys plays once, with the first press velocity', () => {
    const doubled: ArpNote[] = [
      { note: 64, velocity: 10 },
      { note: 60, velocity: 20 },
      { note: 64, velocity: 30 },
    ]
    expect(arpCycle(doubled, 'up', 1)).toEqual([
      [{ note: 60, velocity: 20 }],
      [{ note: 64, velocity: 10 }],
    ])
    expect(notesOf(arpCycle(doubled, 'asPlayed', 1)).flat()).toEqual([64, 60])
  })

  it('every step carries the velocity of the key it came from (47.3)', () => {
    expect(arpCycle(GCE, 'up', 2).flat()).toEqual([
      { note: 60, velocity: 61 },
      { note: 64, velocity: 65 },
      { note: 67, velocity: 68 },
      { note: 72, velocity: 61 },
      { note: 76, velocity: 65 },
      { note: 79, velocity: 68 },
    ])
  })

  it('nothing held: no steps', () => {
    for (const mode of ARP_MODES) {
      expect(arpCycle([], mode, 2)).toEqual([])
      expect(arpStep([], mode, 2, 5)).toEqual([])
    }
  })
})

describe('arpStep: the step index walks the cycle', () => {
  it('wraps around the cycle', () => {
    expect(run(GCE, 'up', 2, 8)).toEqual([[60], [64], [67], [72], [76], [79], [60], [64]])
    expect(run(GCE, 'upDown', 1, 6)).toEqual([[60], [64], [67], [64], [60], [64]])
    expect(run(GCE, 'chord', 2, 3)).toEqual([
      [60, 64, 67],
      [72, 76, 79],
      [60, 64, 67],
    ])
  })

  it('random: any held note of the pass, the shift per pass, from the injected RNG', () => {
    const values = [0, 0.99, 0.5, 0, 0.99, 0.5, 0.34]
    let i = 0
    const rng = () => values[i++ % values.length] as number
    const steps = Array.from({ length: 7 }, (_, index) =>
      arpStep(GCE, 'random', 2, index, rng).map((n) => n.note),
    )
    // Pass 0 (steps 0-2): base octave, sorted C E G; pass 1 (3-5): +12; pass 2 wraps to base.
    expect(steps).toEqual([[60], [67], [64], [72], [79], [76], [64]])
  })

  it('random keeps to MIDI 127: a pass with nothing left is skipped, not silent', () => {
    const rng = () => 0
    const steps = Array.from({ length: 4 }, (_, index) =>
      arpStep(held(120), 'random', 2, index, rng).map((n) => n.note),
    )
    expect(steps).toEqual([[120], [120], [120], [120]])
  })

  it('random never picks outside the set, whatever the RNG returns', () => {
    for (const r of [0, 0.3333, 0.6667, 0.999999]) {
      const [step] = arpStep(GCE, 'random', 1, 0, () => r)
      expect([60, 64, 67]).toContain(step?.note)
    }
  })

  it('a negative or fractional index is refused', () => {
    expect(() => arpStep(GCE, 'up', 1, -1)).toThrow(RangeError)
    expect(() => arpStep(GCE, 'up', 1, 0.5)).toThrow(RangeError)
  })
})

describe('every mode across 1-4 octaves (47.1, 47.2)', () => {
  // C E G pressed G, C, E: every pass of `octaves` shifts the set by +12.
  const base = [60, 64, 67]
  const pressed = [67, 60, 64]
  const up = (octaves: number) =>
    Array.from({ length: octaves }, (_, o) => base.map((n) => n + 12 * o)).flat()
  const back = (line: number[]) => [...line, ...line.slice(1, -1).reverse()]
  const expected: Record<Exclude<ArpMode, 'random'>, (octaves: number) => number[][]> = {
    up: (o) => up(o).map((n) => [n]),
    down: (o) => [...up(o)].reverse().map((n) => [n]),
    upDown: (o) => back(up(o)).map((n) => [n]),
    downUp: (o) => back([...up(o)].reverse()).map((n) => [n]),
    asPlayed: (o) =>
      Array.from({ length: o }, (_, k) => pressed.map((n) => n + 12 * k))
        .flat()
        .map((n) => [n]),
    chord: (o) => Array.from({ length: o }, (_, k) => base.map((n) => n + 12 * k)),
  }
  const modes = ARP_MODES.filter((mode) => mode !== 'random') as Exclude<ArpMode, 'random'>[]
  const cases = modes.flatMap((mode) => [1, 2, 3, 4].map((octaves) => [mode, octaves] as const))

  it.each(cases)('%s over %i octave(s): the whole cycle, then it repeats', (mode, octaves) => {
    const cycle = expected[mode](octaves)
    expect(notesOf(arpCycle(GCE, mode, octaves))).toEqual(cycle)
    expect(run(GCE, mode, octaves, cycle.length * 2)).toEqual([...cycle, ...cycle])
  })

  it.each([1, 2, 3, 4])(
    'random over %i octave(s): each pass draws from its own octave',
    (octaves) => {
      let r = 0
      const rng = () => {
        r = (r + 0.37) % 1
        return r
      }
      for (let index = 0; index < 3 * octaves * 2; index++) {
        const octave = Math.floor(index / 3) % octaves
        const [step] = arpStep(GCE, 'random', octaves, index, rng)
        expect(base.map((n) => n + 12 * octave)).toContain(step?.note)
      }
    },
  )
})
