/**
 * Playable on-screen keys (#167): a primary-button press (mouse or pen) on a
 * key of the keyboard strip plays it as a live note on the `mouse` source,
 * through the same `noteOn` as typing and MIDI, so transpose, scale lock,
 * chord, arp and voice mode apply. How low on the key the press lands is its
 * velocity (`pressVelocity`). Dragging onto another key is a glissando: the new
 * note starts before the old one ends, so a mono or legato voice mode slides
 * with the preset's glide; dragging off the keys ends the note, and coming
 * back starts one.
 *
 * Stuck-note safety: the strip's key bed captures the pointer, so the
 * pointer-up ends the note wherever it lands; a cancel, a lost capture, a
 * window blur, a hidden page and an unmount end it too — the last three with
 * the source's `releaseSource` as a backstop, as typing's releases do. `mouse`
 * has no pedal of its own and Hold never keeps its notes.
 *
 * A press never moves focus, selects text or starts a native drag: musical
 * typing owns the keyboard, and the keys are not tab stops.
 */
import type { EngineCommandInput } from '@usyn/sc-core/engines'
import { type RefObject, useEffect } from 'react'
import { pressVelocity } from '../lib/keyboard.js'
import { usyn } from '../usyn-client.js'

/** The voice manager's owner for every note played on the strip's keys. */
export const MOUSE_SOURCE = 'mouse'

/** The key under the pointer and the velocity its height plays at; null off the keys. */
export interface KeyHit {
  readonly note: number
  readonly velocity: number
}

export type MouseKeysEvent =
  | {
      readonly type: 'down'
      readonly pointerId: number
      readonly button: number
      readonly pointerType: string
      readonly key: KeyHit | null
    }
  | {
      readonly type: 'move'
      readonly pointerId: number
      /** PointerEvent.buttons: bit 0 is the primary button. */
      readonly buttons: number
      readonly key: KeyHit | null
    }
  | { readonly type: 'up' | 'cancel' | 'lost'; readonly pointerId: number }
  | { readonly type: 'blur' | 'hidden' | 'unmount' }

/** The pointer playing and the note it sounds (null while dragged off the keys); null when none. */
export type MouseKeysState = { readonly pointerId: number; readonly note: number | null } | null

/** Nothing pressed. */
export const IDLE: MouseKeysState = null

/** Mouse and pen play; touch does not (no touch screen on a Mac, and the iPad is the surface's). */
const PLAYING_POINTERS = new Set(['mouse', 'pen'])

const noteOn = (key: KeyHit): EngineCommandInput => ({
  op: 'noteOn',
  note: key.note,
  velocity: key.velocity,
  source: MOUSE_SOURCE,
})
const noteOff = (note: number): EngineCommandInput => ({
  op: 'noteOff',
  note,
  source: MOUSE_SOURCE,
})

/** One step of the press, drag and release: the next state and the commands to send, in order. */
export function reduceMouseKeys(
  state: MouseKeysState,
  event: MouseKeysEvent,
): { state: MouseKeysState; commands: EngineCommandInput[] } {
  const none = { state, commands: [] }
  switch (event.type) {
    case 'down': {
      // A down from the pointer that plays means its button came up unseen (a mouse is
      // always one pointer): end the stale note first, then take this as any press.
      if (state !== null && event.pointerId === state.pointerId) {
        const ended = end(state)
        const next = reduceMouseKeys(ended.state, event)
        return { state: next.state, commands: [...ended.commands, ...next.commands] }
      }
      // One pointer plays at a time; any other button keeps its own default.
      if (state !== null || event.button !== 0 || !PLAYING_POINTERS.has(event.pointerType)) {
        return none
      }
      return {
        state: { pointerId: event.pointerId, note: event.key?.note ?? null },
        commands: event.key ? [noteOn(event.key)] : [],
      }
    }
    case 'move': {
      if (state === null || event.pointerId !== state.pointerId) return none
      // The primary button is up: a pointer-up that never reached us.
      if ((event.buttons & 1) === 0) return end(state)
      const next = event.key?.note ?? null
      if (next === state.note) return none
      // New before old: a key stays down across the step, so legato glides.
      const commands: EngineCommandInput[] = []
      if (event.key) commands.push(noteOn(event.key))
      if (state.note !== null) commands.push(noteOff(state.note))
      return { state: { pointerId: state.pointerId, note: next }, commands }
    }
    case 'up':
    case 'cancel':
    case 'lost':
      // A lost capture follows every pointer-up: by then it is idle and sends nothing.
      if (state === null || event.pointerId !== state.pointerId) return none
      return end(state)
    case 'blur':
    case 'hidden':
    case 'unmount': {
      // Pointer events can no longer be trusted to arrive: release the whole source too.
      const { commands } = state === null ? { commands: [] } : end(state)
      return { state: IDLE, commands: [...commands, { op: 'releaseSource', source: MOUSE_SOURCE }] }
    }
  }
}

function end(state: NonNullable<MouseKeysState>) {
  return { state: IDLE, commands: state.note === null ? [] : [noteOff(state.note)] }
}

export interface MouseKeys {
  /** Apply one event; true when it was taken (a press the keys play, or one that changed something). */
  handle(event: MouseKeysEvent): boolean
  /** Whether a pointer is playing now. */
  pressing(): boolean
}

/** The reducer with its state, sending each command and reporting the held note on each change. */
export function createMouseKeys(opts: {
  send: (cmd: EngineCommandInput) => void
  onHeld: (notes: readonly number[]) => void
}): MouseKeys {
  let state: MouseKeysState = IDLE
  let heldNote: number | null = null
  return {
    handle(event) {
      const step = reduceMouseKeys(state, event)
      const taken = step.state !== state || step.commands.length > 0
      state = step.state
      for (const cmd of step.commands) opts.send(cmd)
      const note = state?.note ?? null
      if (note !== heldNote) {
        heldNote = note
        opts.onHeld(note === null ? [] : [note])
      }
      return taken
    },
    pressing: () => state !== null,
  }
}

function sendToMain(cmd: EngineCommandInput): void {
  usyn.engine(cmd).catch((err: unknown) => {
    const reason = err instanceof Error ? err.message : String(err)
    console.error(`[usyn] mouse keys: ${cmd.op} failed: ${reason}`)
  })
}

/** The strip's key under a client point, within `bed`, and how hard a press there plays. */
function keyAt(bed: HTMLElement, x: number, y: number): KeyHit | null {
  // Black keys sit over the whites (z-index), so the topmost hit is the key the eye sees.
  const key = document.elementFromPoint(x, y)?.closest<HTMLElement>('.key[data-midi]')
  if (!key || !bed.contains(key)) return null
  const note = Number(key.dataset.midi)
  if (!Number.isInteger(note)) return null
  return { note, velocity: pressVelocity(y, key.getBoundingClientRect()) }
}

/**
 * Play the keys inside `bed` with the mouse until the returned detach, which ends a
 * note still playing; `onHeld` gets the note a press holds, so the strip lights it at
 * once, SC up or not.
 */
export function attachMouseKeys(
  el: HTMLElement,
  opts: {
    send: (cmd: EngineCommandInput) => void
    onHeld: (notes: readonly number[]) => void
  },
): () => void {
  const keys = createMouseKeys(opts)

  const onPointerDown = (event: PointerEvent) => {
    const { pointerId, button, pointerType } = event
    const key = keyAt(el, event.clientX, event.clientY)
    if (!keys.handle({ type: 'down', pointerId, button, pointerType, key })) return
    // No focus change, no text selection; the capture below is unaffected.
    event.preventDefault()
    try {
      el.setPointerCapture(pointerId)
    } catch {
      // The pointer is already gone: its pointer-up or cancel ends the note.
    }
  }
  const onPointerMove = (event: PointerEvent) => {
    if (!keys.pressing()) return
    // The browser sends about one move a frame; the samples it coalesced into it are
    // every point the pointer crossed, so a fast glissando skips no key.
    const coalesced = event.getCoalescedEvents?.() ?? []
    for (const sample of coalesced.length > 0 ? coalesced : [event]) {
      keys.handle({
        type: 'move',
        pointerId: sample.pointerId,
        buttons: sample.buttons,
        key: keyAt(el, sample.clientX, sample.clientY),
      })
    }
  }
  const onPointerUp = (event: PointerEvent) =>
    keys.handle({ type: 'up', pointerId: event.pointerId })
  const onPointerCancel = (event: PointerEvent) =>
    keys.handle({ type: 'cancel', pointerId: event.pointerId })
  const onLostCapture = (event: PointerEvent) =>
    keys.handle({ type: 'lost', pointerId: event.pointerId })
  // A backstop: a cancelled pointerdown should send no mousedown, but if one comes,
  // its default (a focus change) must not run either.
  const onMouseDown = (event: MouseEvent) => {
    if (event.button === 0) event.preventDefault()
  }
  const onDragStart = (event: Event) => event.preventDefault()
  const onBlur = () => keys.handle({ type: 'blur' })
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') keys.handle({ type: 'hidden' })
  }

  el.addEventListener('pointerdown', onPointerDown)
  el.addEventListener('pointermove', onPointerMove)
  el.addEventListener('pointerup', onPointerUp)
  el.addEventListener('pointercancel', onPointerCancel)
  el.addEventListener('lostpointercapture', onLostCapture)
  el.addEventListener('mousedown', onMouseDown)
  el.addEventListener('dragstart', onDragStart)
  window.addEventListener('blur', onBlur)
  document.addEventListener('visibilitychange', onVisibility)
  return () => {
    el.removeEventListener('pointerdown', onPointerDown)
    el.removeEventListener('pointermove', onPointerMove)
    el.removeEventListener('pointerup', onPointerUp)
    el.removeEventListener('pointercancel', onPointerCancel)
    el.removeEventListener('lostpointercapture', onLostCapture)
    el.removeEventListener('mousedown', onMouseDown)
    el.removeEventListener('dragstart', onDragStart)
    window.removeEventListener('blur', onBlur)
    document.removeEventListener('visibilitychange', onVisibility)
    keys.handle({ type: 'unmount' })
  }
}

/** `attachMouseKeys` on `bed` for as long as the component is mounted, sending to main. */
export function useMouseKeys(
  bed: RefObject<HTMLElement | null>,
  onHeld: (notes: readonly number[]) => void,
): void {
  useEffect(() => {
    const el = bed.current
    if (!el) return
    return attachMouseKeys(el, { send: sendToMain, onHeld })
  }, [bed, onHeld])
}
