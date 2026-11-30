/**
 * The master section (#89): a 3-band EQ and a glue compressor ahead of the
 * master volume and the limiter, on everything the speakers get. Global. Each
 * field is a control of the `usyn-master` node, under the same name. The
 * defaults are transparent: flat EQ, the compressor at ratio 1. Browser-safe:
 * zod only.
 */
import { z } from 'zod'

export interface MasterSection {
  /** Low shelf gain (dB) and corner (Hz). */
  readonly lowDb: number
  readonly lowHz: number
  /** Mid peak gain (dB) and centre (Hz); rq 1, about 1.4 octaves wide. */
  readonly midDb: number
  readonly midHz: number
  /** High shelf gain (dB) and corner (Hz). */
  readonly highDb: number
  readonly highHz: number
  /** Compressor threshold (dBFS); above it the level rises 1/ratio as fast. */
  readonly compThresholdDb: number
  readonly compRatio: number
  readonly compAttackMs: number
  readonly compReleaseMs: number
  /** Gain after the compressor (dB). */
  readonly compMakeupDb: number
  /**
   * The width of the mix (#188): the side signal scaled, 0 (mono) to 2, after
   * the compressor and before the limiter. Stored, and in every recording.
   */
  readonly width: number
}

export const DEFAULT_MASTER_SECTION: MasterSection = {
  lowDb: 0,
  lowHz: 200,
  midDb: 0,
  midHz: 1000,
  highDb: 0,
  highHz: 5000,
  compThresholdDb: 0,
  compRatio: 1,
  compAttackMs: 10,
  compReleaseMs: 100,
  compMakeupDb: 0,
  width: 1,
}

/** Each field's range, [min, max]. */
export const MASTER_RANGES: Readonly<Record<keyof MasterSection, readonly [number, number]>> = {
  lowDb: [-15, 15],
  lowHz: [30, 1000],
  midDb: [-15, 15],
  midHz: [200, 8000],
  highDb: [-15, 15],
  // Well below Nyquist at any rate scsynth runs (a shelf near it misbehaves).
  highHz: [1000, 12000],
  compThresholdDb: [-60, 0],
  compRatio: [1, 20],
  compAttackMs: [0.1, 100],
  compReleaseMs: [10, 1000],
  compMakeupDb: [0, 24],
  width: [0, 2],
}

const field = (key: keyof MasterSection) => {
  const [min, max] = MASTER_RANGES[key]
  return z.number().min(min).max(max).exactOptional()
}

/** A change to the master section: omit a field to keep it (one sent as `undefined` is refused). */
export const masterPatchSchema = z
  .object({
    lowDb: field('lowDb'),
    lowHz: field('lowHz'),
    midDb: field('midDb'),
    midHz: field('midHz'),
    highDb: field('highDb'),
    highHz: field('highHz'),
    compThresholdDb: field('compThresholdDb'),
    compRatio: field('compRatio'),
    compAttackMs: field('compAttackMs'),
    compReleaseMs: field('compReleaseMs'),
    compMakeupDb: field('compMakeupDb'),
    width: field('width'),
  })
  .strict()
export type MasterPatch = z.infer<typeof masterPatchSchema>

export function applyMasterPatch(section: MasterSection, patch: MasterPatch): MasterSection {
  return { ...section, ...patch }
}

export function isDefaultMasterSection(section: MasterSection): boolean {
  return (Object.keys(DEFAULT_MASTER_SECTION) as (keyof MasterSection)[]).every(
    (key) => section[key] === DEFAULT_MASTER_SECTION[key],
  )
}
