/**
 * The arp pattern (#135, decision 74.11): a row of up to sixteen cells that
 * cycles under the arp's steps. Each cell plays, rests or ties, and can be
 * accented. It is part of `ArpSettings` (`arp.ts`), so it travels in the
 * preset's performance block. Pure and browser-safe (zod only); the runtime
 * that plays it is `sc-core/src/perform/arp.ts`.
 *
 * The row only decides what sounds: the arp's note index moves on at every
 * step, so a rest or a tie uses up the note it replaces. Step `n` since the
 * arp started plays cell `n mod length`; the row is not locked to the bar.
 * No row (the default, stored as no field at all) plays every step.
 *
 * A tie does not start a note: what the step before it started keeps sounding
 * through the tied step. An accent lifts the velocity of what its step starts
 * by `ARP_ACCENT_LIFT`; on a rest or a tie it has nothing to lift.
 */
import { z } from 'zod'
import { bool, oneOf, record } from '../tolerant.js'

export const ARP_CELL_KINDS = ['play', 'rest', 'tie'] as const
export type ArpCellKind = (typeof ARP_CELL_KINDS)[number]

export interface ArpCell {
  readonly kind: ArpCellKind
  readonly accent: boolean
}

/** The row, first cell first. */
export type ArpPattern = readonly ArpCell[]

export const ARP_PATTERN_MAX = 16
/** What an accent adds to a step's velocity (1-127), before the clamp to 127. */
export const ARP_ACCENT_LIFT = 24

/** What every step is when there is no row. */
export const ARP_PLAY_CELL: ArpCell = { kind: 'play', accent: false }

export const arpCellSchema = z
  .object({
    kind: z.enum(ARP_CELL_KINDS),
    accent: z.boolean().default(false),
  })
  .strict()

/**
 * A whole row as a caller sends it: an empty one clears the row. Read-only,
 * as `ArpPattern` is: a row is replaced whole, never edited in place.
 */
export const arpPatternSchema = z.array(arpCellSchema).max(ARP_PATTERN_MAX).readonly()

/** The cell step `index` (0, 1, 2… since the arp started) falls on. */
export function arpCellAt(pattern: ArpPattern | undefined, index: number): ArpCell {
  if (!pattern || pattern.length === 0) return ARP_PLAY_CELL
  return pattern[index % pattern.length] ?? ARP_PLAY_CELL
}

/** `velocity` (1-127) under an accent. */
export function arpAccentVelocity(velocity: number): number {
  return Math.min(127, velocity + ARP_ACCENT_LIFT)
}

/**
 * A row from what a file holds: not an array, or an empty one, is no row. A
 * cell falls back on its own (a bad kind plays, a bad accent is none), so the
 * cells after it keep their place; cells past the sixteenth are dropped.
 */
export function normalizeArpPattern(raw: unknown): ArpPattern | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  return raw.slice(0, ARP_PATTERN_MAX).map((entry) => {
    const cell = record(entry)
    return {
      kind: oneOf(cell.kind, ARP_CELL_KINDS, ARP_PLAY_CELL.kind),
      accent: bool(cell.accent, ARP_PLAY_CELL.accent),
    }
  })
}
