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
 */
import type { EngineCommandInput } from '@usyn/sc-core/engines'
import { useEffect, useLayoutEffect, useRef } from 'react'
import { usyn } from '../usyn-client.js'
import { HeldNotes } from './held-notes.js'
import { octaveStep, QWERTY_VELOCITY, qwertyNote, stepOctave } from './qwerty.js'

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
 * (I, B, C, M, Q, R, V, N, digits…). So musical typing swallows those while a
 * select has focus. What a keyboard user needs to drive a select they tabbed
 * to stays theirs: arrows, Home/End, Enter, Space, Tab and Escape (Space is
 * the only one-character `key` among them, and it is excluded) — and focus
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
  /** Whether the page is hidden now (`document.visibilityState === 'hidden'`). */
  readonly isHidden: () => boolean
  /**
   * The notes typing holds changed (pitch order): the keyboard strip lights
   * them at once, SC up or not (#28). Every release path reports here too —
   * a lit key with no note behind it is a stuck note on screen.
   */
  readonly onHeld?: (notes: readonly number[]) => void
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

  // One command for every held note, even ones this tracker lost track of.
  const releaseAll = () => {
    held.clear()
    opts.send({ op: 'releaseSource', source: TYPING_SOURCE })
    reportHeld()
  }

  const onKeyDown = (event: Event) => {
    const key = event as Event & KeyFields
    if (isMetaKey(key)) {
      releaseAll()
      return
    }
    // Checked before the Option early-out: Option+letter types a character too.
    const selectTypeAhead = isSelectTypeAhead(key, event.target)
    if (key.ctrlKey || key.altKey) {
      if (selectTypeAhead) event.preventDefault()
      return
    }
    if (isTypingZone(event.target)) return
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
    opts.send({ op: 'noteOn', note, velocity: QWERTY_VELOCITY, source: TYPING_SOURCE })
    reportHeld()
  }

  // Always honoured — in a text field, with a modifier down — or the note sticks.
  const onKeyUp = (event: Event) => {
    const note = held.release((event as Event & KeyFields).code)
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
  return () => {
    target.removeEventListener('keydown', onKeyDown)
    target.removeEventListener('keyup', onKeyUp)
    target.removeEventListener('blur', releaseAll)
    target.removeEventListener('visibilitychange', onVisibilityChange)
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
 */
export function useMusicalTyping(
  getOctave: () => number,
  onOctave: (octave: number) => void,
  onHeld: (notes: readonly number[]) => void,
): void {
  const latest = useRef({ getOctave, onOctave, onHeld })
  useLayoutEffect(() => {
    latest.current = { getOctave, onOctave, onHeld }
  })
  useEffect(
    () =>
      attachMusicalTyping(window, {
        send: sendToMain,
        getOctave: () => latest.current.getOctave(),
        setOctave: (next) => latest.current.onOctave(next),
        isHidden: () => document.visibilityState === 'hidden',
        onHeld: (notes) => latest.current.onHeld(notes),
      }),
    [],
  )
}
