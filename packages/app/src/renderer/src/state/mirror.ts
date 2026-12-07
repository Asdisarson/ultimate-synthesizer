/**
 * The stores main's mirror lands in, and the routing between them:
 *   instrument  app state, rack, voices, status (the reducer in instrument.ts)
 *   meter       the 20 Hz meter frames — their own store, so a frame re-renders
 *               the meter bars and nothing else (the knob tree never hears of it)
 *   scope       the display slot's frames (≤ 30 Hz, only while it watches): read
 *               outside React by its canvas, so a frame re-renders nothing
 *   clock       the clock (#55): tempo, source, lock, transport, the last beat —
 *               an event every beat, kept off the instrument store
 *   clockOut    main's grid for MIDI clock out (#134), on this page's time base: what the
 *               renderer's pump paces its pulses on, kept off the instrument store
 *   log         the post window's last LOG_LINES lines, oldest dropped first
 *   errors      how many error lines were posted since the window loaded (the
 *               Code button's unread badge counts from it; the snapshot's are
 *               already seen) — kept apart from the ring, which drops lines
 *               and is replaced whole by a snapshot
 */
import type { MeterFrame, ScopeFrame } from '@usyn/sc-core'
import type { ClockOutGrid, ClockState } from '@usyn/sc-core/engines'
import { SNAPSHOT_POST_LINES } from '../../../shared/ipc-contract.js'
import { isErrorLine } from '../post-log.js'
import {
  applyEvent,
  applySnapshot,
  INITIAL_INSTRUMENT_STATE,
  type InstrumentState,
} from './instrument.js'
import { createStore, type Store } from './store.js'
import type { SyncTarget } from './sync.js'

/** The post window's ring: as many lines as a snapshot carries. */
export const LOG_LINES = SNAPSHOT_POST_LINES

export interface MirrorStores {
  readonly instrument: Store<InstrumentState>
  readonly meter: Store<MeterFrame | null>
  readonly scope: Store<ScopeFrame | null>
  /** Null until the snapshot is in. */
  readonly clock: Store<ClockState | null>
  /** Null until main sends one (it does once this page has handshaken, with a MIDI output chosen). */
  readonly clockOut: Store<ClockOutGrid | null>
  readonly log: Store<readonly string[]>
  readonly errors: Store<number>
}

export function createMirrorStores(): MirrorStores {
  return {
    instrument: createStore(INITIAL_INSTRUMENT_STATE),
    meter: createStore<MeterFrame | null>(null),
    scope: createStore<ScopeFrame | null>(null),
    clock: createStore<ClockState | null>(null),
    clockOut: createStore<ClockOutGrid | null>(null),
    log: createStore<readonly string[]>([]),
    errors: createStore(0),
  }
}

/** Where `syncWithMain` puts the snapshot and each event. */
export function storesTarget(stores: MirrorStores): SyncTarget {
  return {
    snapshot(snapshot) {
      stores.instrument.update((state) => applySnapshot(state, snapshot))
      stores.log.set(snapshot.postLog.slice(-LOG_LINES))
      stores.clock.set(snapshot.clock)
      // The errors store is left be: the snapshot's error lines were posted
      // before this window loaded, so they count as seen — a reload must not
      // badge them again. (The sync applies one snapshot, before any event.)
      if (!snapshot.state.booted) {
        stores.meter.set(null)
        stores.scope.set(null)
      }
    },
    event(event) {
      switch (event.kind) {
        case 'meter':
          stores.meter.set(event.meter)
          return
        case 'scope':
          stores.scope.set(event.frame)
          return
        case 'clock':
          stores.clock.set(event.clock)
          return
        case 'clockOut':
          stores.clockOut.set(event.grid)
          return
        case 'post':
          stores.log.update((lines) => [...lines.slice(1 - LOG_LINES), event.line])
          if (isErrorLine(event.line)) stores.errors.update((count) => count + 1)
          return
        default:
          stores.instrument.update((state) => applyEvent(state, event))
          // A stopped server sends no more frames: don't leave the last one up.
          if (event.kind === 'state' && !event.state.booted) {
            stores.meter.set(null)
            stores.scope.set(null)
          }
      }
    },
  }
}
