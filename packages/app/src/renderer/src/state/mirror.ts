/**
 * The stores main's mirror lands in, and the routing between them:
 *   instrument  app state, rack, voices, status (the reducer in instrument.ts)
 *   meter       the 20 Hz meter frames — their own store, so a frame re-renders
 *               the meter bars and nothing else (the knob tree never hears of it)
 *   log         the post window's last LOG_LINES lines, oldest dropped first
 */
import type { MeterFrame } from '@usyn/sc-core'
import { SNAPSHOT_POST_LINES } from '../../../shared/ipc-contract.js'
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
  readonly log: Store<readonly string[]>
}

export function createMirrorStores(): MirrorStores {
  return {
    instrument: createStore(INITIAL_INSTRUMENT_STATE),
    meter: createStore<MeterFrame | null>(null),
    log: createStore<readonly string[]>([]),
  }
}

/** Where `syncWithMain` puts the snapshot and each event. */
export function storesTarget(stores: MirrorStores): SyncTarget {
  return {
    snapshot(snapshot) {
      stores.instrument.update((state) => applySnapshot(state, snapshot))
      stores.log.set(snapshot.postLog.slice(-LOG_LINES))
      if (!snapshot.state.booted) stores.meter.set(null)
    },
    event(event) {
      switch (event.kind) {
        case 'meter':
          stores.meter.set(event.meter)
          return
        case 'post':
          stores.log.update((lines) => [...lines.slice(1 - LOG_LINES), event.line])
          return
        default:
          stores.instrument.update((state) => applyEvent(state, event))
          // A stopped server sends no more frames: don't leave the last one up.
          if (event.kind === 'state' && !event.state.booted) stores.meter.set(null)
      }
    },
  }
}
