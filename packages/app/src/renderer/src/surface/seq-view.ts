import { ENGINE_IDS, type EngineId, getEngine } from '@usyn/sc-core/engines'
import type { SeqParams } from '@usyn/sc-core/protocol'

/**
 * The transport row's words and requests (#138): the sequencer state a surface
 * hears (`SeqSurfaceState`: the transport, the live and queued slot, the mutes
 * and each slot's summary, nothing else) turned into what the row shows, and
 * each touch turned into the one `seq` request it sends. Pure: the component
 * only draws these and sends them. Every request names the transport or the
 * mutes and nothing else, the only parts a surface may make (`SEQ_PART_ROLES`).
 */

/** The part of the sequencer's snapshot the row reads; a surface's has no more. */
export interface SeqView {
  readonly playing: boolean
  readonly countingIn: boolean
  readonly current: number
  readonly queued: number | null
  readonly mutes: Readonly<Record<EngineId, boolean>>
  readonly slots: readonly { readonly empty: boolean; readonly bars: number }[]
}

export type PlayState = 'stopped' | 'counting' | 'playing'

/** The play control's state: a count-in shows on it, not as a state of its own. */
export function playState(seq: SeqView): PlayState {
  if (!seq.playing) return 'stopped'
  return seq.countingIn ? 'counting' : 'playing'
}

export const PLAY_LABELS: Readonly<Record<PlayState, string>> = {
  stopped: 'Play',
  counting: 'Count-in',
  playing: 'Playing',
}

/** What a press on Play sends: it starts; while playing it does nothing new (Stop is its own control). */
export const PLAY_REQUEST: SeqParams = { transport: { play: true } }
export const STOP_REQUEST: SeqParams = { transport: { stop: true } }

export interface SlotView {
  /** 0-15, what the request carries. */
  readonly slot: number
  /** 1-16, what the finger reads. */
  readonly label: string
  readonly live: boolean
  readonly queued: boolean
  readonly empty: boolean
  readonly bars: number
  /** For a screen reader. */
  readonly name: string
}

export function slotViews(seq: SeqView): readonly SlotView[] {
  return seq.slots.map((summary, slot) => {
    const live = slot === seq.current
    const queued = slot === seq.queued
    const parts = [`Pattern ${slot + 1}`]
    if (live) parts.push('live')
    if (queued) parts.push('queued')
    if (summary.empty) parts.push('empty')
    else parts.push(summary.bars === 1 ? '1 bar' : `${summary.bars} bars`)
    return {
      slot,
      label: String(slot + 1),
      live,
      queued,
      empty: summary.empty,
      bars: summary.bars,
      name: parts.join(', '),
    }
  })
}

/**
 * What a tap on a slot sends: the queued slot again cancels the queue; any other
 * slot is queued while the transport plays and chosen at once while it is
 * stopped (both are `queue`: the sequencer decides which).
 */
export function slotRequest(seq: SeqView, slot: number): SeqParams {
  return { transport: { queue: slot === seq.queued ? null : slot } }
}

/** The bank pill's value: the live slot, and the queued one after an arrow. */
export function bankSummary(seq: SeqView): string {
  const live = String(seq.current + 1)
  return seq.queued === null ? live : `${live} → ${seq.queued + 1}`
}

export interface MuteView {
  readonly engine: EngineId
  readonly label: string
  readonly muted: boolean
  readonly name: string
}

/** The eleven tracks in catalog order. */
export function muteViews(seq: SeqView): readonly MuteView[] {
  return ENGINE_IDS.map((engine) => {
    const label = getEngine(engine).label
    const muted = seq.mutes[engine] === true
    return {
      engine,
      label,
      muted,
      name: `${label} steps ${muted ? 'muted' : 'playing'}`,
    }
  })
}

/** A tap on a track toggles it. */
export function muteRequest(seq: SeqView, engine: EngineId): SeqParams {
  return { mutes: { [engine]: seq.mutes[engine] !== true } }
}

/** The mutes pill's value: how many tracks' steps are muted. */
export function mutesSummary(seq: SeqView): string {
  const count = ENGINE_IDS.filter((engine) => seq.mutes[engine] === true).length
  return count === 0 ? 'none' : `${count} muted`
}
