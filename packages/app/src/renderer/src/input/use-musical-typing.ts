/**
 * Musical typing (D3): the computer keyboard plays the active engine. One set
 * of window listeners turns key events into engine commands on the `typing`
 * source — the same `sc:engine` channel MIDI and the MCP use.
 *
 * Stuck-note safety (D13): a key's keyup is always honoured, wherever focus is
 * and whatever modifier is down; and every typing note is released at once
 * when keyups can no longer be trusted to arrive — ⌘ goes down (macOS drops
 * the keyups of keys let go while ⌘ is held), the window loses focus, the page
 * is hidden, or the listeners are detached.
 *
 * Tab held is the typing source's sustain pedal outside a text field (#162);
 * Option+Tab and Option+Shift+Tab move focus instead, in Tab's old order. The
 * same releases lift the pedal: the rack's `releaseSource` lifts the source's
 * pedal with its notes, and Tab's keyup is honoured like any key's.
 *
 * Logic's layout (#163), outside a text field and with no Shift down: C / V step
 * the typing velocity, 1 / 2 held bend fully down and up with a spring return, 3
 * to 8 set the mod wheel. Bend and mod are the rack's one wheel value a MIDI
 * wheel also moves: the last mover wins. The same releases centre a bend these
 * keys put on; the mod wheel stays where it is.
 *
 * Shift + 1 to 8 are the chord pads (#164), outside a text field: a `pad` press
 * at the typing octave and velocity, which the rack voices from its own scale
 * and chord settings, and a release by degree alone, so the key-up lets go of
 * what the press started (Shift let go first or not). A pad is a typing-source
 * key like any other: Tab's pedal holds it, the same releases end it, and the
 * strip lights its notes from main's voices.
 */
import type { EngineCommandInput } from '@usyn/sc-core/engines'
import { useEffect, useLayoutEffect, useRef } from 'react'
import { TYPING_VELOCITY_DEFAULT } from '../../../shared/ipc-contract.js'
import { moveFocus } from '../lib/focus-order.js'
import { usyn } from '../usyn-client.js'
import { HeldNotes } from './held-notes.js'
import {
  bendKeyValue,
  modKeyValue,
  octaveStep,
  padDegree,
  qwertyNote,
  stepOctave,
  stepVelocity,
  velocityStep,
} from './qwerty.js'

/** The voice manager's owner for every musical-typing note. */
export const TYPING_SOURCE = 'typing'

/** Opt-out marker: keys pressed inside an element carrying it type, not play. */
export const TYPING_ZONE_SELECTOR = '[data-typing-zone]'

/** Inputs that take no text: letters never type into them, so keys keep playing. */
const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
])

/** The KeyboardEvent fields the handlers read. */
interface KeyFields {
  readonly code: string
  readonly key: string
  readonly repeat: boolean
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly altKey: boolean
  readonly shiftKey?: boolean
}

/** Duck-typed so the predicate runs on DOM elements and on test stand-ins alike. */
interface FocusedElement {
  readonly tagName?: string
  readonly type?: string
  readonly isContentEditable?: boolean
  closest?(selector: string): unknown
}

/**
 * Where letters are text, not notes: text fields (a textarea, a text-like
 * input, contenteditable) and anything inside `[data-typing-zone]`. A select,
 * the fader and buttons are not — keys keep playing there. A playing key is
 * kept from the focused control (preventDefault); for a select, so is every
 * other printable key (see `isSelectTypeAhead`).
 */
export function isTypingZone(target: unknown): boolean {
  if (typeof target !== 'object' || target === null) return false
  const element = target as FocusedElement
  if (typeof element.closest === 'function' && element.closest(TYPING_ZONE_SELECTOR)) return true
  if (element.isContentEditable === true) return true
  const tag = element.tagName?.toUpperCase()
  if (tag === 'TEXTAREA') return true
  if (tag === 'INPUT') return !NON_TEXT_INPUT_TYPES.has((element.type || 'text').toLowerCase())
  return false
}

/**
 * A key a focused select would use for its type-ahead: a printable character
 * (`key` is one character — Shift and Option variants included) other than
 * Space, with no ⌘/Ctrl down. Chromium's select jumps to the first option
 * starting with it and fires `change` — on the preset select that is a real
 * preset load (or Init) that replaces the patch, from a key that plays no note
 * (I, B, M, Q, R, N, 9, 0, Shift+C…). So musical typing swallows those while a
 * select has focus. What a keyboard user needs to drive a select they tabbed
 * to stays theirs: arrows, Home/End, Enter, Space and Escape (Space is the
 * only one-character `key` among them, and it is excluded; Tab is the pedal
 * and Option+Tab moves focus, #162) — and focus
 * leaves the preset select after a pick anyway (PresetBar blurs it).
 */
function isSelectTypeAhead(event: KeyFields, target: unknown): boolean {
  if (event.metaKey || event.ctrlKey) return false
  if (event.key.length !== 1 || event.key === ' ') return false
  if (typeof target !== 'object' || target === null) return false
  return (target as FocusedElement).tagName?.toUpperCase() === 'SELECT'
}

function isMetaKey(event: KeyFields): boolean {
  return (
    event.metaKey || event.key === 'Meta' || event.code === 'MetaLeft' || event.code === 'MetaRight'
  )
}

export interface MusicalTypingOptions {
  /** Send one engine command. Fire-and-forget: the sender reports a failure. */
  readonly send: (cmd: EngineCommandInput) => void
  /** The typing octave now (the A key plays its C; C4 = MIDI 60). */
  readonly getOctave: () => number
  /** Z / X moved the octave (already clamped). */
  readonly setOctave: (octave: number) => void
  /** The velocity typed notes play at now (#163); without it, the ladder's default. */
  readonly getVelocity?: () => number
  /** C / V moved the velocity (already a rung of the ladder). Without it the keys change nothing. */
  readonly setVelocity?: (velocity: number) => void
  /**
   * Called before each bend or mod these keys send: MIDI's wheel values wait for the next frame,
   * so it sends them first — or an older MIDI move would land after the key's and win.
   */
  readonly beforeWheel?: () => void
  /** Whether the page is hidden now (`document.visibilityState === 'hidden'`). */
  readonly isHidden: () => boolean
  /**
   * The notes typing holds changed (pitch order): the keyboard strip lights
   * them at once, SC up or not (#28). Every release path reports here too —
   * a lit key with no note behind it is a stuck note on screen. A chord pad's
   * notes are not here: the rack builds them, so they light from main's voices.
   */
  readonly onHeld?: (notes: readonly number[]) => void
  /**
   * Option+Tab: focus the next control (the previous when `backward`), going
   * on from `from` when focus is on no control: the element that last lost
   * focus or was last pressed (null before either). Without it the page keeps the key.
   */
  readonly moveFocus?: (backward: boolean, from: unknown) => void
}

/**
 * Listen for musical typing on `target` (the window: key events, its blur,
 * and the document's `visibilitychange`, which bubbles to it). Returns
 * `detach`, which removes every listener and releases every typing note — so
 * React StrictMode's mount → unmount → mount leaves exactly one set.
 */
export function attachMusicalTyping(target: EventTarget, opts: MusicalTypingOptions): () => void {
  const held = new HeldNotes()

  // Tell the strip only when the held set really changed.
  let reported = ''
  const reportHeld = () => {
    if (!opts.onHeld) return
    const notes = held.notes()
    const key = notes.join(',')
    if (key === reported) return
    reported = key
    opts.onHeld(notes)
  }

  // Tab's pedal: whether this tracker put it down and has not lifted it yet.
  let pedalDown = false
  // Whether the Tab press now down began as Option+Tab: all of it is a focus move, Option let go or not.
  let optionTabPress = false
  const velocityNow = () => opts.getVelocity?.() ?? TYPING_VELOCITY_DEFAULT
  // The bend keys down, in press order: the last one bends. Empty means typing holds no bend,
  // so a stray keyup or a release never moves a wheel a MIDI controller has taken since.
  let bendKeys: string[] = []
  // The chord pads down (#164): key code → its degree, which its key-up lets go of.
  const pads = new Map<string, number>()

  // Where Option+Tab goes on from when focus is on no control (focus dropped to the page): the
  // element that last took or lost focus (taking counts too: focus can drop to the page with no
  // focusout), or the last one pressed — the focus events a press causes do not override the
  // press, as Chromium's Tab starts from where the click landed.
  let focusStart: unknown = null
  let pointerPressed = false
  const onFocusChange = (event: Event) => {
    if (!pointerPressed) focusStart = event.target
  }
  const onPointerDown = (event: Event) => {
    pointerPressed = true
    focusStart = event.target
  }
  const onPointerUp = () => {
    pointerPressed = false
  }

  const sendWheel = (cmd: { op: 'bend' | 'mod'; value: number }) => {
    opts.beforeWheel?.()
    opts.send(cmd)
  }

  // One command for every held note, even ones this tracker lost track of; it lifts the pedal too.
  const releaseAll = () => {
    held.clear()
    pads.clear()
    pedalDown = false
    optionTabPress = false
    pointerPressed = false
    opts.send({ op: 'releaseSource', source: TYPING_SOURCE })
    if (bendKeys.length > 0) {
      bendKeys = []
      sendWheel({ op: 'bend', value: 0 })
    }
    reportHeld()
  }

  /**
   * C / V, 1 to 8 (no Shift): handled here, true. False for any other key, so it goes on
   * to the note keys. A repeat is kept from the page but does nothing.
   */
  const onControlKey = (event: Event, key: KeyFields): boolean => {
    if (key.shiftKey) return false
    const step = velocityStep(key.code)
    const bendTo = bendKeyValue(key.code)
    const modTo = modKeyValue(key.code)
    if (step === 0 && bendTo === null && modTo === null) return false
    event.preventDefault()
    if (key.repeat) return true
    if (step !== 0) {
      const velocity = stepVelocity(velocityNow(), step)
      if (velocity !== velocityNow()) opts.setVelocity?.(velocity)
    } else if (bendTo !== null) {
      // A fresh press of a key still listed lost its keyup: it is the last pressed now.
      bendKeys = bendKeys.filter((code) => code !== key.code)
      bendKeys.push(key.code)
      sendWheel({ op: 'bend', value: bendTo })
    } else if (modTo !== null) {
      sendWheel({ op: 'mod', value: modTo })
    }
    return true
  }

  /** Shift + 1 to 8: a chord pad, handled here (true). A repeat is kept from the page but does nothing. */
  const onPadKey = (event: Event, key: KeyFields): boolean => {
    if (!key.shiftKey) return false
    const degree = padDegree(key.code)
    if (degree === null) return false
    event.preventDefault()
    if (key.repeat) return true
    // A fresh press of a pad still held lost its keyup: let go of the old press first.
    if (pads.has(key.code)) opts.send({ op: 'pad', degree, on: false, source: TYPING_SOURCE })
    pads.set(key.code, degree)
    opts.send({
      op: 'pad',
      degree,
      on: true,
      octave: opts.getOctave(),
      velocity: velocityNow(),
      source: TYPING_SOURCE,
    })
    return true
  }

  /** A bend key let go: back to the one still held, else centre — unless another key was bending. */
  const onBendKeyUp = (code: string) => {
    const at = bendKeys.indexOf(code)
    if (at === -1) return
    const wasBending = at === bendKeys.length - 1
    bendKeys.splice(at, 1)
    if (!wasBending) return
    const still = bendKeys.at(-1)
    sendWheel({ op: 'bend', value: still === undefined ? 0 : (bendKeyValue(still) ?? 0) })
  }

  /** Tab down: Option+Tab moves focus, plain (or Shift) Tab outside a text field is the pedal. */
  const onTabDown = (event: Event, key: KeyFields) => {
    // The Option+Tab press repeating, whatever else is down: Option let go mid-press, its repeats
    // come without altKey, and in the text field focus landed on the page's own Tab would move
    // focus on. It steps on only while Option is still down.
    if (optionTabPress && key.repeat) {
      event.preventDefault()
      if (key.altKey && !key.ctrlKey) opts.moveFocus?.(key.shiftKey === true, focusStart)
      return
    }
    optionTabPress = false
    if (key.ctrlKey) return
    // The pedal's own Tab repeating: Option touched while it is held must not spin focus.
    if (pedalDown && key.repeat) {
      event.preventDefault()
      return
    }
    if (key.altKey) {
      // Anywhere, a text field included: it is how focus leaves one now. Repeats step on, as Tab did.
      if (!opts.moveFocus) return
      event.preventDefault()
      optionTabPress = true
      opts.moveFocus(key.shiftKey === true, focusStart)
      return
    }
    if (isTypingZone(event.target)) return
    // The page's own Tab would move focus: outside a text field it never runs.
    event.preventDefault()
    if (key.repeat || pedalDown) return
    pedalDown = true
    opts.send({ op: 'sustain', on: true, source: TYPING_SOURCE })
  }

  const onKeyDown = (event: Event) => {
    const key = event as Event & KeyFields
    if (isMetaKey(key)) {
      releaseAll()
      return
    }
    if (key.code === 'Tab') {
      onTabDown(event, key)
      return
    }
    // Checked before the Option early-out: Option+letter types a character too.
    const selectTypeAhead = isSelectTypeAhead(key, event.target)
    if (key.ctrlKey || key.altKey) {
      if (selectTypeAhead) event.preventDefault()
      return
    }
    // A key held while focus moved into a text field repeats there: kept out, it is still playing.
    if (key.repeat && (bendKeys.includes(key.code) || held.has(key.code) || pads.has(key.code))) {
      event.preventDefault()
      return
    }
    if (isTypingZone(event.target)) return
    if (onPadKey(event, key)) return
    if (onControlKey(event, key)) return
    const step = octaveStep(key.code)
    const note = qwertyNote(key.code, opts.getOctave())
    if (step === 0 && note === null) {
      if (selectTypeAhead) event.preventDefault()
      return
    }
    // Ours, repeat or not: a focused control must not act on it too.
    event.preventDefault()
    if (key.repeat) return
    if (step !== 0) {
      const octave = stepOctave(opts.getOctave(), step)
      if (octave !== opts.getOctave()) opts.setOctave(octave)
      return
    }
    if (note === null) return
    for (const stale of held.press(key.code, note)) {
      opts.send({ op: 'noteOff', note: stale, source: TYPING_SOURCE })
    }
    opts.send({ op: 'noteOn', note, velocity: velocityNow(), source: TYPING_SOURCE })
    reportHeld()
  }

  // Always honoured — in a text field, with a modifier down — or the note sticks.
  const onKeyUp = (event: Event) => {
    const { code } = event as Event & KeyFields
    if (code === 'Tab') optionTabPress = false
    if (code === 'Tab' && pedalDown) {
      pedalDown = false
      opts.send({ op: 'sustain', on: false, source: TYPING_SOURCE })
    }
    onBendKeyUp(code)
    const degree = pads.get(code)
    if (degree !== undefined) {
      pads.delete(code)
      opts.send({ op: 'pad', degree, on: false, source: TYPING_SOURCE })
    }
    const note = held.release(code)
    if (note !== null) opts.send({ op: 'noteOff', note, source: TYPING_SOURCE })
    reportHeld()
  }

  const onVisibilityChange = () => {
    if (opts.isHidden()) releaseAll()
  }

  target.addEventListener('keydown', onKeyDown)
  target.addEventListener('keyup', onKeyUp)
  target.addEventListener('blur', releaseAll)
  target.addEventListener('visibilitychange', onVisibilityChange)
  // Capture: a control that stops a press's propagation still moves the starting point.
  target.addEventListener('focusin', onFocusChange, true)
  target.addEventListener('focusout', onFocusChange, true)
  target.addEventListener('pointerdown', onPointerDown, true)
  target.addEventListener('pointerup', onPointerUp, true)
  target.addEventListener('pointercancel', onPointerUp, true)
  return () => {
    target.removeEventListener('keydown', onKeyDown)
    target.removeEventListener('keyup', onKeyUp)
    target.removeEventListener('blur', releaseAll)
    target.removeEventListener('visibilitychange', onVisibilityChange)
    target.removeEventListener('focusin', onFocusChange, true)
    target.removeEventListener('focusout', onFocusChange, true)
    target.removeEventListener('pointerdown', onPointerDown, true)
    target.removeEventListener('pointerup', onPointerUp, true)
    target.removeEventListener('pointercancel', onPointerUp, true)
    releaseAll()
  }
}

function sendToMain(cmd: EngineCommandInput): void {
  usyn.engine(cmd).catch((err: unknown) => {
    const reason = err instanceof Error ? err.message : String(err)
    console.error(`[usyn] musical typing: ${cmd.op} failed: ${reason}`)
  })
}

/**
 * Musical typing for the app's lifetime, on the window. `getOctave` reads the
 * typing octave the app shows (the keyboard strip's) from its store, at the
 * moment of each key — so a second Z in the same frame steps from the first's
 * octave, and a change the store refuses (settings not loaded yet) plays on in
 * the octave it kept. Z / X call `onOctave`; each change to the held notes
 * calls `onHeld` (the notes the keyboard strip lights before main reports a voice).
 * `getVelocity` and `onVelocity` do the same for C / V's velocity (#163), and
 * `beforeWheel` sends MIDI's waiting wheel values before a bend or mod key's.
 */
export function useMusicalTyping(
  getOctave: () => number,
  onOctave: (octave: number) => void,
  onHeld: (notes: readonly number[]) => void,
  getVelocity: () => number,
  onVelocity: (velocity: number) => void,
  beforeWheel: () => void,
): void {
  const latest = useRef({ getOctave, onOctave, onHeld, getVelocity, onVelocity, beforeWheel })
  useLayoutEffect(() => {
    latest.current = { getOctave, onOctave, onHeld, getVelocity, onVelocity, beforeWheel }
  })
  useEffect(
    () =>
      attachMusicalTyping(window, {
        send: sendToMain,
        getOctave: () => latest.current.getOctave(),
        setOctave: (next) => latest.current.onOctave(next),
        getVelocity: () => latest.current.getVelocity(),
        setVelocity: (next) => latest.current.onVelocity(next),
        beforeWheel: () => latest.current.beforeWheel(),
        isHidden: () => document.visibilityState === 'hidden',
        onHeld: (notes) => latest.current.onHeld(notes),
        moveFocus: (backward, from) => {
          moveFocus(document, backward, from)
        },
      }),
    [],
  )
}
