import type { EngineCommandInput } from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import {
  createMouseKeys,
  IDLE,
  MOUSE_SOURCE,
  type MouseKeysEvent,
  type MouseKeysState,
  reduceMouseKeys,
} from './mouse-keys.js'

const on = (note: number, velocity: number): EngineCommandInput => ({
  op: 'noteOn',
  note,
  velocity,
  source: MOUSE_SOURCE,
})
const off = (note: number): EngineCommandInput => ({ op: 'noteOff', note, source: MOUSE_SOURCE })
const releaseSource: EngineCommandInput = { op: 'releaseSource', source: MOUSE_SOURCE }

const down = (note: number | null, velocity = 100, extra: Partial<MouseKeysEvent> = {}) =>
  ({
    type: 'down',
    pointerId: 1,
    button: 0,
    pointerType: 'mouse',
    key: note === null ? null : { note, velocity },
    ...extra,
  }) as MouseKeysEvent
const move = (note: number | null, velocity = 100, pointerId = 1): MouseKeysEvent => ({
  type: 'move',
  pointerId,
  buttons: 1,
  key: note === null ? null : { note, velocity },
})

/** Run events from idle; the commands each sent, in order, and the state after. */
function run(events: readonly MouseKeysEvent[], from: MouseKeysState = IDLE) {
  let state = from
  const commands: EngineCommandInput[] = []
  for (const event of events) {
    const step = reduceMouseKeys(state, event)
    state = step.state
    commands.push(...step.commands)
  }
  return { state, commands }
}

describe('reduceMouseKeys (#167)', () => {
  it('a primary press on a key plays it on the mouse source; the pointer-up ends it', () => {
    const pressed = run([down(60, 120)])
    expect(pressed.commands).toEqual([on(60, 120)])
    expect(pressed.state).toEqual({ pointerId: 1, note: 60 })
    expect(run([down(60, 120), { type: 'up', pointerId: 1 }])).toEqual({
      state: IDLE,
      commands: [on(60, 120), off(60)],
    })
  })

  it('a pen press plays too', () => {
    expect(run([down(62, 90, { pointerType: 'pen' } as never)]).commands).toEqual([on(62, 90)])
  })

  it('ignores a press with any button but the primary, and a touch', () => {
    for (const button of [1, 2, 3, 4]) {
      expect(run([down(60, 100, { button } as never)])).toEqual({ state: IDLE, commands: [] })
    }
    expect(run([down(60, 100, { pointerType: 'touch' } as never)])).toEqual({
      state: IDLE,
      commands: [],
    })
  })

  it('a press off the keys starts nothing, but owns the pointer: moving onto a key starts one', () => {
    const { state, commands } = run([down(null), move(64, 70)])
    expect(commands).toEqual([on(64, 70)])
    expect(state).toEqual({ pointerId: 1, note: 64 })
  })

  it('a drag onto another key starts the new note at its own velocity, then ends the old (a legato slide)', () => {
    // The new key first: in a mono or legato voice mode a key is still down, so it glides.
    expect(run([down(60, 120), move(62, 45)]).commands).toEqual([on(60, 120), on(62, 45), off(60)])
  })

  it('a move inside the same key sends nothing, whatever its height', () => {
    expect(run([down(60, 120), move(60, 30), move(60, 127)]).commands).toEqual([on(60, 120)])
  })

  it('dragging off the keys ends the note; coming back onto a key starts one', () => {
    const { state, commands } = run([down(60, 120), move(null), move(null), move(64, 80)])
    expect(commands).toEqual([on(60, 120), off(60), on(64, 80)])
    expect(state).toEqual({ pointerId: 1, note: 64 })
  })

  it('a pointer-up anywhere ends the note (the bed holds the capture), with no key under it', () => {
    expect(run([down(60), move(null), { type: 'up', pointerId: 1 }]).state).toBe(IDLE)
    expect(run([down(60), { type: 'up', pointerId: 1 }]).commands.at(-1)).toEqual(off(60))
  })

  it('a pointer cancel and a lost capture end it too', () => {
    for (const type of ['cancel', 'lost'] as const) {
      expect(run([down(60, 100), { type, pointerId: 1 }])).toEqual({
        state: IDLE,
        commands: [on(60, 100), off(60)],
      })
    }
  })

  it('ends once: the lost capture after a pointer-up sends nothing more', () => {
    const { commands } = run([
      down(60, 100),
      { type: 'up', pointerId: 1 },
      { type: 'lost', pointerId: 1 },
    ])
    expect(commands).toEqual([on(60, 100), off(60)])
  })

  it('a move with no button down is a pointer-up that never came', () => {
    const { state, commands } = run([
      down(60, 100),
      { type: 'move', pointerId: 1, buttons: 0, key: { note: 62, velocity: 90 } },
    ])
    expect(commands).toEqual([on(60, 100), off(60)])
    expect(state).toBe(IDLE)
  })

  it('a window blur, a hidden page and an unmount end the note and release the whole source', () => {
    for (const type of ['blur', 'hidden', 'unmount'] as const) {
      expect(run([down(60, 100), { type }])).toEqual({
        state: IDLE,
        commands: [on(60, 100), off(60), releaseSource],
      })
    }
  })

  it('a blur with nothing pressed still sends the backstop releaseSource, as typing’s does', () => {
    expect(run([{ type: 'blur' }])).toEqual({ state: IDLE, commands: [releaseSource] })
  })

  it('ignores another pointer while one plays, and events for a pointer it does not hold', () => {
    const { state, commands } = run([
      down(60, 100),
      down(64, 100, { pointerId: 2 } as never),
      move(65, 100, 2),
      { type: 'up', pointerId: 2 },
      { type: 'lost', pointerId: 2 },
    ])
    expect(commands).toEqual([on(60, 100)])
    expect(state).toEqual({ pointerId: 1, note: 60 })
  })

  it('a new press from the pointer already playing is a pointer-up that never came, then a press', () => {
    // A mouse is always pointer 1: its next down means the button came up unseen.
    expect(run([down(60, 100), down(64, 80)])).toEqual({
      state: { pointerId: 1, note: 64 },
      commands: [on(60, 100), off(60), on(64, 80)],
    })
    expect(run([down(60, 100), down(60, 90)]).commands).toEqual([on(60, 100), off(60), on(60, 90)])
    expect(run([down(60, 100), down(null)])).toEqual({
      state: { pointerId: 1, note: null },
      commands: [on(60, 100), off(60)],
    })
    // Whatever the new press is, the stale note ends; a secondary button then starts nothing.
    expect(run([down(60, 100), down(64, 100, { button: 2 } as never)])).toEqual({
      state: IDLE,
      commands: [on(60, 100), off(60)],
    })
  })

  it('moves and ends with nothing pressed send nothing', () => {
    expect(run([move(60), { type: 'up', pointerId: 1 }, { type: 'cancel', pointerId: 1 }])).toEqual(
      { state: IDLE, commands: [] },
    )
  })
})

describe('createMouseKeys (#167)', () => {
  it('sends each command and reports the note it holds, once per change', () => {
    const sent: EngineCommandInput[] = []
    const held: (readonly number[])[] = []
    const keys = createMouseKeys({ send: (cmd) => sent.push(cmd), onHeld: (n) => held.push(n) })
    expect(keys.handle(down(60, 100))).toBe(true)
    keys.handle(move(60, 50))
    keys.handle(move(62, 50))
    keys.handle(move(null))
    keys.handle({ type: 'up', pointerId: 1 })
    keys.handle({ type: 'lost', pointerId: 1 })
    expect(sent).toEqual([on(60, 100), on(62, 50), off(60), off(62)])
    expect(held).toEqual([[60], [62], []])
    expect(keys.pressing()).toBe(false)
  })

  it('handle answers whether the press was taken, so an ignored button keeps its default', () => {
    const keys = createMouseKeys({ send: () => {}, onHeld: () => {} })
    expect(keys.handle(down(60, 100, { button: 2 } as never))).toBe(false)
    expect(keys.handle(down(60, 100))).toBe(true)
    expect(keys.pressing()).toBe(true)
    // A press over a missed pointer-up is taken too: it gets the capture and no default.
    expect(keys.handle(down(64, 100))).toBe(true)
    expect(keys.handle(down(null))).toBe(true)
    expect(keys.handle(down(60, 100, { button: 2 } as never))).toBe(true)
    expect(keys.pressing()).toBe(false)
  })

  it('the source is `mouse`: main and the smoke match it by name', () => {
    expect(MOUSE_SOURCE).toBe('mouse')
  })
})
