/**
 * The arp's step generator and settings (#47, #56): which note(s) step `index`
 * of the arp plays over the held set. Pure and browser-safe (zod only); the
 * runtime that steps it on the clock is `sc-core/src/perform/arp.ts`.
 *
 * The held set is what the earlier stages made of the keys held (map D4:
 * transpose → scale lock → chord expansion), in press order, each note with
 * the velocity of the key it came from (47.3). A note two keys sound plays
 * once, with the first press's velocity.
 *
 * Octaves (47.2): the directional modes play the whole set in the base octave,
 * then the set shifted +12, and so on (the down modes descend from the top
 * shift); `asPlayed` and `random` apply the shift per pass; `chord` plays one
 * octave per step. Notes above MIDI 127 are dropped, never wrapped.
 */
import { z } from 'zod'
import { type ArpPattern, arpPatternSchema } from './arp-pattern.js'
import { type Division, isDivision, SWING_MAX, SWING_MIN } from './divisions.js'

/** The seven modes (47.1). A mode picks the notes; the arp pattern (`arp-pattern.ts`) picks which steps sound. */
export const ARP_MODES = ['up', 'down', 'upDown', 'downUp', 'asPlayed', 'random', 'chord'] as const
export type ArpMode = (typeof ARP_MODES)[number]

export const ARP_OCTAVES_MAX = 4
/** The gate, as a fraction of the step: 5-100 %, never over (47.3: no overlapping steps). */
export const ARP_GATE_MIN = 0.05
export const ARP_GATE_MAX = 1

/** One engine's arp settings — #56's slice of the performance block, which #57 persists. */
export interface ArpSettings {
  readonly on: boolean
  readonly mode: ArpMode
  /** 1-4. */
  readonly octaves: number
  /** One of the clock's 18 divisions. */
  readonly division: Division
  /** Fraction of the step, 0.05-1. */
  readonly gate: number
  /** The clock's swing: where the second step of a pair falls, 0.5-0.75. */
  readonly swing: number
  readonly latch: boolean
  /** The arp pattern: 1-16 cells. Absent (the default) = no row, every step plays. */
  readonly pattern?: ArpPattern
}

export const DEFAULT_ARP_SETTINGS: ArpSettings = {
  on: false,
  mode: 'up',
  octaves: 1,
  division: '1/16',
  gate: 0.5,
  swing: 0.5,
  latch: false,
}

const divisionSchema = z.custom<Division>(isDivision, { message: 'not one of the 18 divisions' })

/**
 * A change to the settings: omit a field to keep it (one sent as `undefined`
 * is refused). The arp pattern is replaced whole; an empty one clears it.
 */
export const arpSettingsPatchSchema = z
  .object({
    on: z.boolean().exactOptional(),
    mode: z.enum(ARP_MODES).exactOptional(),
    octaves: z.int().min(1).max(ARP_OCTAVES_MAX).exactOptional(),
    division: divisionSchema.exactOptional(),
    gate: z.number().min(ARP_GATE_MIN).max(ARP_GATE_MAX).exactOptional(),
    swing: z.number().min(SWING_MIN).max(SWING_MAX).exactOptional(),
    latch: z.boolean().exactOptional(),
    pattern: arpPatternSchema.exactOptional(),
  })
  .strict()
export type ArpSettingsPatch = z.infer<typeof arpSettingsPatchSchema>

/**
 * `settings` with `patch` applied (already validated by the schema). An empty
 * row is no row: the result then has no `pattern` at all.
 */
export function applyArpPatch(settings: ArpSettings, patch: ArpSettingsPatch): ArpSettings {
  const { pattern, ...rest } = { ...settings, ...patch }
  return pattern && pattern.length > 0 ? { ...rest, pattern } : rest
}

/** A note of the held set, with the velocity of the key it came from. */
export interface ArpNote {
  readonly note: number
  readonly velocity: number
}

/** The held set without repeats (first press wins), in press order. */
function distinct(held: readonly ArpNote[]): ArpNote[] {
  const seen = new Set<number>()
  const out: ArpNote[] = []
  for (const entry of held) {
    if (seen.has(entry.note)) continue
    seen.add(entry.note)
    out.push(entry)
  }
  return out
}

/** `notes` shifted up `octave` octaves, past MIDI 127 dropped. */
function shifted(notes: readonly ArpNote[], octave: number): ArpNote[] {
  return notes
    .map((entry) => ({ note: entry.note + 12 * octave, velocity: entry.velocity }))
    .filter((entry) => entry.note <= 127)
}

/** One pass per octave, each the set in `order` shifted; empty passes left out. */
function passes(order: readonly ArpNote[], octaves: number): ArpNote[][] {
  return Array.from({ length: octaves }, (_, octave) => shifted(order, octave)).filter(
    (pass) => pass.length > 0,
  )
}

/** `line` and back without repeating its ends: a b c → a b c b. */
function turnaround(line: readonly ArpNote[]): ArpNote[] {
  return [...line, ...line.slice(1, -1).reverse()]
}

/**
 * Every step of one cycle of a mode that does not draw at random (`random`
 * draws per step: `arpStep`), each step the notes it plays.
 */
export function arpCycle(held: readonly ArpNote[], mode: ArpMode, octaves: number): ArpNote[][] {
  const pressed = distinct(held)
  const sorted = [...pressed].sort((a, b) => a.note - b.note)
  const up = passes(sorted, octaves).flat()
  const down = [...up].reverse()
  const single = (line: readonly ArpNote[]) => line.map((entry) => [entry])
  switch (mode) {
    case 'up':
      return single(up)
    case 'down':
      return single(down)
    case 'upDown':
      return single(turnaround(up))
    case 'downUp':
      return single(turnaround(down))
    case 'asPlayed':
    case 'random':
      return single(passes(pressed, octaves).flat())
    case 'chord':
      return passes(sorted, octaves)
  }
}

/**
 * The note(s) step `index` (0, 1, 2… since the arp started) plays. `random`
 * draws one note of the step's pass (the base octave first, then each shift in
 * turn, a pass as long as the set) with `random` (0 ≤ r < 1).
 */
export function arpStep(
  held: readonly ArpNote[],
  mode: ArpMode,
  octaves: number,
  index: number,
  random: () => number = Math.random,
): ArpNote[] {
  if (!Number.isInteger(index) || index < 0) {
    throw new RangeError(`step index ${index} must be a whole number ≥ 0`)
  }
  if (mode === 'random') {
    const sorted = distinct(held).sort((a, b) => a.note - b.note)
    const all = passes(sorted, octaves)
    if (all.length === 0) return []
    const pass = all[Math.floor(index / sorted.length) % all.length] as ArpNote[]
    const pick = Math.min(pass.length - 1, Math.floor(random() * pass.length))
    return [pass[pick] as ArpNote]
  }
  const cycle = arpCycle(held, mode, octaves)
  if (cycle.length === 0) return []
  return cycle[index % cycle.length] as ArpNote[]
}
