/**
 * The window's stores — one of each, for the app's lifetime — and the hooks
 * components read them with. `startStores()` runs once, before the first
 * render (main.tsx): StrictMode's double mount must not subscribe twice.
 *
 *   instrument  main's mirror: app state, rack, voices, status (+ local edits)
 *   meter       20 Hz meter frames, isolated from everything else
 *   log         the post window's 1000-line ring
 *   input       how the window plays: the typing octave (app settings)
 *   typingHeld  the notes musical typing holds now (the strip lights them at once)
 *   layout      what the user's keyboard layout types on each typing key (strip labels)
 */
import type { MeterFrame } from '@usyn/sc-core'
import { type KeyboardLayout, readLayout } from '../input/keyboard-layout.js'
import { usyn } from '../usyn-client.js'
import {
  createInputActions,
  INITIAL_INPUT_STATE,
  type InputState,
  selectTypingOctave,
} from './input.js'
import type { InstrumentState } from './instrument.js'
import { createMirrorStores, storesTarget } from './mirror.js'
import { createParamEditor } from './param-editor.js'
import { shareEqual } from './share.js'
import { createStore, useStore } from './store.js'
import { syncWithMain } from './sync.js'

export const mirror = createMirrorStores()
export const inputStore = createStore<InputState>(INITIAL_INPUT_STATE)
export const inputActions = createInputActions(inputStore, usyn)

/**
 * The notes musical typing holds, in pitch order: the strip lights them the
 * moment a key goes down — before main reports the voice, and with SC off,
 * when the rack plays nothing (#28).
 */
export const typingHeldStore = createStore<readonly number[]>([])
export const showTypingHeld = (notes: readonly number[]): void => typingHeldStore.set(notes)

/** Null until the Keyboard API answers, and if it never does: the strip shows US labels. */
export const layoutStore = createStore<KeyboardLayout | null>(null)

/** Read the keyboard layout again; an unchanged one keeps its reference. */
async function loadLayout(): Promise<void> {
  // Chromium's Keyboard API; TypeScript's DOM lib doesn't declare it.
  const layout = await readLayout((navigator as { keyboard?: unknown }).keyboard)
  // A failed read keeps the last layout read: the user's keyboard did not change.
  if (layout) layoutStore.set(shareEqual(layoutStore.getState(), layout))
}

/** Knob edits: shown at once, sent to main at most once per frame (the engine panel's controls). */
export const paramEditor = createParamEditor(mirror.instrument, (cmd) => usyn.engine(cmd))

/** The typing octave now, read outside React (musical typing's key handlers). */
export const readTypingOctave = (): number => selectTypingOctave(inputStore.getState())

export function useInstrument<T>(selector: (state: InstrumentState) => T): T {
  return useStore(mirror.instrument, selector)
}

export function useInput<T>(selector: (state: InputState) => T): T {
  return useStore(inputStore, selector)
}

const itself = <T>(value: T): T => value

export function useMeterFrame(): MeterFrame | null {
  return useStore(mirror.meter, itself)
}

export function useLogLines(): readonly string[] {
  return useStore(mirror.log, itself)
}

/** How many error lines the window has seen in the post log (the Code button's badge). */
export function useErrorCount(): number {
  return useStore(mirror.errors, itself)
}

/** Mirror main into the stores and read the settings — once, before the first render. */
export function startStores(): void {
  syncWithMain(usyn, storesTarget(mirror), (err) => {
    console.error(`[usyn] could not read the instrument's state from main: ${errorText(err)}`)
  })
  inputActions.load().catch((err: unknown) => {
    console.error(`[usyn] could not read the settings: ${errorText(err)}`)
  })
  // The layout can change while the window is in the background (an input-source
  // switch): read it again each time the window comes back.
  void loadLayout()
  window.addEventListener('focus', () => void loadLayout())
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
