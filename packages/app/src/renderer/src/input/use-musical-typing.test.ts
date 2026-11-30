import type { EngineCommandInput } from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import type { TypingLayout } from '../../../shared/ipc-contract.js'
import { createStore } from '../state/store.js'
import { attachMusicalTyping } from './use-musical-typing.js'

/**
 * Node has EventTarget and Event but no KeyboardEvent and no DOM: a key event
 * is a plain Event carrying the KeyboardEvent fields the handler reads, and a
 * focused element is a duck-typed stand-in set as the event's target.
 */
interface KeyInit {
  key?: string
  repeat?: boolean
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  target?: object
}

function keyEvent(type: 'keydown' | 'keyup', code: string, init: KeyInit = {}): Event {
  const { target, ...fields } = init
  const event = new Event(type, { cancelable: true })
  Object.assign(event, {
    code,
    key: code.replace(/^Key/, '').toLowerCase(),
    repeat: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...fields,
  })
  if (target) Object.defineProperty(event, 'target', { value: target })
  return event
}

/** A focused element: its tag, input type, contenteditable flag, and whether it sits in a typing zone. */
function element(
  tagName: string,
  opts: { type?: string; editable?: boolean; zone?: boolean } = {},
) {
  return {
    tagName,
    type: opts.type,
    isContentEditable: opts.editable ?? false,
    closest: (selector: string) => (opts.zone && selector === '[data-typing-zone]' ? {} : null),
  }
}

function setup(startOctave = 4) {
  const target = new EventTarget()
  const sent: EngineCommandInput[] = []
  const state = {
    octave: startOctave,
    velocity: 100,
    hidden: false,
    layout: 'piano' as TypingLayout,
  }
  /** Every held-note set the strip was told about, in order. */
  const lit: (readonly number[])[] = []
  /** Every Option+Tab step asked for: true for backward. */
  const focusMoves: boolean[] = []
  /** The starting point each Option+Tab step was given. */
  const focusStarts: unknown[] = []
  /** How many commands had gone out at each flush of MIDI's waiting wheel values. */
  const flushedAt: number[] = []
  /** Hold (#165): the window's switch, which the strip's tag also flips. */
  const hold = createStore(false)
  /** Every set of notes Hold keeps the strip was told about, in order. */
  const holding: (readonly number[])[] = []
  const taps = { count: 0 }
  const attach = () =>
    attachMusicalTyping(target, {
      send: (cmd) => sent.push(cmd),
      beforeWheel: () => flushedAt.push(sent.length),
      onHeld: (notes) => lit.push(notes),
      hold,
      onHoldNotes: (notes) => holding.push(notes),
      onTap: () => {
        taps.count += 1
      },
      getOctave: () => state.octave,
      setOctave: (octave) => {
        state.octave = octave
      },
      getVelocity: () => state.velocity,
      getLayout: () => state.layout,
      setVelocity: (velocity) => {
        state.velocity = velocity
      },
      isHidden: () => state.hidden,
      moveFocus: (backward, from) => {
        focusMoves.push(backward)
        focusStarts.push(from)
      },
    })
  const detach = attach()
  const down = (code: string, init?: KeyInit) => {
    const event = keyEvent('keydown', code, init)
    target.dispatchEvent(event)
    return event
  }
  const up = (code: string, init?: KeyInit) => {
    const event = keyEvent('keyup', code, init)
    target.dispatchEvent(event)
    return event
  }
  const fire = (type: string) => target.dispatchEvent(new Event(type))
  /** What the strip shows lit now: the last set reported ([] before any). */
  const litNow = () => lit.at(-1) ?? []
  /** What the strip shows as kept by Hold now ([] before any report). */
  const holdingNow = () => holding.at(-1) ?? []
  return {
    target,
    sent,
    state,
    lit,
    litNow,
    hold,
    holding,
    holdingNow,
    taps,
    focusMoves,
    focusStarts,
    flushedAt,
    attach,
    detach,
    down,
    up,
    fire,
  }
}

const on = (note: number) => ({ op: 'noteOn', note, velocity: 100, source: 'typing' })
const off = (note: number) => ({ op: 'noteOff', note, source: 'typing' })
const RELEASE_ALL = { op: 'releaseSource', source: 'typing' }
const PEDAL_DOWN = { op: 'sustain', on: true, source: 'typing' }
const PEDAL_UP = { op: 'sustain', on: false, source: 'typing' }

describe('attachMusicalTyping: playing', () => {
  it('a mapped keydown plays its note at velocity 100 from the typing source, and the page never sees the key', () => {
    const { sent, down } = setup()
    const event = down('KeyA')
    expect(sent).toStrictEqual([on(60)])
    expect(event.defaultPrevented).toBe(true)
  })

  it('keyup releases it with a noteOff that carries no velocity', () => {
    const { sent, down, up } = setup()
    down('KeyE')
    up('KeyE')
    expect(sent).toStrictEqual([on(63), off(63)])
  })

  it('ignores auto-repeat: a held key plays once, and its repeats stay away from the page', () => {
    const { sent, down } = setup()
    down('KeyA')
    const repeats = [1, 2, 3].map(() => down('KeyA', { repeat: true }))
    expect(sent).toStrictEqual([on(60)])
    expect(repeats.every((event) => event.defaultPrevented)).toBe(true)
  })

  it('leaves unmapped keys to the page', () => {
    const { sent, down, up } = setup()
    const events = ['Escape', 'KeyQ', 'Space', 'Enter'].flatMap((code) => [down(code), up(code)])
    expect(sent).toStrictEqual([])
    expect(events.some((event) => event.defaultPrevented)).toBe(false)
  })

  it('Shift does not stop a key playing', () => {
    const { sent, down } = setup()
    down('KeyS', { shiftKey: true })
    expect(sent).toStrictEqual([on(62)])
  })

  it('a key that goes down again without its keyup releases its old note before the new one', () => {
    const { sent, down } = setup()
    down('KeyA')
    down('KeyX')
    down('KeyA')
    expect(sent).toStrictEqual([on(60), off(60), on(72)])
  })
})

describe('attachMusicalTyping: modifiers', () => {
  it.each([
    ['Ctrl', { ctrlKey: true }],
    ['Alt', { altKey: true }],
  ])('a %s combo plays nothing and is left to the page — Z/X included', (_name, mods) => {
    const { sent, state, down } = setup()
    const events = [down('KeyA', mods), down('KeyZ', mods), down('KeyX', mods)]
    expect(sent).toStrictEqual([])
    expect(state.octave).toBe(4)
    expect(events.some((event) => event.defaultPrevented)).toBe(false)
  })

  it.each([
    ['metaKey set (a real ⌘ press)', { key: 'Meta', metaKey: true }],
    ['metaKey unset (CDP sends no modifiers)', { key: 'Meta', metaKey: false }],
  ])('⌘ going down releases every typing note — %s', (_name, init) => {
    // macOS drops the keyups of keys released while ⌘ is held: they'd be stuck.
    const { sent, down, up } = setup()
    down('KeyA')
    down('KeyD')
    down('MetaLeft', init)
    expect(sent).toStrictEqual([on(60), on(64), RELEASE_ALL])
    up('KeyA')
    up('KeyD')
    expect(sent).toHaveLength(3)
  })

  it('⌘ with a mapped key is a shortcut, not a note — and releases what is held', () => {
    const { sent, state, down } = setup()
    down('KeyS')
    const shortcut = down('KeyA', { metaKey: true })
    down('KeyZ', { metaKey: true })
    expect(sent).toStrictEqual([on(62), RELEASE_ALL, RELEASE_ALL])
    expect(state.octave).toBe(4)
    expect(shortcut.defaultPrevented).toBe(false)
  })

  it('⌘ going down in a text field still releases what is held (the lost keyups are not its)', () => {
    // Hold A, click into the editor, then ⌘: A's keyup may never come.
    const { sent, down } = setup()
    down('KeyA')
    down('MetaLeft', { key: 'Meta', metaKey: true, target: element('TEXTAREA') })
    expect(sent).toStrictEqual([on(60), RELEASE_ALL])
  })

  it('a keyup with a modifier down still releases its note', () => {
    const { sent, down, up } = setup()
    down('KeyA')
    up('KeyA', { ctrlKey: true })
    expect(sent).toStrictEqual([on(60), off(60)])
  })
})

describe('attachMusicalTyping: octave', () => {
  it('Z steps down and X up, playing nothing; the next note follows', () => {
    const { sent, state, down } = setup()
    const z = down('KeyZ')
    expect(state.octave).toBe(3)
    expect(z.defaultPrevented).toBe(true)
    down('KeyX')
    down('KeyX')
    expect(state.octave).toBe(5)
    down('KeyA')
    expect(sent).toStrictEqual([on(72)])
  })

  it('clamps at −1 and 8', () => {
    const low = setup(-1)
    low.down('KeyZ')
    expect(low.state.octave).toBe(-1)
    low.down('KeyA')
    const high = setup(8)
    high.down('KeyX')
    expect(high.state.octave).toBe(8)
    high.down('Semicolon')
    expect([...low.sent, ...high.sent]).toStrictEqual([on(0), on(124)])
  })

  it('an auto-repeating X moves the octave once', () => {
    const { state, down } = setup()
    down('KeyX')
    down('KeyX', { repeat: true })
    down('KeyX', { repeat: true })
    expect(state.octave).toBe(5)
  })

  it('changing the octave while a key is held: its keyup releases the note it went down with', () => {
    const { sent, down, up } = setup()
    down('KeyA')
    down('KeyX')
    up('KeyX')
    up('KeyA')
    expect(sent).toStrictEqual([on(60), off(60)])
  })

  it('two keys on one note (K, then A an octave up): the note lasts until the last key is up', () => {
    const { sent, down, up } = setup()
    down('KeyK')
    down('KeyX')
    down('KeyA')
    up('KeyK')
    expect(sent).toStrictEqual([on(72), on(72)])
    up('KeyA')
    expect(sent).toStrictEqual([on(72), on(72), off(72)])
  })
})

describe('attachMusicalTyping: stuck-note safety', () => {
  it('the window losing focus releases every typing note', () => {
    const { sent, down, up, fire } = setup()
    down('KeyA')
    down('KeyS')
    fire('blur')
    expect(sent).toStrictEqual([on(60), on(62), RELEASE_ALL])
    up('KeyA')
    expect(sent).toHaveLength(3)
  })

  it('after a blur, the same key plays again and its keyup releases it', () => {
    const { sent, down, up, fire } = setup()
    down('KeyA')
    fire('blur')
    up('KeyA')
    down('KeyA')
    up('KeyA')
    expect(sent).toStrictEqual([on(60), RELEASE_ALL, on(60), off(60)])
  })

  it('the page going hidden releases every typing note; becoming visible again does not', () => {
    const { sent, state, down, fire } = setup()
    down('KeyA')
    state.hidden = true
    fire('visibilitychange')
    expect(sent).toStrictEqual([on(60), RELEASE_ALL])
    state.hidden = false
    fire('visibilitychange')
    expect(sent).toHaveLength(2)
  })
})

describe('attachMusicalTyping: text entry', () => {
  it.each([
    ['a textarea (the code editor)', element('TEXTAREA')],
    ['a text input', element('INPUT', { type: 'text' })],
    ['an input with no type', element('INPUT')],
    ['a search input', element('INPUT', { type: 'search' })],
    ['a number input', element('INPUT', { type: 'number' })],
    ['a contenteditable element', element('DIV', { editable: true })],
    ['anything inside [data-typing-zone]', element('BUTTON', { zone: true })],
  ])(
    'keys typed into %s type there: no note, no octave change, the key untouched',
    (_name, target) => {
      const { sent, state, down } = setup()
      const events = [down('KeyA', { target }), down('KeyZ', { target })]
      expect(sent).toStrictEqual([])
      expect(state.octave).toBe(4)
      expect(events.some((event) => event.defaultPrevented)).toBe(false)
    },
  )

  it.each([
    ['the master fader (range)', element('INPUT', { type: 'range' })],
    ['a button', element('BUTTON')],
    ['a checkbox', element('INPUT', { type: 'checkbox' })],
    ['a select (the playing key never reaches its type-ahead)', element('SELECT')],
    ['the page itself', element('BODY')],
  ])('keys still play with focus on %s', (_name, target) => {
    const { sent, down } = setup()
    const event = down('KeyA', { target })
    expect(sent).toStrictEqual([on(60)])
    expect(event.defaultPrevented).toBe(true)
  })

  it.each([
    ['KeyI', 'i'],
    ['KeyB', 'b'],
    ['KeyM', 'm'],
    ['KeyQ', 'q'],
    ['KeyR', 'r'],
    ['KeyN', 'n'],
    ['KeyI', 'I'],
    ['Digit9', '9'],
    ['Digit0', '0'],
    ['Minus', '-'],
  ])(
    'a focused select never gets a printable non-playing key (%s "%s") for its type-ahead — it would load a preset',
    (code, key) => {
      const { sent, state, down } = setup()
      const event = down(code, { key, target: element('SELECT') })
      expect(event.defaultPrevented).toBe(true)
      expect(sent).toStrictEqual([])
      expect(state.octave).toBe(4)
    },
  )

  it('a focused select keeps its keyboard use: arrows, Enter, Space, Escape, Home/End reach it (Tab is the pedal, #162)', () => {
    const { sent, down } = setup()
    const keys: [string, string][] = [
      ['ArrowDown', 'ArrowDown'],
      ['ArrowUp', 'ArrowUp'],
      ['Enter', 'Enter'],
      ['Space', ' '],
      ['Escape', 'Escape'],
      ['Home', 'Home'],
      ['End', 'End'],
    ]
    const events = keys.map(([code, key]) => down(code, { key, target: element('SELECT') }))
    expect(sent).toStrictEqual([])
    expect(events.some((event) => event.defaultPrevented)).toBe(false)
  })

  it('printable non-playing keys still reach controls other than a select', () => {
    const { down } = setup()
    const event = down('KeyI', { key: 'i', target: element('BUTTON') })
    expect(event.defaultPrevented).toBe(false)
  })

  it('a keyup inside a text field still releases the note its key went down with', () => {
    // Hold A, click into the editor, let go: the note must not stay stuck.
    const { sent, down, up } = setup()
    down('KeyA')
    up('KeyA', { target: element('TEXTAREA') })
    expect(sent).toStrictEqual([on(60), off(60)])
  })
})

describe('attachMusicalTyping: attach / detach', () => {
  it('detach releases every typing note and stops listening', () => {
    const { sent, detach, down, up, fire } = setup()
    down('KeyA')
    detach()
    expect(sent).toStrictEqual([on(60), RELEASE_ALL])
    down('KeyS')
    up('KeyA')
    fire('blur')
    expect(sent).toHaveLength(2)
  })

  it('StrictMode (attach → detach → attach) plays each key exactly once', () => {
    const { sent, detach, attach, down, up } = setup()
    detach()
    attach()
    down('KeyA')
    up('KeyA')
    expect(sent).toStrictEqual([RELEASE_ALL, on(60), off(60)])
  })
})

/**
 * The keyboard strip lights what typing holds as soon as the key goes down —
 * SC up or not (#28). Every way typing releases its notes must clear what it
 * lit, or a key stays lit with no note behind it.
 */
describe('attachMusicalTyping: held notes for the keyboard strip', () => {
  it('a keydown lights its note, its keyup clears it', () => {
    const { lit, down, up } = setup()
    down('KeyA')
    expect(lit).toStrictEqual([[60]])
    up('KeyA')
    expect(lit).toStrictEqual([[60], []])
  })

  it('reports the held set in pitch order, each set once', () => {
    const { lit, down, up } = setup()
    down('KeyD')
    down('KeyA')
    down('KeyA', { repeat: true })
    up('KeyD')
    expect(lit).toStrictEqual([[64], [60, 64], [60]])
  })

  it('two keys on one note keep it lit until the last is up', () => {
    const { litNow, state, down, up } = setup()
    down('KeyK') // 72
    state.octave = 5
    down('KeyA') // 72 too
    up('KeyK')
    expect(litNow()).toStrictEqual([72])
    up('KeyA')
    expect(litNow()).toStrictEqual([])
  })

  it('an octave change while held keeps the note the key went down with lit, and its keyup clears it', () => {
    const { litNow, down, up } = setup()
    down('KeyA')
    down('KeyX')
    expect(litNow()).toStrictEqual([60])
    up('KeyA')
    expect(litNow()).toStrictEqual([])
  })

  it.each([
    ['the window losing focus', (t: ReturnType<typeof setup>) => t.fire('blur')],
    ['⌘ going down', (t: ReturnType<typeof setup>) => t.down('MetaLeft', { metaKey: true })],
    [
      'the page going hidden',
      (t: ReturnType<typeof setup>) => {
        t.state.hidden = true
        t.fire('visibilitychange')
      },
    ],
    ['detach', (t: ReturnType<typeof setup>) => t.detach()],
  ])('%s clears every lit note', (_name, release) => {
    const t = setup()
    t.down('KeyA')
    t.down('KeyS')
    expect(t.litNow()).toStrictEqual([60, 62])
    release(t)
    expect(t.litNow()).toStrictEqual([])
  })

  it('lights nothing for keys that play nothing: text fields, Z/X, unmapped keys, ⌘/Ctrl/Alt combos', () => {
    const { lit, down } = setup()
    down('KeyA', { target: element('INPUT', { type: 'text' }) })
    down('KeyS', { target: element('DIV', { zone: true }) })
    down('KeyX')
    down('KeyQ')
    down('KeyD', { ctrlKey: true })
    down('KeyF', { altKey: true })
    expect(lit).toStrictEqual([])
  })

  it('a keyup in a text field still clears the note its key lit', () => {
    const { litNow, down, up } = setup()
    down('KeyA')
    expect(litNow()).toStrictEqual([60])
    up('KeyA', { target: element('TEXTAREA') })
    expect(litNow()).toStrictEqual([])
  })

  it('a release with nothing held reports nothing new', () => {
    const { lit, fire } = setup()
    fire('blur')
    expect(lit).toStrictEqual([])
  })
})

/**
 * Tab held is the typing source's sustain pedal outside a text field (#162,
 * #146 point 3); Option+Tab and Option+Shift+Tab move focus instead.
 */
describe('attachMusicalTyping: Tab is the sustain pedal', () => {
  const tab = { key: 'Tab' }

  it('Tab down puts the typing pedal down, Tab up lifts it, and the page never sees Tab', () => {
    const { sent, down, up } = setup()
    const pressed = down('Tab', tab)
    expect(sent).toStrictEqual([PEDAL_DOWN])
    expect(pressed.defaultPrevented).toBe(true)
    up('Tab', tab)
    expect(sent).toStrictEqual([PEDAL_DOWN, PEDAL_UP])
  })

  it('a key let go under the pedal still sends its noteOff — the rack keeps the voice sustained', () => {
    const { sent, litNow, down, up } = setup()
    down('Tab', tab)
    down('KeyA')
    up('KeyA')
    expect(litNow()).toStrictEqual([])
    up('Tab', tab)
    expect(sent).toStrictEqual([PEDAL_DOWN, on(60), off(60), PEDAL_UP])
  })

  it('ignores auto-repeat: a held Tab puts the pedal down once, and its repeats stay away from the page', () => {
    const { sent, down } = setup()
    down('Tab', tab)
    const repeats = [1, 2, 3].map(() => down('Tab', { ...tab, repeat: true }))
    expect(sent).toStrictEqual([PEDAL_DOWN])
    expect(repeats.every((event) => event.defaultPrevented)).toBe(true)
  })

  it('Shift+Tab is the pedal too (Shift never stops a key playing)', () => {
    const { sent, down, up } = setup()
    down('Tab', { ...tab, shiftKey: true })
    up('Tab', { ...tab, shiftKey: true })
    expect(sent).toStrictEqual([PEDAL_DOWN, PEDAL_UP])
  })

  it.each([
    ['a button', element('BUTTON')],
    ['the master fader (range)', element('INPUT', { type: 'range' })],
    ['a select', element('SELECT')],
    ['the page itself', element('BODY')],
  ])('Tab on %s is the pedal, not a focus move', (_name, target) => {
    const { sent, down } = setup()
    const event = down('Tab', { ...tab, target })
    expect(sent).toStrictEqual([PEDAL_DOWN])
    expect(event.defaultPrevented).toBe(true)
  })

  it.each([
    ['a textarea (the code editor)', element('TEXTAREA')],
    ['a text input', element('INPUT', { type: 'text' })],
    ['anything inside [data-typing-zone]', element('BUTTON', { zone: true })],
  ])('Tab in %s keeps its own use: no pedal, the key untouched', (_name, target) => {
    const { sent, down, up } = setup()
    const events = [
      down('Tab', { ...tab, target }),
      up('Tab', { ...tab, target }),
      down('Tab', { ...tab, shiftKey: true, target }),
    ]
    expect(sent).toStrictEqual([])
    expect(events.some((event) => event.defaultPrevented)).toBe(false)
  })

  it('Tab up is always honoured: in a text field and with a modifier down it still lifts the pedal', () => {
    // Hold Tab, click into the editor, let go: the pedal must not stay down.
    const inField = setup()
    inField.down('Tab', tab)
    inField.up('Tab', { ...tab, target: element('TEXTAREA') })
    expect(inField.sent).toStrictEqual([PEDAL_DOWN, PEDAL_UP])
    const withAlt = setup()
    withAlt.down('Tab', tab)
    withAlt.up('Tab', { ...tab, altKey: true, ctrlKey: true })
    expect(withAlt.sent).toStrictEqual([PEDAL_DOWN, PEDAL_UP])
  })

  it('a Tab up with no pedal down sends nothing', () => {
    const { sent, up } = setup()
    up('Tab', tab)
    expect(sent).toStrictEqual([])
  })

  it.each([
    ['the window losing focus', (t: ReturnType<typeof setup>) => t.fire('blur')],
    [
      '⌘ going down (⌘Tab: the app switcher)',
      (t: ReturnType<typeof setup>) => t.down('MetaLeft', { key: 'Meta', metaKey: true }),
    ],
    [
      'the page going hidden',
      (t: ReturnType<typeof setup>) => {
        t.state.hidden = true
        t.fire('visibilitychange')
      },
    ],
    ['detach', (t: ReturnType<typeof setup>) => t.detach()],
  ])(
    '%s leaves no pedal down: releaseSource lifts it, and a late Tab up sends nothing',
    (_name, release) => {
      // The rack's releaseSource lifts that source's pedal (rack.test.ts, #33 M1).
      const t = setup()
      t.down('Tab', tab)
      t.down('KeyA')
      release(t)
      expect(t.sent).toStrictEqual([PEDAL_DOWN, on(60), RELEASE_ALL])
      t.up('Tab', tab)
      expect(t.sent).toHaveLength(3)
    },
  )

  it('after a blur, a fresh Tab press puts the pedal down again; the held Tab’s repeats do not', () => {
    const { sent, down, fire } = setup()
    down('Tab', tab)
    fire('blur')
    down('Tab', { ...tab, repeat: true })
    expect(sent).toStrictEqual([PEDAL_DOWN, RELEASE_ALL])
    down('Tab', tab)
    expect(sent).toStrictEqual([PEDAL_DOWN, RELEASE_ALL, PEDAL_DOWN])
  })

  it('Ctrl+Tab is left to the page', () => {
    const { sent, focusMoves, down } = setup()
    const event = down('Tab', { ...tab, ctrlKey: true })
    expect(sent).toStrictEqual([])
    expect(focusMoves).toStrictEqual([])
    expect(event.defaultPrevented).toBe(false)
  })
})

describe('attachMusicalTyping: Option+Tab moves focus', () => {
  const tab = { key: 'Tab' }

  it('Option+Tab steps focus forward and Option+Shift+Tab back, with no pedal; the page’s own Tab never runs', () => {
    const { sent, focusMoves, down, up } = setup()
    const forward = down('Tab', { ...tab, altKey: true })
    up('Tab', { ...tab, altKey: true })
    const backward = down('Tab', { ...tab, altKey: true, shiftKey: true })
    expect(focusMoves).toStrictEqual([false, true])
    expect(sent).toStrictEqual([])
    expect(forward.defaultPrevented && backward.defaultPrevented).toBe(true)
  })

  it('a held Option+Tab keeps stepping, as Tab did', () => {
    const { focusMoves, down } = setup()
    down('Tab', { ...tab, altKey: true })
    down('Tab', { ...tab, altKey: true, repeat: true })
    expect(focusMoves).toStrictEqual([false, false])
  })

  it('Option+Tab moves focus out of a text field too', () => {
    const { focusMoves, down } = setup()
    const event = down('Tab', { ...tab, altKey: true, target: element('TEXTAREA') })
    expect(focusMoves).toStrictEqual([false])
    expect(event.defaultPrevented).toBe(true)
  })

  it('Option touched while Tab is held as the pedal: the held Tab’s repeats move no focus, the pedal stays down until Tab up', () => {
    // Each auto-repeat now carries altKey: stepping on them would spin focus across the panel.
    const { sent, focusMoves, down, up } = setup()
    down('Tab', tab)
    const repeats = [1, 2, 3].map(() => down('Tab', { ...tab, altKey: true, repeat: true }))
    up('Tab', tab)
    expect(focusMoves).toStrictEqual([])
    expect(repeats.every((event) => event.defaultPrevented)).toBe(true)
    expect(sent).toStrictEqual([PEDAL_DOWN, PEDAL_UP])
  })

  it('Option let go while Tab is still held: the rest of that press stays away from the page and moves no more focus', () => {
    // Focus landed in a text field; native Tab on the next repeat would move it on again.
    const { sent, focusMoves, down, up } = setup()
    const field = element('TEXTAREA')
    down('Tab', { ...tab, altKey: true })
    const repeats = [1, 2].map(() => down('Tab', { ...tab, repeat: true, target: field }))
    const withOption = down('Tab', { ...tab, altKey: true, repeat: true, target: field })
    up('Tab', tab)
    expect(repeats.every((event) => event.defaultPrevented)).toBe(true)
    expect(withOption.defaultPrevented).toBe(true)
    // The first press, and the repeat with Option down again: no pedal anywhere.
    expect(focusMoves).toStrictEqual([false, false])
    expect(sent).toStrictEqual([])
  })

  it('the Option+Tab press ends on Tab up: the next plain Tab in a text field is the field’s own', () => {
    const { focusMoves, down, up } = setup()
    const field = element('TEXTAREA')
    down('Tab', { ...tab, altKey: true })
    up('Tab', tab)
    const next = down('Tab', { ...tab, target: field })
    expect(next.defaultPrevented).toBe(false)
    expect(focusMoves).toStrictEqual([false])
  })

  it.each([
    ['a window blur', (t: ReturnType<typeof setup>) => t.fire('blur')],
    [
      'detach (and a fresh attach)',
      (t: ReturnType<typeof setup>) => {
        t.detach()
        t.attach()
      },
    ],
  ])('%s ends the Option+Tab press: a stray repeat after it is left to the page', (_name, end) => {
    const t = setup()
    t.down('Tab', { ...tab, altKey: true })
    end(t)
    const stray = t.down('Tab', { ...tab, repeat: true, target: element('TEXTAREA') })
    expect(stray.defaultPrevented).toBe(false)
  })

  it('Option+Tab goes on from what last lost focus: a focusout’s element is the starting point', () => {
    const { target, focusStarts, down } = setup()
    const select = { tagName: 'SELECT' }
    const focusout = new Event('focusout')
    Object.defineProperty(focusout, 'target', { value: select })
    target.dispatchEvent(focusout)
    down('Tab', { ...tab, altKey: true })
    expect(focusStarts).toStrictEqual([select])
  })

  it('a pointer press sets the starting point, and the focusout it causes does not override it', () => {
    const { target, focusStarts, down } = setup()
    const at = (type: string, value: object) => {
      const event = new Event(type)
      Object.defineProperty(event, 'target', { value })
      target.dispatchEvent(event)
    }
    const button = { tagName: 'BUTTON' }
    const gap = { tagName: 'DIV' }
    at('pointerdown', gap)
    at('focusout', button)
    at('pointerup', gap)
    down('Tab', { ...tab, altKey: true })
    at('focusout', button)
    down('Tab', { ...tab, altKey: true })
    expect(focusStarts).toStrictEqual([gap, button])
  })

  it('what last took focus is the starting point too (focus may drop to the page with no focusout)', () => {
    const { target, focusStarts, down } = setup()
    const button = { tagName: 'BUTTON' }
    const focusin = new Event('focusin')
    Object.defineProperty(focusin, 'target', { value: button })
    target.dispatchEvent(focusin)
    down('Tab', { ...tab, altKey: true })
    expect(focusStarts).toStrictEqual([button])
  })

  it('a repeat of the Option+Tab press with Ctrl joined is still kept from the page', () => {
    const { down } = setup()
    down('Tab', { ...tab, altKey: true })
    const repeat = down('Tab', { ...tab, ctrlKey: true, repeat: true, target: element('TEXTAREA') })
    expect(repeat.defaultPrevented).toBe(true)
  })

  it('detach removes the starting-point listeners', () => {
    const { target, focusStarts, detach, attach, down } = setup()
    detach()
    const focusout = new Event('focusout')
    Object.defineProperty(focusout, 'target', { value: { tagName: 'SELECT' } })
    target.dispatchEvent(focusout)
    attach()
    down('Tab', { ...tab, altKey: true })
    expect(focusStarts).toStrictEqual([null])
  })

  it('an Option letter still plays nothing and moves no focus', () => {
    const { sent, focusMoves, down } = setup()
    down('KeyA', { altKey: true })
    expect(sent).toStrictEqual([])
    expect(focusMoves).toStrictEqual([])
  })
})

const bend = (value: number) => ({ op: 'bend', value })
const mod = (value: number) => ({ op: 'mod', value })

describe('attachMusicalTyping: velocity on C and V (#163)', () => {
  it('C steps the typing velocity down and V up the ladder, and the page never sees the key', () => {
    const { sent, state, down, up } = setup()
    const c = down('KeyC')
    expect(c.defaultPrevented).toBe(true)
    expect(state.velocity).toBe(80)
    up('KeyC')
    down('KeyV')
    up('KeyV')
    down('KeyV')
    expect(state.velocity).toBe(127)
    expect(sent).toStrictEqual([])
  })

  it('notes play at the typing velocity now', () => {
    const { sent, state, down } = setup()
    state.velocity = 40
    down('KeyA')
    expect(sent).toStrictEqual([{ ...on(60), velocity: 40 }])
  })

  it('stops at either end of the ladder without a change', () => {
    const { state, down, up } = setup()
    state.velocity = 20
    down('KeyC')
    up('KeyC')
    expect(state.velocity).toBe(20)
    state.velocity = 127
    down('KeyV')
    expect(state.velocity).toBe(127)
  })

  it('a held C repeating steps once: the repeats are kept from the page but change nothing', () => {
    const { state, down } = setup()
    down('KeyC')
    const repeat = down('KeyC', { repeat: true })
    expect(repeat.defaultPrevented).toBe(true)
    expect(state.velocity).toBe(80)
  })

  it.each([
    ['Shift', { shiftKey: true, key: 'C' }],
    ['Ctrl', { ctrlKey: true }],
    ['Option', { altKey: true }],
  ])('%s+C leaves the velocity', (_name, init) => {
    const { sent, state, down } = setup()
    down('KeyC', init)
    down('KeyV', { ...init, key: 'V' })
    expect(state.velocity).toBe(100)
    expect(sent).toStrictEqual([])
  })

  it('types into a text field, never stepping the velocity', () => {
    const { state, down } = setup()
    const event = down('KeyC', { target: element('INPUT', { type: 'text' }) })
    expect(event.defaultPrevented).toBe(false)
    expect(state.velocity).toBe(100)
  })

  it('steps with focus on a select: the key never reaches its type-ahead', () => {
    const { state, down } = setup()
    const event = down('KeyV', { key: 'v', target: element('SELECT') })
    expect(event.defaultPrevented).toBe(true)
    expect(state.velocity).toBe(127)
  })

  it.each([
    ['KeyC', 'C'],
    ['KeyV', 'V'],
  ])(
    'Shift+%s ("%s") on a focused select changes nothing and never reaches its type-ahead',
    (code, key) => {
      const { sent, state, down } = setup()
      const event = down(code, { key, shiftKey: true, target: element('SELECT') })
      expect(event.defaultPrevented).toBe(true)
      expect(state.velocity).toBe(100)
      expect(sent).toStrictEqual([])
    },
  )
})

describe('attachMusicalTyping: bend on 1 and 2 (#163)', () => {
  it('1 held bends fully down and its release springs back to centre', () => {
    const { sent, down, up } = setup()
    const event = down('Digit1', { key: '1' })
    expect(event.defaultPrevented).toBe(true)
    expect(sent).toStrictEqual([bend(-1)])
    up('Digit1', { key: '1' })
    expect(sent).toStrictEqual([bend(-1), bend(0)])
  })

  it('2 held bends fully up', () => {
    const { sent, down, up } = setup()
    down('Digit2', { key: '2' })
    up('Digit2', { key: '2' })
    expect(sent).toStrictEqual([bend(1), bend(0)])
  })

  it('with both held the last pressed wins; letting it go returns to the other', () => {
    const { sent, down, up } = setup()
    down('Digit1')
    down('Digit2')
    up('Digit2')
    up('Digit1')
    expect(sent).toStrictEqual([bend(-1), bend(1), bend(-1), bend(0)])
  })

  it('letting go of the earlier key while the later is held changes nothing', () => {
    const { sent, down, up } = setup()
    down('Digit1')
    down('Digit2')
    up('Digit1')
    expect(sent).toStrictEqual([bend(-1), bend(1)])
    up('Digit2')
    expect(sent).toStrictEqual([bend(-1), bend(1), bend(0)])
  })

  it('a bend key repeating sends nothing more', () => {
    const { sent, down } = setup()
    down('Digit2')
    const repeat = down('Digit2', { repeat: true })
    expect(repeat.defaultPrevented).toBe(true)
    expect(sent).toStrictEqual([bend(1)])
  })

  it.each(['Digit1', 'Digit2', 'Digit3', 'Digit5', 'Digit8'])(
    'Shift+%s is a chord pad: no bend, no mod',
    (code) => {
      const { sent, down, up } = setup()
      down(code, { shiftKey: true, key: '!' })
      up(code, { shiftKey: true, key: '!' })
      expect(sent.some((cmd) => cmd.op === 'bend' || cmd.op === 'mod')).toBe(false)
      expect(sent.map((cmd) => cmd.op)).toStrictEqual(['pad', 'pad'])
    },
  )

  it('a bend key’s release is honoured with Shift down and in a text field', () => {
    const { sent, down, up } = setup()
    down('Digit1')
    up('Digit1', { shiftKey: true, key: '!' })
    down('Digit2')
    up('Digit2', { target: element('TEXTAREA') })
    expect(sent).toStrictEqual([bend(-1), bend(0), bend(1), bend(0)])
  })

  it('types into a text field, never bending', () => {
    const { sent, down } = setup()
    const event = down('Digit1', { key: '1', target: element('INPUT', { type: 'search' }) })
    expect(event.defaultPrevented).toBe(false)
    expect(sent).toStrictEqual([])
  })

  it.each([
    ['blur', (t: ReturnType<typeof setup>) => t.fire('blur')],
    [
      'the page hidden',
      (t: ReturnType<typeof setup>) => {
        t.state.hidden = true
        t.fire('visibilitychange')
      },
    ],
    ['⌘ down', (t: ReturnType<typeof setup>) => t.down('MetaLeft', { key: 'Meta', metaKey: true })],
    ['detach', (t: ReturnType<typeof setup>) => t.detach()],
  ])('%s centres a bend typing put on, and leaves the mod wheel', (_name, release) => {
    const t = setup()
    t.down('Digit5')
    t.down('Digit1')
    release(t)
    expect(t.sent).toStrictEqual([mod(0.4), bend(-1), RELEASE_ALL, bend(0)])
    // The keys' own keyups come later: the bend is already centre, nothing more is sent.
    t.up('Digit1')
    t.up('Digit5')
    expect(t.sent).toStrictEqual([mod(0.4), bend(-1), RELEASE_ALL, bend(0)])
  })

  it('a release with no bend key down sends no bend (a MIDI wheel keeps its place)', () => {
    const { sent, down, up, fire } = setup()
    down('Digit2')
    up('Digit2')
    fire('blur')
    expect(sent).toStrictEqual([bend(1), bend(0), RELEASE_ALL])
  })

  it('a fresh press of a bend key whose keyup was lost bends again, as the last pressed', () => {
    const { sent, down, up } = setup()
    down('Digit1')
    down('Digit2')
    // Digit1's keyup never came; it goes down again.
    down('Digit1')
    expect(sent).toStrictEqual([bend(-1), bend(1), bend(-1)])
    up('Digit1')
    expect(sent).toStrictEqual([bend(-1), bend(1), bend(-1), bend(1)])
    up('Digit2')
    expect(sent.at(-1)).toStrictEqual(bend(0))
  })

  it('a held key’s repeats never type into a text field focus moved to; a fresh press there types', () => {
    const { sent, down } = setup()
    down('Digit2', { key: '2' })
    down('KeyA')
    const field = element('INPUT', { type: 'text' })
    expect(down('Digit2', { key: '2', repeat: true, target: field }).defaultPrevented).toBe(true)
    expect(down('KeyA', { repeat: true, target: field }).defaultPrevented).toBe(true)
    expect(down('Digit5', { key: '5', target: field }).defaultPrevented).toBe(false)
    expect(down('Digit5', { key: '5', repeat: true, target: field }).defaultPrevented).toBe(false)
    expect(sent).toStrictEqual([bend(1), on(60)])
  })

  it('MIDI’s waiting wheel values go out before each bend and mod typing sends: the last mover wins', () => {
    const { sent, flushedAt, down, up, fire } = setup()
    down('Digit5')
    down('Digit1')
    up('Digit1')
    down('Digit2')
    fire('blur')
    expect(sent).toStrictEqual([mod(0.4), bend(-1), bend(0), bend(1), RELEASE_ALL, bend(0)])
    // Flushed with nothing of typing's sent yet past each of its wheel sends.
    expect(flushedAt).toStrictEqual([0, 1, 2, 3, 5])
  })
})

describe('attachMusicalTyping: mod wheel on 3 to 8 (#163)', () => {
  it('3 to 8 set the mod wheel to 0, 0.2, 0.4, 0.6, 0.8 and 1; their keyups send nothing', () => {
    const { sent, down, up } = setup()
    for (const digit of [3, 4, 5, 6, 7, 8]) {
      const event = down(`Digit${digit}`, { key: String(digit) })
      expect(event.defaultPrevented).toBe(true)
      up(`Digit${digit}`, { key: String(digit) })
    }
    expect(sent).toStrictEqual([mod(0), mod(0.2), mod(0.4), mod(0.6), mod(0.8), mod(1)])
  })

  it('a mod key repeating sends nothing more', () => {
    const { sent, down } = setup()
    down('Digit8')
    down('Digit8', { repeat: true })
    expect(sent).toStrictEqual([mod(1)])
  })

  it('9 and 0 do nothing', () => {
    const { sent, down } = setup()
    expect(down('Digit9', { key: '9' }).defaultPrevented).toBe(false)
    down('Digit0', { key: '0' })
    expect(sent).toStrictEqual([])
  })

  it('Ctrl or Option with a digit does nothing', () => {
    const { sent, down } = setup()
    down('Digit4', { ctrlKey: true })
    down('Digit1', { altKey: true })
    expect(sent).toStrictEqual([])
  })
})

const padOn = (degree: number, octave = 4, velocity = 100) => ({
  op: 'pad',
  degree,
  on: true,
  octave,
  velocity,
  source: 'typing',
})
const padOff = (degree: number) => ({ op: 'pad', degree, on: false, source: 'typing' })
const SHIFT = { shiftKey: true, key: '!' }

describe('attachMusicalTyping: chord pads on Shift + 1 to 8 (#164)', () => {
  it('Shift+1 to 8 press pads 1 to 8 in the typing octave, and the key-up lets go; the page never sees them', () => {
    const { sent, down, up } = setup()
    const events = [1, 2, 3, 4, 5, 6, 7, 8].map((digit) => down(`Digit${digit}`, SHIFT))
    for (const digit of [1, 2, 3, 4, 5, 6, 7, 8]) up(`Digit${digit}`, SHIFT)
    expect(sent).toStrictEqual([
      ...[1, 2, 3, 4, 5, 6, 7, 8].map((degree) => padOn(degree)),
      ...[1, 2, 3, 4, 5, 6, 7, 8].map((degree) => padOff(degree)),
    ])
    expect(events.every((event) => event.defaultPrevented)).toBe(true)
  })

  it('plays at the typing velocity, in the octave the A key plays now', () => {
    const { sent, state, down } = setup(2)
    state.velocity = 60
    down('Digit3', SHIFT)
    expect(sent).toStrictEqual([padOn(3, 2, 60)])
  })

  it('Shift let go first: the digit’s key-up still lets go of the pad, and is never a bend key’s', () => {
    const { sent, down, up } = setup()
    down('Digit1', SHIFT)
    up('Digit1', { key: '1' })
    expect(sent).toStrictEqual([padOn(1), padOff(1)])
  })

  it('the release names only the degree: an octave moved while it is held does not change what it lets go', () => {
    const { sent, down, up } = setup()
    down('Digit5', SHIFT)
    down('KeyX')
    up('KeyX')
    up('Digit5', SHIFT)
    expect(sent).toStrictEqual([padOn(5), padOff(5)])
  })

  it('ignores key repeat, with Shift down or let go, and keeps the repeats from the page', () => {
    const { sent, down } = setup()
    down('Digit2', SHIFT)
    const repeats = [
      down('Digit2', { ...SHIFT, repeat: true }),
      down('Digit2', { key: '2', repeat: true }),
    ]
    expect(sent).toStrictEqual([padOn(2)])
    expect(repeats.every((event) => event.defaultPrevented)).toBe(true)
  })

  it('a pad pressed again without its key-up lets go of its old press first', () => {
    const { sent, down } = setup()
    down('Digit4', SHIFT)
    down('Digit4', SHIFT)
    expect(sent).toStrictEqual([padOn(4), padOff(4), padOn(4)])
  })

  it.each([
    ['Ctrl', { ctrlKey: true }],
    ['Option', { altKey: true }],
  ])('%s+Shift+1 is no pad', (_name, init) => {
    const { sent, down, up } = setup()
    down('Digit1', { ...SHIFT, ...init })
    up('Digit1', { ...SHIFT, ...init })
    expect(sent).toStrictEqual([])
  })

  it('⌘ down releases a held pad with the rest of typing', () => {
    const { sent, down, up } = setup()
    down('Digit1', SHIFT)
    down('MetaLeft', { key: 'Meta', metaKey: true, shiftKey: true })
    up('Digit1', SHIFT)
    expect(sent).toStrictEqual([padOn(1), RELEASE_ALL])
  })

  it('Shift+9 and Shift+0 are no pads', () => {
    const { sent, down } = setup()
    down('Digit9', { shiftKey: true, key: '(' })
    down('Digit0', { shiftKey: true, key: ')' })
    expect(sent).toStrictEqual([])
  })

  it('types into a text field or a typing zone, but a held pad’s key-up there still lets go', () => {
    const { sent, down, up } = setup()
    const typed = [
      down('Digit1', { ...SHIFT, target: element('INPUT', { type: 'text' }) }),
      down('Digit2', { ...SHIFT, target: element('DIV', { zone: true }) }),
    ]
    expect(typed.some((event) => event.defaultPrevented)).toBe(false)
    expect(sent).toStrictEqual([])
    down('Digit3', SHIFT)
    up('Digit3', { ...SHIFT, target: element('TEXTAREA') })
    expect(sent).toStrictEqual([padOn(3), padOff(3)])
  })

  it('plays with focus on a select, the key kept from its type-ahead', () => {
    const { sent, down } = setup()
    const event = down('Digit8', { shiftKey: true, key: '*', target: element('SELECT') })
    expect(event.defaultPrevented).toBe(true)
    expect(sent).toStrictEqual([padOn(8)])
  })

  it.each([
    ['blur', (t: ReturnType<typeof setup>) => t.fire('blur')],
    [
      'the page hidden',
      (t: ReturnType<typeof setup>) => {
        t.state.hidden = true
        t.fire('visibilitychange')
      },
    ],
    ['detach', (t: ReturnType<typeof setup>) => t.detach()],
  ])(
    '%s releases a held pad (releaseSource), and its later key-up sends nothing',
    (_name, release) => {
      const t = setup()
      t.down('Digit6', SHIFT)
      release(t)
      t.up('Digit6', SHIFT)
      expect(t.sent).toStrictEqual([padOn(6), RELEASE_ALL])
    },
  )

  it('a pad sustains under Tab’s pedal: both are the typing source’s', () => {
    const { sent, down, up } = setup()
    down('Tab', { key: 'Tab' })
    down('Digit1', SHIFT)
    up('Digit1', SHIFT)
    up('Tab', { key: 'Tab' })
    expect(sent).toStrictEqual([PEDAL_DOWN, padOn(1), padOff(1), PEDAL_UP])
  })

  it('lights nothing itself: the strip lights a pad’s notes from main’s voices', () => {
    const { lit, down, up } = setup()
    down('Digit1', SHIFT)
    up('Digit1', SHIFT)
    expect(lit).toStrictEqual([])
  })

  it('a pad and a played key are held apart', () => {
    const { sent, down, up } = setup()
    down('Digit1', SHIFT)
    down('KeyA', { shiftKey: true })
    up('Digit1', SHIFT)
    up('KeyA')
    expect(sent).toStrictEqual([padOn(1), on(60), padOff(1), off(60)])
  })
})

const BACKSLASH = { key: '\\' }
const BACKQUOTE = { key: '`' }

describe('attachMusicalTyping: Hold on backslash (#165)', () => {
  it('backslash toggles Hold, and the page never sees it; its key-up does nothing', () => {
    const { hold, sent, down, up } = setup()
    const first = down('Backslash', BACKSLASH)
    up('Backslash', BACKSLASH)
    expect(hold.getState()).toBe(true)
    expect(first.defaultPrevented).toBe(true)
    down('Backslash', BACKSLASH)
    up('Backslash', BACKSLASH)
    expect(hold.getState()).toBe(false)
    expect(sent).toStrictEqual([])
  })

  it('ignores key repeat: a held backslash toggles once, its repeats kept from the page', () => {
    const { hold, down } = setup()
    down('Backslash', BACKSLASH)
    const repeat = down('Backslash', { ...BACKSLASH, repeat: true })
    expect(hold.getState()).toBe(true)
    expect(repeat.defaultPrevented).toBe(true)
  })

  it.each([
    ['Shift', { shiftKey: true, key: '|' }],
    ['Ctrl', { ctrlKey: true }],
    ['Option', { altKey: true, key: '«' }],
    ['⌘', { metaKey: true }],
  ])('%s+backslash leaves Hold', (_name, init) => {
    const { hold, down } = setup()
    down('Backslash', { ...BACKSLASH, ...init })
    expect(hold.getState()).toBe(false)
  })

  it('only Backslash toggles it: IntlBackslash does not', () => {
    const { hold, down } = setup()
    down('IntlBackslash', { key: '§' })
    expect(hold.getState()).toBe(false)
  })

  it('types into a text field or a typing zone, leaving Hold', () => {
    const { hold, down } = setup()
    const typed = [
      down('Backslash', { ...BACKSLASH, target: element('INPUT', { type: 'text' }) }),
      down('Backslash', { ...BACKSLASH, target: element('DIV', { zone: true }) }),
    ]
    expect(hold.getState()).toBe(false)
    expect(typed.some((event) => event.defaultPrevented)).toBe(false)
  })

  it('toggles with focus on a select, the key kept from its type-ahead', () => {
    const { hold, down } = setup()
    const event = down('Backslash', { ...BACKSLASH, target: element('SELECT') })
    expect(hold.getState()).toBe(true)
    expect(event.defaultPrevented).toBe(true)
  })

  it('in Hold a key’s press starts its note and its key-up sends nothing; the strip shows it kept', () => {
    const { sent, down, up, litNow, holdingNow } = setup()
    down('Backslash', BACKSLASH)
    const press = down('KeyA')
    up('KeyA')
    expect(press.defaultPrevented).toBe(true)
    expect(sent).toStrictEqual([on(60)])
    expect(holdingNow()).toStrictEqual([60])
    expect(litNow()).toStrictEqual([])
  })

  it('a second press of the key releases its note and starts nothing', () => {
    const { sent, down, up, holdingNow } = setup()
    down('Backslash', BACKSLASH)
    down('KeyA')
    up('KeyA')
    down('KeyA')
    up('KeyA')
    expect(sent).toStrictEqual([on(60), off(60)])
    expect(holdingNow()).toStrictEqual([])
  })

  it('a chord stays with every key up, and a second press ends that one note only', () => {
    const { sent, down, up, holdingNow } = setup()
    down('Backslash', BACKSLASH)
    for (const code of ['KeyA', 'KeyD', 'KeyG']) {
      down(code)
      up(code)
    }
    expect(holdingNow()).toStrictEqual([60, 64, 67])
    down('KeyD')
    up('KeyD')
    expect(sent).toStrictEqual([on(60), on(64), on(67), off(64)])
    expect(holdingNow()).toStrictEqual([60, 67])
  })

  it('identity is the key: after an octave change the same key ends the note its own press started, and starts nothing', () => {
    const { sent, down, up, holdingNow } = setup()
    down('Backslash', BACKSLASH)
    down('KeyA')
    up('KeyA')
    down('KeyX')
    up('KeyX')
    down('KeyA')
    up('KeyA')
    expect(sent).toStrictEqual([on(60), off(60)])
    expect(holdingNow()).toStrictEqual([])
  })

  it('another key at a kept note’s pitch never ends it: it keeps the pitch too, and only the last key to let go ends it', () => {
    const { sent, down, up, holdingNow } = setup()
    down('Backslash', BACKSLASH)
    // K at octave 4 is 72; A at octave 5 is 72 too.
    down('KeyK')
    up('KeyK')
    down('KeyX')
    up('KeyX')
    down('KeyA')
    up('KeyA')
    expect(sent).toStrictEqual([on(72), on(72)])
    expect(holdingNow()).toStrictEqual([72])
    // A's second press: K still keeps 72, so nothing ends.
    down('KeyA')
    up('KeyA')
    expect(sent).toStrictEqual([on(72), on(72)])
    expect(holdingNow()).toStrictEqual([72])
    // K's second press, at another octave now: it ends the 72 its own press started.
    down('KeyK')
    up('KeyK')
    expect(sent).toStrictEqual([on(72), on(72), off(72)])
    expect(holdingNow()).toStrictEqual([])
  })

  it('Hold going off ends a pitch two keys keep once', () => {
    const { hold, sent, down, up } = setup()
    hold.set(true)
    down('KeyK')
    up('KeyK')
    down('KeyX')
    up('KeyX')
    down('KeyA')
    up('KeyA')
    hold.set(false)
    expect(sent).toStrictEqual([on(72), on(72), off(72)])
  })

  it('the repeats of a key pressed in Hold send nothing and are kept from the page, even in a text field', () => {
    const { sent, down } = setup()
    down('Backslash', BACKSLASH)
    down('KeyA')
    const repeats = [
      down('KeyA', { repeat: true }),
      down('KeyA', { repeat: true, target: element('TEXTAREA') }),
    ]
    expect(sent).toStrictEqual([on(60)])
    expect(repeats.every((event) => event.defaultPrevented)).toBe(true)
  })

  it('keys already down when Hold goes on stay ordinary presses: their key-up releases them', () => {
    const { sent, down, up, holdingNow } = setup()
    down('KeyA')
    down('Backslash', BACKSLASH)
    up('KeyA')
    expect(sent).toStrictEqual([on(60), off(60)])
    expect(holdingNow()).toStrictEqual([])
  })

  it('an ordinary key’s key-up at a held note’s pitch never ends it', () => {
    const { sent, down, up, holdingNow } = setup()
    down('KeyA')
    down('Backslash', BACKSLASH)
    // K at octave 3 is 60, the note A still holds as an ordinary press.
    down('KeyZ')
    up('KeyZ')
    down('KeyK')
    up('KeyK')
    up('KeyA')
    expect(sent).toStrictEqual([on(60), on(60)])
    expect(holdingNow()).toStrictEqual([60])
  })

  it('Hold going off releases every held note and pad, and Hold off sends notes as before', () => {
    const { hold, sent, down, up, holdingNow } = setup()
    down('Backslash', BACKSLASH)
    down('KeyA')
    up('KeyA')
    down('KeyE')
    up('KeyE')
    down('Digit1', SHIFT)
    up('Digit1', SHIFT)
    down('Backslash', BACKSLASH)
    expect(hold.getState()).toBe(false)
    expect(sent).toStrictEqual([on(60), on(63), padOn(1), off(60), off(63), padOff(1)])
    expect(holdingNow()).toStrictEqual([])
    sent.length = 0
    down('KeyA')
    up('KeyA')
    expect(sent).toStrictEqual([on(60), off(60)])
  })

  it('Hold switched off from the strip’s tag releases the same way', () => {
    const { hold, sent, down, up, holdingNow } = setup()
    hold.set(true)
    down('KeyA')
    up('KeyA')
    down('Digit2', SHIFT)
    up('Digit2', SHIFT)
    hold.set(false)
    expect(sent).toStrictEqual([on(60), padOn(2), off(60), padOff(2)])
    expect(holdingNow()).toStrictEqual([])
  })

  it('a key pressed in Hold and still down when Hold goes off sends nothing on its key-up, nor after Hold comes back', () => {
    const { hold, sent, down, up } = setup()
    hold.set(true)
    down('KeyA')
    hold.set(false)
    hold.set(true)
    up('KeyA')
    expect(sent).toStrictEqual([on(60), off(60)])
  })

  it('Hold going off leaves a note an ordinary key still holds to that key’s key-up', () => {
    const { sent, down, up } = setup()
    down('KeyA')
    down('Backslash', BACKSLASH)
    down('KeyZ')
    up('KeyZ')
    down('KeyK')
    up('KeyK')
    down('Backslash', BACKSLASH)
    expect(sent).toStrictEqual([on(60), on(60)])
    up('KeyA')
    expect(sent).toStrictEqual([on(60), on(60), off(60)])
  })

  it('a chord pad toggles by degree: its key-up sends nothing, a second press lets go, an octave change between them too', () => {
    const { sent, down, up, holdingNow } = setup()
    down('Backslash', BACKSLASH)
    down('Digit1', SHIFT)
    up('Digit1', SHIFT)
    down('KeyX')
    up('KeyX')
    down('Digit1', SHIFT)
    up('Digit1', { key: '1' })
    expect(sent).toStrictEqual([padOn(1), padOff(1)])
    // The strip lights a pad’s notes from main’s voices, as without Hold.
    expect(holdingNow()).toStrictEqual([])
  })

  it('a pad’s repeats in Hold send nothing and are kept from the page', () => {
    const { sent, down } = setup()
    down('Backslash', BACKSLASH)
    down('Digit3', SHIFT)
    const repeat = down('Digit3', { key: '3', repeat: true })
    expect(sent).toStrictEqual([padOn(3)])
    expect(repeat.defaultPrevented).toBe(true)
  })

  it.each([
    ['blur', (t: ReturnType<typeof setup>) => t.fire('blur')],
    [
      'the page hidden',
      (t: ReturnType<typeof setup>) => {
        t.state.hidden = true
        t.fire('visibilitychange')
      },
    ],
    ['⌘ down', (t: ReturnType<typeof setup>) => t.down('MetaLeft', { key: 'Meta', metaKey: true })],
  ])(
    '%s releases what Hold keeps (releaseSource) and clears it; Hold itself stays on',
    (_name, release) => {
      const t = setup()
      t.down('Backslash', BACKSLASH)
      t.down('KeyA')
      t.up('KeyA')
      t.down('Digit5', SHIFT)
      t.up('Digit5', SHIFT)
      release(t)
      expect(t.hold.getState()).toBe(true)
      expect(t.holdingNow()).toStrictEqual([])
      // A press now starts its note again: nothing is left kept to end.
      t.state.hidden = false
      t.down('KeyA')
      t.down('Digit5', SHIFT)
      expect(t.sent).toStrictEqual([on(60), padOn(5), RELEASE_ALL, on(60), padOn(5)])
    },
  )

  it('a hold reset (Panic, SC stopping) releases what Hold keeps (releaseSource) and clears it; Hold stays on', () => {
    const resets = new Set<() => void>()
    const holdReset = {
      subscribe(listener: () => void) {
        resets.add(listener)
        return () => {
          resets.delete(listener)
        }
      },
    }
    const target = new EventTarget()
    const sent: EngineCommandInput[] = []
    const holding: (readonly number[])[] = []
    const hold = createStore(true)
    const detach = attachMusicalTyping(target, {
      send: (cmd) => sent.push(cmd),
      getOctave: () => 4,
      setOctave: () => {},
      isHidden: () => false,
      hold,
      holdReset,
      onHoldNotes: (notes) => holding.push(notes),
    })
    const press = (code: string, init?: KeyInit) => {
      target.dispatchEvent(keyEvent('keydown', code, init))
      target.dispatchEvent(keyEvent('keyup', code, init))
    }
    for (const code of ['KeyA', 'KeyD', 'KeyG']) press(code)
    press('Digit1', SHIFT)
    // Still down through the reset: a Hold press (KeyF) and Tab's pedal.
    target.dispatchEvent(keyEvent('keydown', 'KeyF'))
    target.dispatchEvent(keyEvent('keydown', 'Tab', { key: 'Tab' }))
    sent.length = 0
    for (const listener of resets) listener()
    // The one releaseSource clears main's key stack (mono and legato keep one), pads and pedals.
    expect(sent).toStrictEqual([RELEASE_ALL])
    expect(holding.at(-1)).toStrictEqual([])
    expect(hold.getState()).toBe(true)
    // The keys still down send nothing on their key-up.
    target.dispatchEvent(keyEvent('keyup', 'KeyF'))
    target.dispatchEvent(keyEvent('keyup', 'Tab', { key: 'Tab' }))
    expect(sent).toStrictEqual([RELEASE_ALL])
    // The next press starts its note and pad again: nothing is left kept to end.
    press('KeyA')
    press('Digit1', SHIFT)
    expect(sent).toStrictEqual([RELEASE_ALL, on(60), padOn(1)])
    // Hold off now ends only what was kept since.
    hold.set(false)
    expect(sent).toStrictEqual([RELEASE_ALL, on(60), padOn(1), off(60), padOff(1)])
    detach()
    expect(resets.size).toBe(0)
  })

  it('detach releases what Hold keeps and stops listening to the switch', () => {
    const t = setup()
    t.hold.set(true)
    t.down('KeyA')
    t.up('KeyA')
    t.detach()
    t.hold.set(false)
    expect(t.sent).toStrictEqual([on(60), RELEASE_ALL])
    expect(t.holdingNow()).toStrictEqual([])
  })

  it('a held note under Tab’s pedal: its second press releases it into the pedal, which keeps it until Tab comes up', () => {
    const { sent, down, up } = setup()
    down('Backslash', BACKSLASH)
    down('Tab', { key: 'Tab' })
    down('KeyA')
    up('KeyA')
    down('KeyA')
    up('KeyA')
    up('Tab', { key: 'Tab' })
    expect(sent).toStrictEqual([PEDAL_DOWN, on(60), off(60), PEDAL_UP])
  })

  it('plays at the typing velocity in Hold', () => {
    const { sent, state, down } = setup()
    state.velocity = 60
    down('Backslash', BACKSLASH)
    down('KeyA')
    expect(sent).toStrictEqual([{ ...on(60), velocity: 60 }])
  })
})

describe('attachMusicalTyping: tap tempo on backquote (#165)', () => {
  it('four presses reach the tap action four times, and the page never sees them', () => {
    const { taps, sent, down, up } = setup()
    const events = [1, 2, 3, 4].map(() => {
      const event = down('Backquote', BACKQUOTE)
      up('Backquote', BACKQUOTE)
      return event
    })
    expect(taps.count).toBe(4)
    expect(events.every((event) => event.defaultPrevented)).toBe(true)
    expect(sent).toStrictEqual([])
  })

  it('ignores key repeat: a held backquote is one tap', () => {
    const { taps, down } = setup()
    down('Backquote', BACKQUOTE)
    const repeat = down('Backquote', { ...BACKQUOTE, repeat: true })
    expect(taps.count).toBe(1)
    expect(repeat.defaultPrevented).toBe(true)
  })

  it.each([
    ['Shift', { shiftKey: true, key: '~' }],
    ['Ctrl', { ctrlKey: true }],
    ['Option', { altKey: true }],
    ['⌘', { metaKey: true }],
  ])('%s+backquote taps nothing', (_name, init) => {
    const { taps, down } = setup()
    down('Backquote', { ...BACKQUOTE, ...init })
    expect(taps.count).toBe(0)
  })

  it('types into a text field or a typing zone', () => {
    const { taps, down } = setup()
    const typed = [
      down('Backquote', { ...BACKQUOTE, target: element('TEXTAREA') }),
      down('Backquote', { ...BACKQUOTE, target: element('DIV', { zone: true }) }),
    ]
    expect(taps.count).toBe(0)
    expect(typed.some((event) => event.defaultPrevented)).toBe(false)
  })

  it('taps with focus on a select, the key kept from its type-ahead', () => {
    const { taps, down } = setup()
    const event = down('Backquote', { ...BACKQUOTE, target: element('SELECT') })
    expect(taps.count).toBe(1)
    expect(event.defaultPrevented).toBe(true)
  })

  it('Shift+backquote on a select is still kept from its type-ahead', () => {
    const { down } = setup()
    const event = down('Backquote', { shiftKey: true, key: '~', target: element('SELECT') })
    expect(event.defaultPrevented).toBe(true)
  })
})

describe('attachMusicalTyping: typing layouts (#166)', () => {
  it('plays the layout read at each key: Wicki-Hayden S is D4 and W is G4; fourths S is C♯4', () => {
    const { sent, state, down, up } = setup()
    state.layout = 'wicki'
    down('KeyS')
    up('KeyS')
    down('KeyW')
    up('KeyW')
    state.layout = 'fourths'
    down('KeyS')
    up('KeyS')
    expect(sent).toStrictEqual([on(62), off(62), on(67), off(67), on(61), off(61)])
  })

  it('the Q row’s new keys play in a grid layout and are kept from the page, Piano’s Q plays nothing', () => {
    const { sent, state, down } = setup()
    expect(down('KeyQ').defaultPrevented).toBe(false)
    state.layout = 'wicki'
    const events = ['KeyQ', 'KeyR', 'KeyI', 'Quote', 'BracketLeft', 'BracketRight'].map((code) =>
      down(code),
    )
    expect(events.every((event) => event.defaultPrevented)).toBe(true)
    expect(sent).toStrictEqual([on(65), on(71), on(79), on(80), on(85), on(87)])
  })

  it('in fourths Z / X still move the octave, and a key off the two rows plays nothing', () => {
    const { sent, state, down, up } = setup()
    state.layout = 'fourths'
    down('KeyZ')
    expect(state.octave).toBe(3)
    down('KeyA')
    up('KeyA')
    down('KeyX')
    down('KeyB')
    expect(sent).toStrictEqual([on(48), off(48)])
  })

  it('two keys on one note (fourths H and Q are F4): both light it, each sends its own note-on, and it ends with the last key up', () => {
    const { sent, state, down, up, litNow } = setup()
    state.layout = 'fourths'
    down('KeyH')
    down('KeyQ')
    expect(litNow()).toStrictEqual([65])
    up('KeyH')
    expect(litNow()).toStrictEqual([65])
    expect(sent).toStrictEqual([on(65), on(65)])
    up('KeyQ')
    expect(litNow()).toStrictEqual([])
    expect(sent).toStrictEqual([on(65), on(65), off(65)])
  })

  it('either key of a shared note plays it alone, and a layout change while a key is down still ends that key’s note', () => {
    const { sent, state, down, up } = setup()
    state.layout = 'fourths'
    down('KeyQ')
    up('KeyQ')
    down('KeyS')
    state.layout = 'wicki'
    up('KeyS')
    expect(sent).toStrictEqual([on(65), off(65), on(61), off(61)])
  })

  it('in Hold, a second key on the same note never ends the first’s (identity is the key)', () => {
    const { sent, state, hold, down, up, holdingNow } = setup()
    state.layout = 'fourths'
    hold.set(true)
    down('KeyH')
    up('KeyH')
    down('KeyQ')
    up('KeyQ')
    expect(holdingNow()).toStrictEqual([65])
    down('KeyH')
    up('KeyH')
    expect(sent).toStrictEqual([on(65), on(65)])
    down('KeyQ')
    up('KeyQ')
    expect(sent).toStrictEqual([on(65), on(65), off(65)])
    expect(holdingNow()).toStrictEqual([])
  })

  it('in Hold, a key past note 127 after an octave step still ends the note it kept', () => {
    const { sent, state, hold, down, up, holdingNow } = setup()
    state.layout = 'wicki'
    state.octave = 7
    hold.set(true)
    down('BracketRight')
    up('BracketRight')
    expect(holdingNow()).toStrictEqual([123])
    down('KeyX')
    expect(state.octave).toBe(8)
    const event = down('BracketRight')
    up('BracketRight')
    expect(event.defaultPrevented).toBe(true)
    expect(sent).toStrictEqual([on(123), off(123)])
    expect(holdingNow()).toStrictEqual([])
  })

  it('in Hold, a key the new layout does not play still ends the note it kept', () => {
    const { sent, state, hold, down, up, holdingNow } = setup()
    state.layout = 'fourths'
    hold.set(true)
    down('KeyQ')
    up('KeyQ')
    state.layout = 'piano'
    down('KeyQ')
    up('KeyQ')
    expect(sent).toStrictEqual([on(65), off(65)])
    expect(holdingNow()).toStrictEqual([])
  })

  it('a key whose keyup was lost, pressed again where the layout plays nothing, ends its note', () => {
    const { sent, state, down, up, litNow } = setup()
    state.layout = 'fourths'
    down('KeyQ')
    state.layout = 'piano'
    down('KeyQ')
    expect(sent).toStrictEqual([on(65), off(65)])
    expect(litNow()).toStrictEqual([])
    up('KeyQ')
    expect(sent).toStrictEqual([on(65), off(65)])
  })

  it('a key that plays nothing and holds nothing is left to the page', () => {
    const { sent, down } = setup()
    expect(down('KeyQ').defaultPrevented).toBe(false)
    expect(sent).toStrictEqual([])
  })

  it('a focused select never gets the new playing keys for its type-ahead: they play instead', () => {
    const { sent, state, down } = setup()
    state.layout = 'wicki'
    const select = element('SELECT')
    const keys: [string, string][] = [
      ['Quote', "'"],
      ['BracketLeft', '['],
      ['BracketRight', ']'],
      ['KeyQ', 'q'],
      ['KeyR', 'r'],
      ['KeyI', 'i'],
    ]
    const events = keys.map(([code, key]) => down(code, { key, target: select }))
    expect(events.every((event) => event.defaultPrevented)).toBe(true)
    expect(sent).toHaveLength(6)
  })

  it('without a layout getter, typing plays Piano', () => {
    const target = new EventTarget()
    const sent: EngineCommandInput[] = []
    const detach = attachMusicalTyping(target, {
      send: (cmd) => sent.push(cmd),
      getOctave: () => 4,
      setOctave: () => {},
      isHidden: () => false,
    })
    target.dispatchEvent(keyEvent('keydown', 'KeyW'))
    target.dispatchEvent(keyEvent('keydown', 'KeyQ'))
    expect(sent).toStrictEqual([on(61)])
    detach()
  })
})
