/**
 * Hold's window-side pieces (#165), apart from app-stores so they test without `usyn`: the
 * reset that tells musical typing main ended what Hold kept, and backquote's tap guard.
 */
import type { ClockState } from '@usyn/sc-core/engines'
import type { InstrumentState } from './instrument.js'
import type { Store } from './store.js'

/**
 * A signal for musical typing to release what Hold keeps (Panic, SC stopping): its one
 * `releaseSource` clears main's mono/legato key stack, which a CmdPeriod and `/n_end` leave,
 * and the window's kept notes. Without it the strip shows ghost keys, the next press of one
 * ends a note that is gone, and in mono or legato a later key-up returns to a kept note.
 */
export interface HoldReset {
  /** Returns the unsubscribe. */
  subscribe(listener: () => void): () => void
}

export function createHoldReset(): HoldReset & { fire(): void } {
  const listeners = new Set<() => void>()
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    fire() {
      for (const listener of [...listeners]) listener()
    },
  }
}

/**
 * Calls `onEnd` each time SC goes from booted to stopped (a quit, a crash, a reboot's first
 * half): every voice ended with it. The transition only, never "not booted": with SC off,
 * Hold still keeps notes on the strip. Returns the unsubscribe.
 */
export function onSessionEnd(
  instrument: Pick<Store<InstrumentState>, 'getState' | 'subscribe'>,
  onEnd: () => void,
): () => void {
  let booted = instrument.getState().app.booted
  return instrument.subscribe(() => {
    const now = instrument.getState().app.booted
    const ended = booted && !now
    booted = now
    if (ended) onEnd()
  })
}

/**
 * One tap of tap tempo, as the Tap button does: nothing under MIDI clock (the button is
 * disabled then; the external clock sets the tempo). `clock` is the clock's own state when
 * main has sent it, else the app state's.
 */
export function tapUnlessMidiClock(
  clock: ClockState | null,
  instrument: InstrumentState,
  tap: () => void,
): void {
  const source = clock?.source ?? instrument.app.clock.source
  if (source !== 'midi') tap()
}
