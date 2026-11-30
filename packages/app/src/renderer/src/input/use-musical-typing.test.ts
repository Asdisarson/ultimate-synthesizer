import type { EngineCommandInput } from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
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
  const state = { octave: startOctave, hidden: false }
  /** Every held-note set the strip was told about, in order. */
  const lit: (readonly number[])[] = []
  /** Every Option+Tab step asked for: true for backward. */
  const focusMoves: boolean[] = []
  /** The starting point each Option+Tab step was given. */
  const focusStarts: unknown[] = []
  const attach = () =>
    attachMusicalTyping(target, {
      send: (cmd) => sent.push(cmd),
      onHeld: (notes) => lit.push(notes),
      getOctave: () => state.octave,
      setOctave: (octave) => {
        state.octave = octave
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
  return {
    target,
    sent,
    state,
    lit,
    litNow,
    focusMoves,
    focusStarts,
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
    ['KeyC', 'c'],
    ['KeyM', 'm'],
    ['KeyQ', 'q'],
    ['KeyR', 'r'],
    ['KeyV', 'v'],
    ['KeyN', 'n'],
    ['KeyI', 'I'],
    ['Digit1', '1'],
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
