import { defaultMixState, ENGINE_IDS, emptySeqSnapshot, type Strips } from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import { K2_PAGES, type K2Action, K2Layout, type K2View, pageStrips, stripAt } from './k2-layout.js'
import type { K2Event, K2Movable, K2Switch } from './xone-k2.js'

const E1 = ENGINE_IDS[0]
const E2 = ENGINE_IDS[1]
const E5 = ENGINE_IDS[4]

function view(over: Partial<K2View> = {}): K2View {
  return {
    strips: defaultMixState().strips,
    macros: [0, 0, 0, 0, 0, 0, 0, 0],
    activeEngine: E1,
    masterVolumeDb: 0,
    seq: emptySeqSnapshot(),
    clock: { bpm: 120, internal: true },
    ...over,
  }
}

const withStrip = (
  base: K2View,
  engine: (typeof ENGINE_IDS)[number],
  change: Partial<Strips[(typeof ENGINE_IDS)[number]]>,
): K2View => ({
  ...base,
  strips: {
    ...(base.strips as Strips),
    [engine]: { ...(base.strips as Strips)[engine], ...change },
  },
})

const move = (control: K2Movable, value: number): K2Event => ({ type: 'move', control, value })
const press = (control: K2Switch): K2Event => ({ type: 'press', control })
const release = (control: K2Switch): K2Event => ({ type: 'release', control })
const fader = (column: number): K2Movable => ({ kind: 'fader', column })
const pot = (row: number, column: number): K2Movable => ({ kind: 'pot', row, column })
const turnPage = (layout: K2Layout, steps: number) =>
  layout.handle({ type: 'turn', control: { kind: 'scroll', side: 'left' }, steps }, view())

/** Apply the actions the way main would, so the next event sees their echo. */
function applied(base: K2View, actions: readonly K2Action[]): K2View {
  let next = base
  for (const action of actions) {
    if (action.type === 'edit' && action.edit.kind === 'strip') {
      next = withStrip(next, action.edit.engine, { [action.edit.control]: action.value })
    } else if (action.type === 'edit' && action.edit.kind === 'macro') {
      const macros = [...(next.macros ?? [])]
      macros[action.edit.index] = action.value
      next = { ...next, macros }
    } else if (action.type === 'volume') next = { ...next, masterVolumeDb: action.db }
    else if (action.type === 'tempo' && next.clock) {
      next = { ...next, clock: { ...next.clock, bpm: action.bpm } }
    }
  }
  return next
}

describe('the pages', () => {
  it('holds the engines four to a page, with the master on the last spare column', () => {
    expect(K2_PAGES).toBe(3)
    expect(pageStrips(0)).toEqual(ENGINE_IDS.slice(0, 4))
    expect(pageStrips(1)).toEqual(ENGINE_IDS.slice(4, 8))
    expect(pageStrips(2)).toEqual([...ENGINE_IDS.slice(8, 11), 'master'])
    expect(stripAt(3, 0)).toBeNull()
  })

  it('steps a page a click on the left encoder, stays inside, and returns on its push', () => {
    const layout = new K2Layout()
    expect(turnPage(layout, 1)).toEqual([])
    expect(layout.page).toBe(1)
    turnPage(layout, 3)
    expect(layout.page).toBe(2)
    turnPage(layout, 1)
    expect(layout.page).toBe(2)
    turnPage(layout, -1)
    expect(layout.page).toBe(1)
    layout.handle(press({ kind: 'scrollPush', side: 'left' }), view())
    expect(layout.page).toBe(0)
    turnPage(layout, -1)
    expect(layout.page).toBe(0)
  })
})

describe('pots and faders', () => {
  it('does not move a level until the fader reaches it, then follows', () => {
    const layout = new K2Layout()
    let now = view()
    // The strip is at 0 dB; the fader comes up from the bottom.
    expect(layout.handle(move(fader(0), 0), now)).toEqual([])
    expect(layout.handle(move(fader(0), 60), now)).toEqual([])
    // 127 crosses 0 dB (which sits at 90 / 96 of the travel).
    const caught = layout.handle(move(fader(0), 127), now)
    expect(caught).toEqual([
      { type: 'edit', edit: { kind: 'strip', engine: E1, control: 'levelDb' }, value: 6 },
    ])
    now = applied(now, caught)
    const next = layout.handle(move(fader(0), 64), now)
    expect(next).toHaveLength(1)
    expect(next[0]).toMatchObject({ type: 'edit', value: -41.5 })
  })

  it('keeps following while main’s echo of its own writes is still on the way', () => {
    const layout = new K2Layout()
    const stale = view()
    layout.handle(move(fader(0), 0), stale)
    expect(layout.handle(move(fader(0), 127), stale)).toHaveLength(1)
    // Main has not answered: the view still says 0 dB.
    expect(layout.handle(move(fader(0), 100), stale)).toHaveLength(1)
    expect(layout.handle(move(fader(0), 80), stale)).toHaveLength(1)
  })

  it('lets go when another hand moves the knob, until it is reached again', () => {
    const layout = new K2Layout()
    let now = view()
    layout.handle(move(fader(0), 0), now)
    now = applied(now, layout.handle(move(fader(0), 127), now))
    // The mouse pulls the level down to -30 dB.
    now = withStrip(now, E1, { levelDb: -30 })
    expect(layout.handle(move(fader(0), 120), now)).toEqual([])
    expect(layout.handle(move(fader(0), 100), now)).toEqual([])
    // -30 dB is at 60 / 96 of the travel, about 79 of 127.
    expect(layout.handle(move(fader(0), 70), now)).toHaveLength(1)
  })

  it('needs the fader to reach the new strip after the page turns', () => {
    const layout = new K2Layout()
    let now = withStrip(view(), E5, { levelDb: -60 })
    layout.handle(move(fader(0), 0), now)
    now = applied(now, layout.handle(move(fader(0), 127), now))
    turnPage(layout, 1)
    // Column 1 is the fifth engine now, at -60 dB: the fader at the top must come down to it.
    expect(layout.handle(move(fader(0), 120), now)).toEqual([])
    const caught = layout.handle(move(fader(0), 30), now)
    expect(caught).toHaveLength(1)
    expect(caught[0]).toMatchObject({ edit: { kind: 'strip', engine: E5, control: 'levelDb' } })
    // And the first page's strip was left where it was.
    expect(now.strips?.[E1].levelDb).toBe(6)
  })

  it('puts the eight macros on the top two rows, whatever the page', () => {
    const layout = new K2Layout()
    const now = view()
    expect(layout.handle(move(pot(0, 0), 0), now)).toEqual([])
    expect(layout.handle(move(pot(0, 0), 127), now)).toEqual([
      { type: 'edit', edit: { kind: 'macro', index: 0 }, value: 1 },
    ])
    turnPage(layout, 1)
    layout.handle(move(pot(1, 3), 0), now)
    expect(layout.handle(move(pot(1, 3), 127), now)).toEqual([
      { type: 'edit', edit: { kind: 'macro', index: 7 }, value: 1 },
    ])
  })

  it('puts the strip’s reverb send on the third row', () => {
    const layout = new K2Layout()
    const now = view()
    layout.handle(move(pot(2, 1), 0), now)
    expect(layout.handle(move(pot(2, 1), 127), now)).toEqual([
      { type: 'edit', edit: { kind: 'strip', engine: E2, control: 'sendReverb' }, value: 1 },
    ])
  })

  it('makes the master column’s fader the volume, and leaves its pot and buttons dead', () => {
    const layout = new K2Layout()
    turnPage(layout, 2)
    const now = view({ masterVolumeDb: -12 })
    layout.handle(move(fader(3), 127), now)
    expect(layout.handle(move(fader(3), 0), now)).toEqual([{ type: 'volume', db: -90 }])
    expect(layout.handle(move(pot(2, 3), 0), now)).toEqual([])
    expect(layout.handle(move(pot(2, 3), 127), now)).toEqual([])
    for (const row of [0, 1, 2]) {
      expect(layout.handle(press({ kind: 'button', row, column: 3 }), now)).toEqual([])
    }
  })

  it('does nothing to the mix while there is no rack', () => {
    const layout = new K2Layout()
    const now = view({ strips: null, macros: null })
    layout.handle(move(fader(0), 0), now)
    expect(layout.handle(move(fader(0), 127), now)).toEqual([])
    expect(layout.handle(move(pot(0, 0), 127), now)).toEqual([])
    expect(layout.handle(press({ kind: 'button', row: 2, column: 0 }), now)).toEqual([])
  })
})

describe('encoders', () => {
  const turn = (column: number, steps: number): K2Event => ({
    type: 'turn',
    control: { kind: 'encoder', column },
    steps,
  })

  it('moves the pan from where it is, a twentieth a click, and centres on a push', () => {
    const layout = new K2Layout()
    let now = view()
    const right = layout.handle(turn(1, 2), now)
    expect(right).toEqual([
      { type: 'edit', edit: { kind: 'strip', engine: E2, control: 'pan' }, value: 0.1 },
    ])
    now = applied(now, right)
    now = applied(now, layout.handle(turn(1, -4), now))
    expect(now.strips?.[E2].pan).toBe(-0.1)
    expect(layout.handle(press({ kind: 'encoderPush', column: 1 }), now)).toEqual([
      { type: 'edit', edit: { kind: 'strip', engine: E2, control: 'pan' }, value: 0 },
    ])
  })

  it('adds up fast clicks before main has answered the first', () => {
    const layout = new K2Layout()
    const stale = view()
    layout.handle(turn(0, 1), stale)
    layout.handle(turn(0, 1), stale)
    expect(layout.handle(turn(0, 1), stale)).toEqual([
      { type: 'edit', edit: { kind: 'strip', engine: E1, control: 'pan' }, value: 0.15 },
    ])
  })

  it('stops at the pan’s ends', () => {
    const layout = new K2Layout()
    const now = withStrip(view(), E1, { pan: 1 })
    expect(layout.handle(turn(0, 5), now)).toEqual([])
  })

  it('sets the tempo a BPM a click on the right encoder, only for the internal clock', () => {
    const layout = new K2Layout()
    const tempo = (steps: number): K2Event => ({
      type: 'turn',
      control: { kind: 'scroll', side: 'right' },
      steps,
    })
    expect(layout.handle(tempo(1), view())).toEqual([{ type: 'tempo', bpm: 121 }])
    expect(layout.handle(tempo(1), view())).toEqual([{ type: 'tempo', bpm: 122 }])
    expect(layout.handle(tempo(-400), view())).toEqual([{ type: 'tempo', bpm: 20 }])
    expect(new K2Layout().handle(tempo(1), view({ clock: { bpm: 120, internal: false } }))).toEqual(
      [],
    )
    expect(new K2Layout().handle(tempo(1), view({ clock: null }))).toEqual([])
    expect(layout.handle(press({ kind: 'scrollPush', side: 'right' }), view())).toEqual([
      { type: 'tap' },
    ])
  })
})

describe('switches', () => {
  it('makes the column’s engine active, and flips its solo and mute', () => {
    const layout = new K2Layout()
    const now = withStrip(view(), E2, { mute: true })
    expect(layout.handle(press({ kind: 'button', row: 0, column: 1 }), now)).toEqual([
      { type: 'select', engine: E2 },
    ])
    expect(layout.handle(press({ kind: 'button', row: 0, column: 0 }), now)).toEqual([])
    expect(layout.handle(press({ kind: 'button', row: 1, column: 1 }), now)).toEqual([
      { type: 'strip', engine: E2, change: { solo: true } },
    ])
    expect(layout.handle(press({ kind: 'button', row: 2, column: 1 }), now)).toEqual([
      { type: 'strip', engine: E2, change: { mute: false } },
    ])
    expect(layout.handle(release({ kind: 'button', row: 2, column: 1 }), now)).toEqual([])
  })

  it('plays and stops on Layer', () => {
    const layout = new K2Layout()
    expect(layout.handle(press({ kind: 'layer' }), view())).toEqual([
      { type: 'seq', params: { transport: { play: true } } },
    ])
    const playing = view({ seq: { ...emptySeqSnapshot(), playing: true } })
    expect(layout.handle(press({ kind: 'layer' }), playing)).toEqual([
      { type: 'seq', params: { transport: { stop: true } } },
    ])
  })

  it('queues a pattern on a pad, and cancels the queued one on a second press', () => {
    const layout = new K2Layout()
    expect(layout.handle(press({ kind: 'pad', index: 5 }), view())).toEqual([
      { type: 'seq', params: { transport: { queue: 5 } } },
    ])
    const queued = view({ seq: { ...emptySeqSnapshot(), queued: 5 } })
    expect(layout.handle(press({ kind: 'pad', index: 5 }), queued)).toEqual([
      { type: 'seq', params: { transport: { queue: null } } },
    ])
  })

  it('mutes a track on a pad while Shift is held, and only then', () => {
    const layout = new K2Layout()
    layout.handle(press({ kind: 'shift' }), view())
    expect(layout.shift).toBe(true)
    expect(layout.handle(press({ kind: 'pad', index: 1 }), view())).toEqual([
      { type: 'seq', params: { mutes: { [E2]: true } } },
    ])
    // There are eleven tracks: the last five pads are no track.
    expect(layout.handle(press({ kind: 'pad', index: 11 }), view())).toEqual([])
    layout.handle(release({ kind: 'shift' }), view())
    expect(layout.handle(press({ kind: 'pad', index: 1 }), view())).toMatchObject([
      { params: { transport: { queue: 1 } } },
    ])
  })

  it('forgets Shift and what it had taken over when the K2 goes, but not the page', () => {
    const layout = new K2Layout()
    turnPage(layout, 1)
    layout.handle(press({ kind: 'shift' }), view())
    layout.reset()
    expect(layout.shift).toBe(false)
    expect(layout.page).toBe(1)
  })
})

describe('the LEDs', () => {
  const PAD = [36, 37, 38, 39, 32, 33, 34, 35, 28, 29, 30, 31, 24, 25, 26, 27]

  it('shows the page on the encoders and the active engine, solo and mute on the buttons', () => {
    const layout = new K2Layout()
    let now = withStrip(view({ activeEngine: E2 }), E1, { mute: true })
    now = withStrip(now, E2, { solo: true })
    const lit = layout.leds(now)
    expect(lit.get(52)).toBe('green')
    expect(lit.has(53)).toBe(false)
    expect(lit.get(49)).toBe('green')
    expect(lit.has(48)).toBe(false)
    expect(lit.get(45)).toBe('amber')
    expect(lit.get(40)).toBe('red')
    turnPage(layout, 1)
    const second = layout.leds(now)
    expect(second.get(53)).toBe('green')
    expect(second.has(52)).toBe(false)
    // The first page's engines are not under the columns any more.
    expect(second.has(49)).toBe(false)
    expect(second.has(40)).toBe(false)
  })

  it('shows the patterns on the matrix: playing green, queued amber, with steps red', () => {
    const base = emptySeqSnapshot()
    const slots = base.slots.map((slot, index) =>
      index === 2 || index === 9 ? { ...slot, empty: false } : slot,
    )
    const lit = new K2Layout().leds(view({ seq: { ...base, slots, current: 0, queued: 9 } }))
    expect(lit.get(PAD[0] as number)).toBe('green')
    expect(lit.get(PAD[9] as number)).toBe('amber')
    expect(lit.get(PAD[2] as number)).toBe('red')
    expect(lit.has(PAD[3] as number)).toBe(false)
  })

  it('shows the tracks’ mutes on the matrix while Shift is held', () => {
    const layout = new K2Layout()
    const base = emptySeqSnapshot()
    const now = view({ seq: { ...base, mutes: { ...base.mutes, [E2]: true } } })
    layout.handle(press({ kind: 'shift' }), now)
    const lit = layout.leds(now)
    expect(lit.get(15)).toBe('amber')
    expect(lit.get(PAD[0] as number)).toBe('green')
    expect(lit.get(PAD[1] as number)).toBe('red')
    expect(lit.get(PAD[10] as number)).toBe('green')
    expect(lit.has(PAD[11] as number)).toBe(false)
    layout.handle(release({ kind: 'shift' }), now)
    expect(layout.leds(now).has(15)).toBe(false)
  })

  it('shows the transport on Layer: green playing, amber counting in, dark stopped', () => {
    const layout = new K2Layout()
    const base = emptySeqSnapshot()
    expect(layout.leds(view()).has(12)).toBe(false)
    expect(layout.leds(view({ seq: { ...base, playing: true } })).get(12)).toBe('green')
    expect(layout.leds(view({ seq: { ...base, playing: true, countingIn: true } })).get(12)).toBe(
      'amber',
    )
  })

  it('still shows the page and the sequencer with no rack', () => {
    const lit = new K2Layout().leds(view({ strips: null, macros: null }))
    expect(lit.get(52)).toBe('green')
    expect(lit.get(48)).toBe('green')
    expect(lit.get(36)).toBe('green')
  })
})
