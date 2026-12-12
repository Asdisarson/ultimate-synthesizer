import {
  DEFAULT_PERFORMANCE,
  defaultMixState,
  ENGINE_IDS,
  emptySeqSnapshot,
  getEngine,
  type Strips,
} from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import {
  flatPanelParams,
  K2_GRID_COLUMNS,
  K2_GRID_ROWS,
  K2_GRID_SLOTS,
  k2GridPages,
} from '../lib/panel-layout.js'
import { editKey } from '../state/mix-editor.js'
import {
  K2_ECHO_TTL_MS,
  K2_PAGES,
  type K2Action,
  K2Layout,
  type K2Target,
  type K2Touch,
  type K2View,
  k2TargetKey,
  pageStrips,
  stripAt,
} from './k2-layout.js'
import type { K2Event, K2Movable, K2Switch, K2Turnable } from './xone-k2.js'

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
    params: Object.fromEntries(getEngine(ENGINE_IDS[0]).params.map((p) => [p.id, p.default])),
    perform: { performance: DEFAULT_PERFORMANCE, transpose: 0 },
    hold: false,
    octave: 4,
    slices: 0,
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
  it("starts in Engine mode, so the pots and encoders are the active engine's params", () => {
    expect(new K2Layout().mode).toBe('engine')
    expect(new K2Layout('mixer').mode).toBe('mixer')
  })

  it('holds the engines four to a page, with the master on the last spare column', () => {
    expect(K2_PAGES).toBe(3)
    expect(pageStrips(0)).toEqual(ENGINE_IDS.slice(0, 4))
    expect(pageStrips(1)).toEqual(ENGINE_IDS.slice(4, 8))
    expect(pageStrips(2)).toEqual([...ENGINE_IDS.slice(8, 11), 'master'])
    expect(stripAt(3, 0)).toBeNull()
  })

  it('steps a page a click on the left encoder, stays inside, and returns on its push', () => {
    const layout = new K2Layout('mixer')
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
    const layout = new K2Layout('mixer')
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
    const layout = new K2Layout('mixer')
    const stale = view()
    layout.handle(move(fader(0), 0), stale)
    expect(layout.handle(move(fader(0), 127), stale)).toHaveLength(1)
    // Main has not answered: the view still says 0 dB.
    expect(layout.handle(move(fader(0), 100), stale)).toHaveLength(1)
    expect(layout.handle(move(fader(0), 80), stale)).toHaveLength(1)
  })

  it('stops counting a value it wrote as its own once main’s echo can no longer be on the way', () => {
    const layout = new K2Layout('mixer')
    let now = view()
    layout.handle(move(fader(0), 0), now, 0)
    now = applied(now, layout.handle(move(fader(0), 127), now, 0))
    // The fader comes down to 70, writing the level it passes through.
    now = applied(now, layout.handle(move(fader(0), 70), now, 100))
    // Another hand sets the strip back to 6 dB, a value the fader wrote at the start.
    const back = withStrip(now, E1, { levelDb: 6 })
    // Inside the window main's report of 6 dB could still be an echo: the fader goes on.
    const inside = new K2Layout('mixer')
    inside.handle(move(fader(0), 0), view(), 0)
    inside.handle(move(fader(0), 127), view(), 0)
    inside.handle(move(fader(0), 70), view(), 100)
    expect(inside.handle(move(fader(0), 65), back, 200)).toHaveLength(1)
    // A second later it is another hand's: the fader is below it and must come up to it again.
    const later = 100 + K2_ECHO_TTL_MS + 1
    expect(layout.handle(move(fader(0), 65), back, later)).toEqual([])
    expect(layout.handle(move(fader(0), 80), back, later + 10)).toEqual([])
    // Reaching it picks the knob up (it is already there); the next move writes.
    expect(layout.handle(move(fader(0), 127), back, later + 20)).toEqual([])
    expect(layout.handle(move(fader(0), 100), back, later + 30)).toHaveLength(1)
  })

  it('does not count the value at pickup as its own past the window either', () => {
    const layout = new K2Layout('mixer')
    let now = withStrip(view(), E1, { levelDb: -20 })
    layout.handle(move(fader(0), 0), now, 0)
    // Picks up at -20 dB, then moves on and reaches 6 dB.
    now = applied(now, layout.handle(move(fader(0), 127), now, 10))
    // Idle for longer than the window, then another hand puts the strip at -20 dB, the pickup value.
    const other = withStrip(now, E1, { levelDb: -20 })
    expect(layout.handle(move(fader(0), 120), other, 5000)).toEqual([])
  })

  it('still tracks a fast turn whose echoes are slow to arrive, past the window in all', () => {
    const layout = new K2Layout('mixer')
    const lagging = (pan: number) => withStrip(view(), E1, { pan })
    const turn = (now: number, at: number) =>
      layout.handle(
        { type: 'turn', control: { kind: 'encoder', column: 0 }, steps: 1 },
        lagging(now),
        at,
      )
    // Main reports the value of one click back each time, and every click is under the window.
    const first = turn(0, 0)
    expect(first).toHaveLength(1)
    const second = turn(0.05, 400)
    const third = turn(0.1, 800)
    const fourth = turn(0.15, 1200)
    const pans = [first, second, third, fourth].map((actions) =>
      actions[0]?.type === 'edit' ? actions[0].value : null,
    )
    expect(pans).toEqual([0.05, 0.1, 0.15, 0.2])
  })

  it('lets go when another hand moves the knob, until it is reached again', () => {
    const layout = new K2Layout('mixer')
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
    const layout = new K2Layout('mixer')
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
    const layout = new K2Layout('mixer')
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
    const layout = new K2Layout('mixer')
    const now = view()
    layout.handle(move(pot(2, 1), 0), now)
    expect(layout.handle(move(pot(2, 1), 127), now)).toEqual([
      { type: 'edit', edit: { kind: 'strip', engine: E2, control: 'sendReverb' }, value: 1 },
    ])
  })

  it('makes the master column’s fader the volume, and leaves its pot dead', () => {
    const layout = new K2Layout('mixer')
    turnPage(layout, 2)
    const now = view({ masterVolumeDb: -12 })
    layout.handle(move(fader(3), 127), now)
    expect(layout.handle(move(fader(3), 0), now)).toEqual([{ type: 'volume', db: -90 }])
    expect(layout.handle(move(pot(2, 3), 0), now)).toEqual([])
    expect(layout.handle(move(pot(2, 3), 127), now)).toEqual([])
  })

  it('does nothing to the mix while there is no rack', () => {
    const layout = new K2Layout('mixer')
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
    const layout = new K2Layout('mixer')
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

  it('counts the next click from the centre after a push, not from the last value turned', () => {
    const layout = new K2Layout('mixer')
    let now = view()
    now = applied(now, layout.handle(turn(1, 2), now))
    expect(now.strips?.[E2].pan).toBe(0.1)
    now = applied(now, layout.handle(press({ kind: 'encoderPush', column: 1 }), now))
    expect(now.strips?.[E2].pan).toBe(0)
    expect(layout.handle(turn(1, 1), now)).toEqual([
      { type: 'edit', edit: { kind: 'strip', engine: E2, control: 'pan' }, value: 0.05 },
    ])
  })

  it('adds up fast clicks before main has answered the first', () => {
    const layout = new K2Layout('mixer')
    const stale = view()
    layout.handle(turn(0, 1), stale)
    layout.handle(turn(0, 1), stale)
    expect(layout.handle(turn(0, 1), stale)).toEqual([
      { type: 'edit', edit: { kind: 'strip', engine: E1, control: 'pan' }, value: 0.15 },
    ])
  })

  it('stops at the pan’s ends', () => {
    const layout = new K2Layout('mixer')
    const now = withStrip(view(), E1, { pan: 1 })
    expect(layout.handle(turn(0, 5), now)).toEqual([])
  })

  it('sets the tempo a BPM a click on the right encoder, only for the internal clock', () => {
    const layout = new K2Layout('mixer')
    const tempo = (steps: number): K2Event => ({
      type: 'turn',
      control: { kind: 'scroll', side: 'right' },
      steps,
    })
    expect(layout.handle(tempo(1), view())).toEqual([{ type: 'tempo', bpm: 121 }])
    expect(layout.handle(tempo(1), view())).toEqual([{ type: 'tempo', bpm: 122 }])
    expect(layout.handle(tempo(-400), view())).toEqual([{ type: 'tempo', bpm: 20 }])
    expect(
      new K2Layout('mixer').handle(tempo(1), view({ clock: { bpm: 120, internal: false } })),
    ).toEqual([])
    expect(new K2Layout('mixer').handle(tempo(1), view({ clock: null }))).toEqual([])
    expect(layout.handle(press({ kind: 'scrollPush', side: 'right' }), view())).toEqual([
      { type: 'tap' },
    ])
  })
})

describe('switches', () => {
  it('makes the column’s engine active, and flips its solo and mute', () => {
    const layout = new K2Layout('mixer')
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
    const layout = new K2Layout('mixer')
    expect(layout.handle(press({ kind: 'layer' }), view())).toEqual([
      { type: 'seq', params: { transport: { play: true } } },
    ])
    const playing = view({ seq: { ...emptySeqSnapshot(), playing: true } })
    expect(layout.handle(press({ kind: 'layer' }), playing)).toEqual([
      { type: 'seq', params: { transport: { stop: true } } },
    ])
  })

  it('queues a pattern on a pad, and cancels the queued one on a second press', () => {
    const layout = new K2Layout('mixer')
    expect(layout.handle(press({ kind: 'pad', index: 5 }), view())).toEqual([
      { type: 'seq', params: { transport: { queue: 5 } } },
    ])
    const queued = view({ seq: { ...emptySeqSnapshot(), queued: 5 } })
    expect(layout.handle(press({ kind: 'pad', index: 5 }), queued)).toEqual([
      { type: 'seq', params: { transport: { queue: null } } },
    ])
  })

  it('mutes a track on a pad while Shift is held, and only then', () => {
    const layout = new K2Layout('mixer')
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
    const layout = new K2Layout('mixer')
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
    const layout = new K2Layout('mixer')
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
    const lit = new K2Layout('mixer').leds(view({ seq: { ...base, slots, current: 0, queued: 9 } }))
    expect(lit.get(PAD[0] as number)).toBe('green')
    expect(lit.get(PAD[9] as number)).toBe('amber')
    expect(lit.get(PAD[2] as number)).toBe('red')
    expect(lit.has(PAD[3] as number)).toBe(false)
  })

  it('shows the tracks’ mutes on the matrix while Shift is held', () => {
    const layout = new K2Layout('mixer')
    const base = emptySeqSnapshot()
    const now = view({ seq: { ...base, mutes: { ...base.mutes, [E2]: true } } })
    layout.handle(press({ kind: 'shift' }), now)
    const lit = layout.leds(now)
    // Shift's LED is the mode's colour, held or not.
    expect(lit.get(15)).toBe('green')
    expect(lit.get(PAD[0] as number)).toBe('green')
    expect(lit.get(PAD[1] as number)).toBe('red')
    expect(lit.get(PAD[10] as number)).toBe('green')
    expect(lit.has(PAD[11] as number)).toBe(false)
    layout.handle(release({ kind: 'shift' }), now)
    expect(layout.leds(now).has(PAD[1] as number)).toBe(false)
  })

  it('shows the transport on Layer: green playing, amber counting in, dark stopped', () => {
    const layout = new K2Layout('mixer')
    const base = emptySeqSnapshot()
    expect(layout.leds(view()).has(12)).toBe(false)
    expect(layout.leds(view({ seq: { ...base, playing: true } })).get(12)).toBe('green')
    expect(layout.leds(view({ seq: { ...base, playing: true, countingIn: true } })).get(12)).toBe(
      'amber',
    )
  })

  it('still shows the page and the sequencer with no rack', () => {
    const lit = new K2Layout('mixer').leds(view({ strips: null, macros: null }))
    expect(lit.get(52)).toBe('green')
    expect(lit.get(48)).toBe('green')
    expect(lit.get(36)).toBe('green')
  })
})

describe('the modes', () => {
  const turn = (control: K2Turnable, steps: number): K2Event => ({ type: 'turn', control, steps })
  const nextMode = (layout: K2Layout, now: K2View = view()): K2Action[] => {
    layout.handle(press({ kind: 'shift' }), now)
    const actions = layout.handle(press({ kind: 'layer' }), now)
    layout.handle(release({ kind: 'shift' }), now)
    return actions
  }
  it('steps Mixer, Engine, Perform on Shift + Layer, shown on Shift’s LED, and never starts the transport', () => {
    const layout = new K2Layout('mixer')
    expect(layout.mode).toBe('mixer')
    expect(layout.leds(view()).get(15)).toBe('green')
    expect(nextMode(layout)).toEqual([])
    expect(layout.mode).toBe('engine')
    expect(layout.leds(view()).get(15)).toBe('amber')
    nextMode(layout)
    expect(layout.mode).toBe('perform')
    expect(layout.leds(view()).get(15)).toBe('red')
    nextMode(layout)
    expect(layout.mode).toBe('mixer')
  })

  it('Mixer: with Shift, pot row 3 is the delay send and the encoder the drive send', () => {
    const layout = new K2Layout('mixer')
    layout.handle(press({ kind: 'shift' }), view())
    expect(layout.handle(move(pot(2, 0), 0), view())).toEqual([])
    expect(layout.handle(move(pot(2, 0), 127), view())).toEqual([
      { type: 'edit', edit: { kind: 'strip', engine: E1, control: 'sendDelay' }, value: 1 },
    ])
    const drive = layout.handle(turn({ kind: 'encoder', column: 0 }, 2), view())
    expect(drive).toEqual([
      { type: 'edit', edit: { kind: 'strip', engine: E1, control: 'sendDrive' }, value: 0.1 },
    ])
  })

  it('Mixer: the master column’s buttons are the metronome, record and Keep, its encoder the click’s level', () => {
    const layout = new K2Layout('mixer')
    turnPage(layout, 2)
    const seq = {
      ...emptySeqSnapshot(),
      recordArmed: false,
      metronome: { on: false, level: -12 },
      kept: 3,
    }
    const now = view({ seq })
    const button = (row: number): K2Switch => ({ kind: 'button', row, column: 3 })
    expect(layout.handle(press(button(0)), now)).toEqual([
      { type: 'seq', params: { metronome: { on: true } } },
    ])
    expect(layout.handle(press(button(1)), now)).toEqual([
      { type: 'seq', params: { record: true } },
    ])
    expect(layout.handle(press(button(2)), now)).toEqual([{ type: 'seq', params: { keep: true } }])
    expect(layout.handle(press(button(2)), view({ seq: { ...seq, kept: 0 } }))).toEqual([])
    expect(layout.handle(turn({ kind: 'encoder', column: 3 }, -3), now)).toEqual([
      { type: 'seq', params: { metronome: { level: -15 } } },
    ])
    const lit = layout.leds(view({ seq: { ...seq, recordArmed: true } }))
    expect(lit.get(44 + 3)).toBe('red')
    expect(lit.get(40 + 3)).toBe('amber')
    expect(lit.has(48 + 3)).toBe(false)
  })

  it('Engine: holds sixteen params a page in panel order, encoders first, for every engine', () => {
    for (const id of ENGINE_IDS) {
      const layout = new K2Layout('mixer')
      const params = Object.fromEntries(getEngine(id).params.map((p) => [p.id, p.default]))
      const now = view({ activeEngine: id, params })
      expect(layout.heldParams(now)).toEqual([])
      nextMode(layout, now)
      const seen: string[] = []
      const { pages } = layout.paramPages(now)
      for (let page = 0; page < pages; page++) {
        const held = layout.heldParams(now)
        expect(held.length).toBeGreaterThan(0)
        expect(held.length).toBeLessThanOrEqual(16)
        seen.push(...held.map((p) => p.id))
        // From its bottom, one click of an encoder moves every param it holds, whatever its grid.
        const low = view({
          activeEngine: id,
          params: Object.fromEntries(getEngine(id).params.map((p) => [p.id, p.min])),
        })
        for (const [slot, param] of held.entries()) {
          if (slot >= 4) break
          const fresh = new K2Layout('mixer')
          nextMode(fresh, low)
          fresh.handle(turn({ kind: 'scroll', side: 'left' }, page), low)
          const [up] = fresh.handle(turn({ kind: 'encoder', column: slot }, 1), low)
          expect(up, `${id}.${param.id}`).toMatchObject({ type: 'param', id: param.id })
          expect((up as { value: number }).value).toBeGreaterThan(param.min)
        }
        // Every held param can be moved by its control without throwing, whatever its kind or curve.
        for (const [slot] of held.entries()) {
          const control: K2Event =
            slot < 4
              ? turn({ kind: 'encoder', column: slot }, 1)
              : move(pot(Math.floor((slot - 4) / 4), (slot - 4) % 4), 64)
          expect(() => layout.handle(control, now)).not.toThrow()
        }
        layout.handle(turn({ kind: 'scroll', side: 'left' }, 1), now)
      }
      expect(seen.sort()).toEqual(
        getEngine(id)
          .params.map((p) => p.id)
          .sort(),
      )
    }
  })

  it('Engine: a pot takes its param over by pickup along the param’s own curve; an encoder steps it; its push is the default', () => {
    const layout = new K2Layout('mixer')
    nextMode(layout)
    const held = layout.heldParams(view())
    const first = held[0] as (typeof held)[number]
    const fifth = held[4] as (typeof held)[number]
    const params = { ...view().params, [fifth.id]: fifth.min, [first.id]: first.min }
    const now = view({ params })
    // Pot (0,0) is the fifth slot: at 0 it is on the value, then it moves it.
    expect(layout.handle(move(pot(0, 0), 0), now)).toEqual([])
    const [moved] = layout.handle(move(pot(0, 0), 127), now)
    expect(moved).toEqual({ type: 'param', engine: E1, id: fifth.id, value: fifth.max })
    const [stepped] = layout.handle(turn({ kind: 'encoder', column: 0 }, 1), now)
    expect(stepped).toMatchObject({ type: 'param', engine: E1, id: first.id })
    expect((stepped as { value: number }).value).toBeGreaterThan(first.min)
    const reset = layout.handle(press({ kind: 'encoderPush', column: 0 }), now)
    expect(reset).toEqual(
      first.default === first.min
        ? []
        : [{ type: 'param', engine: E1, id: first.id, value: first.default }],
    )
    // Every param the encoders hold belongs to the active engine.
    const ids = new Set(getEngine(E1).params.map((p) => p.id))
    expect(layout.heldParams(now).every((p) => ids.has(p.id))).toBe(true)
  })

  it('Engine: a pot that was on another page starts pickup over, and never jumps the param it comes back to', () => {
    const layout = new K2Layout('mixer')
    const id = ENGINE_IDS.find(
      (e) => getEngine(e).params.length > 20,
    ) as (typeof ENGINE_IDS)[number]
    const params = Object.fromEntries(getEngine(id).params.map((p) => [p.id, p.min]))
    const now = view({ activeEngine: id, params })
    nextMode(layout, now)
    layout.handle(move(pot(0, 0), 0), now)
    const scroll = (steps: number) =>
      layout.handle(turn({ kind: 'scroll', side: 'left' }, steps), now)
    scroll(1)
    layout.handle(move(pot(0, 0), 100), now)
    scroll(-1)
    // Still at its bottom in main: the pot, now high, has not crossed it.
    expect(layout.handle(move(pot(0, 0), 101), now)).toEqual([])
  })

  it('Engine: the param page a small engine clamps is the big engine’s again when it comes back', () => {
    const layout = new K2Layout('mixer')
    const big = ENGINE_IDS.find(
      (e) => getEngine(e).params.length > 16,
    ) as (typeof ENGINE_IDS)[number]
    const small = ENGINE_IDS.find(
      (e) => getEngine(e).params.length <= 16,
    ) as (typeof ENGINE_IDS)[number]
    const of = (id: (typeof ENGINE_IDS)[number]) =>
      view({
        activeEngine: id,
        params: Object.fromEntries(getEngine(id).params.map((p) => [p.id, p.default])),
      })
    nextMode(layout, of(big))
    layout.handle(turn({ kind: 'scroll', side: 'left' }, 1), of(big))
    expect(layout.paramPages(of(big)).page).toBe(1)
    expect(layout.heldParams(of(small)).length).toBeGreaterThan(0)
    expect(layout.paramPages(of(big)).page).toBe(1)
  })

  it('Engine: the matrix still picks patterns and the faders still move the strips', () => {
    const layout = new K2Layout('mixer')
    nextMode(layout)
    expect(layout.handle(press({ kind: 'pad', index: 1 }), view())).toMatchObject([{ type: 'seq' }])
    expect(layout.handle(move(fader(0), 127), view())).toEqual([])
  })

  it('Perform: the matrix plays scale notes on the lower rows and chord pads on the upper, as the K2’s own, and a release ends what the press began', () => {
    const layout = new K2Layout('mixer')
    nextMode(layout)
    nextMode(layout)
    // Bottom left is pad 12: the root in the typing octave (C major while chromatic).
    const on = layout.handle(press({ kind: 'pad', index: 12 }), view())
    expect(on).toEqual([{ type: 'note', on: true, note: 60, velocity: 100 }])
    expect(layout.leds(view()).get(24)).toBe('green')
    // A second press of a held pad is nothing; another octave by then still ends the same note.
    expect(layout.handle(press({ kind: 'pad', index: 12 }), view())).toEqual([])
    expect(layout.handle(release({ kind: 'pad', index: 12 }), view({ octave: 5 }))).toEqual([
      { type: 'note', on: false, note: 60, velocity: 0 },
    ])
    expect(layout.handle(release({ kind: 'pad', index: 12 }), view())).toEqual([])
    // Top left is pad 0: the fifth chord pad.
    expect(layout.handle(press({ kind: 'pad', index: 0 }), view())).toEqual([
      { type: 'pad', on: true, degree: 5, octave: 4, velocity: 100 },
    ])
    expect(layout.handle(release({ kind: 'pad', index: 0 }), view())).toEqual([
      { type: 'pad', on: false, degree: 5, octave: 4, velocity: 0 },
    ])
  })

  it('Perform: the Drum’s kit and the Sampler’s slices are the pads; the fourth pot is their velocity', () => {
    const layout = new K2Layout('mixer')
    nextMode(layout)
    nextMode(layout)
    const drum = view({ activeEngine: 'drum', params: { map: 0 } })
    layout.handle(move(pot(0, 3), 64), drum)
    expect(layout.handle(press({ kind: 'pad', index: 13 }), drum)).toEqual([
      { type: 'note', on: true, note: 37, velocity: 64 },
    ])
    const sampler = view({ activeEngine: 'sampler', slices: 3 })
    expect(layout.handle(press({ kind: 'pad', index: 14 }), sampler)).toEqual([
      { type: 'note', on: true, note: 26, velocity: 64 },
    ])
    expect(layout.handle(press({ kind: 'pad', index: 15 }), sampler)).toEqual([])
    expect(layout.leds(sampler).has(27)).toBe(false)
  })

  it('Perform: leaving the mode, or the K2 going, ends every held pad', () => {
    const layout = new K2Layout('mixer')
    nextMode(layout)
    nextMode(layout)
    layout.handle(press({ kind: 'pad', index: 12 }), view())
    expect(nextMode(layout)).toEqual([{ type: 'releaseNotes' }])
    expect(layout.reset()).toEqual([])
    nextMode(layout)
    nextMode(layout)
    layout.handle(press({ kind: 'pad', index: 12 }), view())
    expect(layout.reset()).toEqual([{ type: 'releaseNotes' }])
  })

  it('Perform: Shift + matrix still mutes tracks and plays nothing', () => {
    const layout = new K2Layout('mixer')
    nextMode(layout)
    nextMode(layout)
    layout.handle(press({ kind: 'shift' }), view())
    expect(layout.handle(press({ kind: 'pad', index: 1 }), view())).toEqual([
      { type: 'seq', params: { mutes: { [E2]: true } } },
    ])
  })

  it('Perform: two fast clicks of a pick encoder are two steps, a chord of the user’s own is left alone, and the fourth button of row 2 is scale lock', () => {
    const layout = new K2Layout('mixer')
    nextMode(layout)
    nextMode(layout)
    const now = view()
    const [first] = layout.handle(turn({ kind: 'encoder', column: 2 }, 1), now)
    const [second] = layout.handle(turn({ kind: 'encoder', column: 2 }, 1), now)
    expect(first).toEqual({ type: 'arp', patch: { mode: 'down' } })
    expect(second).toEqual({ type: 'arp', patch: { mode: 'upDown' } })
    const own = view({
      perform: {
        transpose: 0,
        performance: { ...DEFAULT_PERFORMANCE, chord: { shape: 'user', spread: 0, user: [0, 4] } },
      },
    })
    expect(layout.handle(turn({ kind: 'encoder', column: 3 }, 1), own)).toEqual([])
    const lock: K2Switch = { kind: 'button', row: 1, column: 3 }
    expect(layout.handle(press(lock), now)).toEqual([
      { type: 'perform', patch: { scale: { root: 0, name: 'major' } } },
    ])
    const dorian = view({
      perform: {
        transpose: 0,
        performance: { ...DEFAULT_PERFORMANCE, scale: { root: 2, name: 'dorian' } },
      },
    })
    expect(layout.leds(dorian).get(44 + 3)).toBe('green')
    expect(layout.handle(press(lock), dorian)).toEqual([
      { type: 'perform', patch: { scale: { root: 2, name: 'chromatic' } } },
    ])
    expect(layout.handle(press(lock), now)).toEqual([
      { type: 'perform', patch: { scale: { root: 2, name: 'dorian' } } },
    ])
  })

  it('Perform: the encoders, pots and buttons run the performance layer', () => {
    const layout = new K2Layout('mixer')
    nextMode(layout)
    nextMode(layout)
    const now = view()
    const { arp } = DEFAULT_PERFORMANCE
    expect(layout.handle(turn({ kind: 'encoder', column: 0 }, -2), now)).toEqual([
      { type: 'transpose', semitones: -2 },
    ])
    expect(layout.handle(turn({ kind: 'encoder', column: 1 }, 1), now)).toMatchObject([
      { type: 'arp' },
    ])
    expect(layout.handle(turn({ kind: 'encoder', column: 3 }, 1), now)).toMatchObject([
      { type: 'perform', patch: { chord: { shape: 'octave' } } },
    ])
    expect(layout.handle(press({ kind: 'encoderPush', column: 1 }), now)).toEqual([
      { type: 'arp', patch: { on: !arp.on } },
    ])
    expect(layout.handle(press({ kind: 'button', row: 0, column: 2 }), now)).toEqual([
      { type: 'hold' },
    ])
    expect(layout.handle(press({ kind: 'button', row: 1, column: 2 }), now)).toEqual([
      { type: 'perform', patch: { voiceMode: 'mono' } },
    ])
    expect(layout.handle(press({ kind: 'button', row: 2, column: 2 }), now)).toEqual(
      arp.octaves === 3 ? [] : [{ type: 'arp', patch: { octaves: 3 } }],
    )
    expect(layout.handle(turn({ kind: 'scroll', side: 'left' }, 1), now)).toEqual([
      { type: 'octave', octave: 5 },
    ])
    // Glide: the pot at zero is on the value, then moves it.
    expect(layout.handle(move(pot(0, 0), 0), now)).toEqual([])
    expect(layout.handle(move(pot(0, 0), 127), now)).toEqual([
      { type: 'perform', patch: { glide: 2 } },
    ])
    // The macros sit on rows 2 and 3.
    expect(layout.handle(move(pot(1, 0), 0), now)).toEqual([])
    expect(layout.handle(move(pot(1, 0), 127), now)).toEqual([
      { type: 'edit', edit: { kind: 'macro', index: 0 }, value: 1 },
    ])
    const lit = layout.leds(view({ hold: true }))
    expect(lit.get(50)).toBe('green')
    expect(lit.get(40 + arp.octaves - 1)).toBe('green')
  })
})

describe('what a control touches', () => {
  const turn = (control: K2Turnable, steps: number): K2Event => ({ type: 'turn', control, steps })
  const encoder = (column: number): K2Turnable => ({ kind: 'encoder', column })
  /** The event through `handle`, then what it touched: the order the controller runs them. */
  const touch = (layout: K2Layout, event: K2Event, now: K2View = view()): K2Touch | null => {
    layout.handle(event, now)
    return layout.touched(event, now)
  }
  const strip = (engine: (typeof ENGINE_IDS)[number], control: string): K2Target =>
    ({ kind: 'strip', engine, control }) as K2Target
  const held = new K2Layout().heldParams(view())

  it('Engine: an encoder holds its param and never waits', () => {
    const first = held[0] as (typeof held)[number]
    const last = held[3] as (typeof held)[number]
    const layout = new K2Layout()
    expect(touch(layout, turn(encoder(0), 1))).toEqual({
      target: { kind: 'param', engine: E1, id: first.id },
      waiting: false,
    })
    expect(touch(layout, turn(encoder(3), -1))?.target).toEqual({
      kind: 'param',
      engine: E1,
      id: last.id,
    })
  })

  it('Engine: a pot waits until it reaches or crosses the param, then holds it', () => {
    const layout = new K2Layout()
    const fifth = held[4] as (typeof held)[number]
    const now = view({ params: { ...view().params, [fifth.id]: fifth.min } })
    const target = { kind: 'param', engine: E1, id: fifth.id } as const
    // The pot is at the far end, the param at its minimum: nothing moves, and it says so.
    expect(touch(layout, move(pot(0, 0), 127), now)).toEqual({ target, waiting: true })
    // It comes down onto the value: caught.
    expect(touch(layout, move(pot(0, 0), 0), now)).toEqual({ target, waiting: false })
    // And it stays caught while it moves the param.
    expect(touch(layout, move(pot(0, 0), 127), now)).toEqual({ target, waiting: false })
  })

  it('Engine: a pot that starts on the param’s value is not waiting', () => {
    const layout = new K2Layout()
    const fifth = held[4] as (typeof held)[number]
    const now = view({ params: { ...view().params, [fifth.id]: fifth.min } })
    expect(touch(layout, move(pot(0, 0), 0), now)?.waiting).toBe(false)
  })

  it('Engine: the slots past the engine’s last param hold nothing', () => {
    const engine = ENGINE_IDS.find((id) => flatPanelParams(getEngine(id)).length % 16 !== 0)
    expect(engine).toBeDefined()
    const id = engine as (typeof ENGINE_IDS)[number]
    const now = view({
      activeEngine: id,
      params: Object.fromEntries(getEngine(id).params.map((p) => [p.id, p.default])),
    })
    const layout = new K2Layout()
    layout.handle(turn({ kind: 'scroll', side: 'left' }, 20), now)
    const count = layout.heldParams(now).length
    expect(count).toBeGreaterThan(0)
    expect(count).toBeLessThan(16)
    for (let slot = 0; slot < 16; slot++) {
      const event =
        slot < 4 ? turn(encoder(slot), 1) : move(pot(Math.floor((slot - 4) / 4), (slot - 4) % 4), 0)
      expect(touch(layout, event, now) === null).toBe(slot >= count)
    }
  })

  it('Mixer: pot row 3 is the strip’s reverb send, with Shift its delay send', () => {
    const layout = new K2Layout('mixer')
    const E3 = ENGINE_IDS[2]
    expect(touch(layout, move(pot(2, 2), 127))).toEqual({
      target: strip(E3, 'sendReverb'),
      waiting: true,
    })
    layout.handle(press({ kind: 'shift' }), view())
    expect(touch(layout, move(pot(2, 2), 127))?.target).toEqual(strip(E3, 'sendDelay'))
  })

  it('Mixer: the top two pot rows are the macros, on any page', () => {
    const layout = new K2Layout('mixer')
    turnPage(layout, 1)
    expect(touch(layout, move(pot(0, 1), 0))).toEqual({
      target: { kind: 'macro', index: 1 },
      waiting: false,
    })
    expect(touch(layout, move(pot(1, 3), 127))?.target).toEqual({ kind: 'macro', index: 7 })
  })

  it('Mixer: an encoder is the strip’s pan, with Shift its drive send; the master column’s holds nothing', () => {
    const layout = new K2Layout('mixer')
    expect(touch(layout, turn(encoder(1), 1))).toEqual({
      target: strip(E2, 'pan'),
      waiting: false,
    })
    layout.handle(press({ kind: 'shift' }), view())
    expect(touch(layout, turn(encoder(1), 1))?.target).toEqual(strip(E2, 'sendDrive'))
    layout.handle(release({ kind: 'shift' }), view())
    turnPage(layout, 2)
    expect(touch(layout, turn(encoder(3), 1))).toBeNull()
    expect(touch(layout, move(pot(2, 3), 127))).toBeNull()
  })

  it('a fader is its strip’s level in every mode, and the master column’s is the volume', () => {
    for (const mode of ['mixer', 'engine', 'perform'] as const) {
      const layout = new K2Layout(mode)
      expect(touch(layout, move(fader(0), 127))?.target).toEqual(strip(E1, 'levelDb'))
    }
    const layout = new K2Layout('mixer')
    // A fader low under a strip at 0 dB waits, then catches it.
    expect(touch(layout, move(fader(1), 0))).toEqual({
      target: strip(E2, 'levelDb'),
      waiting: true,
    })
    expect(touch(layout, move(fader(1), 127))?.waiting).toBe(false)
    turnPage(layout, 2)
    expect(touch(layout, move(fader(3), 0))).toEqual({
      target: { kind: 'volume' },
      waiting: true,
    })
    expect(touch(layout, move(fader(3), 127))?.waiting).toBe(false)
  })

  it('Perform: the macros are on screen, the performance layer’s own settings are not', () => {
    const layout = new K2Layout('perform')
    expect(touch(layout, move(pot(1, 0), 0))?.target).toEqual({ kind: 'macro', index: 0 })
    expect(touch(layout, move(pot(2, 3), 0))?.target).toEqual({ kind: 'macro', index: 7 })
    expect(touch(layout, move(pot(0, 0), 0))).toBeNull()
    expect(touch(layout, move(pot(0, 3), 0))).toBeNull()
    expect(touch(layout, turn(encoder(0), 1))).toBeNull()
  })

  it('holds nothing for a switch, the page and tempo encoders, or a rack that is not up', () => {
    const layout = new K2Layout('mixer')
    for (const event of [
      press({ kind: 'button', row: 0, column: 0 }),
      press({ kind: 'pad', index: 0 }),
      press({ kind: 'layer' }),
      press({ kind: 'encoderPush', column: 0 }),
      release({ kind: 'shift' }),
      turn({ kind: 'scroll', side: 'left' }, 1),
      turn({ kind: 'scroll', side: 'right' }, 1),
    ]) {
      expect(touch(layout, event)).toBeNull()
    }
    const bare = view({ strips: null, macros: null, params: null })
    expect(touch(layout, move(fader(0), 64), bare)).toBeNull()
    expect(touch(layout, move(pot(0, 0), 64), bare)).toBeNull()
    expect(touch(layout, turn(encoder(0), 1), bare)).toBeNull()
  })

  it('names a target as the mixer’s own edit keys do', () => {
    expect(k2TargetKey(strip(E2, 'sendReverb'))).toBe(
      editKey({ kind: 'strip', engine: E2, control: 'sendReverb' }),
    )
    expect(k2TargetKey({ kind: 'macro', index: 3 })).toBe(editKey({ kind: 'macro', index: 3 }))
    expect(k2TargetKey({ kind: 'param', engine: E1, id: 'cutoff' })).toBe(`param:${E1}:cutoff`)
    expect(k2TargetKey({ kind: 'volume' })).toBe('volume')
  })
})

describe('the K2 grid view draws what the layout holds (lib/panel-layout.ts k2GridPages)', () => {
  const turn = (control: K2Turnable, steps: number): K2Event => ({ type: 'turn', control, steps })
  const targetId = (touch: K2Touch | null): string | undefined =>
    touch?.target.kind === 'param' ? touch.target.id : undefined

  it('a grid cell (page, row, column) is the param its K2 control holds on that page, for every engine', () => {
    for (const id of ENGINE_IDS) {
      const engine = getEngine(id)
      const now = view({
        activeEngine: id,
        params: Object.fromEntries(engine.params.map((p) => [p.id, p.default])),
      })
      const pages = k2GridPages(engine)
      expect(pages.length, id).toBe(new K2Layout().paramPages(now).pages)
      for (const [page, grid] of pages.entries()) {
        const layout = new K2Layout('engine')
        layout.handle({ type: 'turn', control: { kind: 'scroll', side: 'left' }, steps: page }, now)
        expect(layout.paramPages(now).page, id).toBe(page)
        const held = layout.heldParams(now)
        expect(grid.rows.length).toBe(K2_GRID_ROWS)
        for (const [row, cells] of grid.rows.entries()) {
          expect(cells.length).toBe(K2_GRID_COLUMNS)
          for (const [column, cell] of cells.entries()) {
            const where = `${id} page ${page} row ${row} column ${column}`
            expect(held[row * K2_GRID_COLUMNS + column]?.id ?? null, where).toBe(cell?.id ?? null)
            // The physical control itself: row 0 an encoder, rows 1-3 the pots (their own row 0-2).
            const event: K2Event =
              row === 0 ? turn({ kind: 'encoder', column }, 1) : move(pot(row - 1, column), 64)
            layout.handle(event, now)
            expect(targetId(layout.touched(event, now)), where).toBe(cell?.id)
          }
        }
      }
    }
  })

  it('a page is sixteen slots, the engine’s params in panel order, the empty ones last', () => {
    expect(K2_GRID_SLOTS).toBe(16)
    for (const id of ENGINE_IDS) {
      const engine = getEngine(id)
      const pages = k2GridPages(engine)
      expect(pages.flatMap((page) => page.params).map((p) => p.id)).toEqual(
        flatPanelParams(engine).map((p) => p.id),
      )
      for (const [index, page] of pages.entries()) {
        const slots = page.rows.flat()
        expect(slots.length).toBe(K2_GRID_SLOTS)
        expect(slots.filter((cell) => cell !== null).length).toBe(page.params.length)
        // Only the last page may be short, and only its last slots are empty.
        if (index < pages.length - 1) expect(page.params.length).toBe(K2_GRID_SLOTS)
        expect(slots.slice(0, page.params.length).every((cell) => cell !== null)).toBe(true)
        expect(slots.slice(page.params.length).every((cell) => cell === null)).toBe(true)
      }
    }
  })

  it('an engine with seventeen or more params has more than one page; the others, one', () => {
    for (const id of ENGINE_IDS) {
      const count = getEngine(id).params.length
      expect(k2GridPages(getEngine(id)).length, id).toBe(Math.max(1, Math.ceil(count / 16)))
    }
    expect(k2GridPages(getEngine('subtractive')).length).toBeGreaterThan(1)
    expect(k2GridPages(getEngine('fm')).length).toBe(1)
  })
})
