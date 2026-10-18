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
  const attach = () =>
    attachMusicalTyping(target, {
      send: (cmd) => sent.push(cmd),
      onHeld: (notes) => lit.push(notes),
      getOctave: () => state.octave,
      setOctave: (octave) => {
        state.octave = octave
      },
      isHidden: () => state.hidden,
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
  return { target, sent, state, lit, litNow, attach, detach, down, up, fire }
}

const on = (note: number) => ({ op: 'noteOn', note, velocity: 100, source: 'typing' })
const off = (note: number) => ({ op: 'noteOff', note, source: 'typing' })
const RELEASE_ALL = { op: 'releaseSource', source: 'typing' }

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
    const events = ['Tab', 'Escape', 'KeyQ', 'Space', 'Enter'].flatMap((code) => [
      down(code),
      up(code),
    ])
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

  it('a focused select keeps its keyboard use: arrows, Enter, Space, Tab, Escape, Home/End reach it', () => {
    const { sent, down } = setup()
    const keys: [string, string][] = [
      ['ArrowDown', 'ArrowDown'],
      ['ArrowUp', 'ArrowUp'],
      ['Enter', 'Enter'],
      ['Space', ' '],
      ['Tab', 'Tab'],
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
