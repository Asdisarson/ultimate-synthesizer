/**
 * The returns (#91): the reverb and the delay every channel strip sends to,
 * mixed back in beside the strips. Global, not per preset (75.6). Each
 * field is a control of the return's node under the same name, except the
 * delay's division and the reverb's type, which the rack turns into a delay
 * time (`delaySeconds`) and a SynthDef. Browser-safe: zod and the
 * performance layer's divisions and tempo maths.
 */
import { z } from 'zod'
import { ENGINE_IDS } from '../catalog.js'
import { type Division, divisionBeats, isDivision } from '../perform/divisions.js'
import { msPerBeat } from '../perform/tempo.js'

export const REVERB_TYPES = ['freeverb', 'gverb'] as const
export type ReverbType = (typeof REVERB_TYPES)[number]

/** The returns' order: their buses (`returnBusFor`), the strips' sends, the nodes. */
export const REVERB_RETURN = 0
export const DELAY_RETURN = 1
/** The drive return (#189): a saturated, compressed copy of what the strips send it. */
export const DRIVE_RETURN = 2

/**
 * The returns' meter ids (#96): after the seven engine strips' (an engine's is
 * its rail index), so `MeterFrame.strips` lists the strips, then the reverb,
 * the delay and the drive.
 */
export const RETURN_METER_IDS = {
  reverb: ENGINE_IDS.length + REVERB_RETURN,
  delay: ENGINE_IDS.length + DELAY_RETURN,
  drive: ENGINE_IDS.length + DRIVE_RETURN,
} as const

/** The reverb's SynthDef for `type`, and the delay's: the names the install and the spawn share. */
export function reverbDefName(type: ReverbType): string {
  return `usyn-return-${type}`
}
export const DELAY_DEF_NAME = 'usyn-return-delay'

export interface ReverbReturn {
  /** FreeVerb (cheap, stable) or GVerb (richer; its room is set once per node, never modulated). */
  readonly type: ReverbType
  /** Room size 0..1. On GVerb a change rebuilds the node (crossfaded). */
  readonly size: number
  /** High-frequency damping 0..1. */
  readonly damp: number
  /** The return's level into the mix, dB. */
  readonly levelDb: number
  /**
   * How far the reverb gets out of the way of the dry sound (#187): 0 leaves
   * it as it is, 1 takes it down `DUCK_DEPTH_DB` under a loud note; it comes
   * back in the gap after.
   */
  readonly duck: number
}

export interface DelayReturn {
  /** The repeat time as a division of the clock's beat. */
  readonly division: Division
  readonly feedback: number
  /** Repeats alternate sides. */
  readonly pingPong: boolean
  /** A low-pass on the repeats, Hz. */
  readonly dampHz: number
  readonly levelDb: number
  /**
   * The loop held (#185): its input cut, its feedback at 1, its damping open,
   * and its time kept where it was while the tempo moves. Stored with the mix.
   */
  readonly freeze: boolean
  /**
   * The echo slowed to a stop while this is on (#186): a held control, never
   * stored (a loaded mix always has it off).
   */
  readonly brake: boolean
}

/** The drive return (#189): the sends saturated (tanh) and held by a compressor, in parallel with the dry mix. */
export interface DriveReturn {
  /** The gain into the saturation, dB. */
  readonly driveDb: number
  /** The return's level into the mix, dB. */
  readonly levelDb: number
}

export interface Returns {
  readonly reverb: ReverbReturn
  readonly delay: DelayReturn
  readonly drive: DriveReturn
}

export const RETURN_LEVEL_MIN_DB = -90
export const RETURN_LEVEL_MAX_DB = 6

export const DEFAULT_RETURNS: Returns = {
  reverb: { type: 'freeverb', size: 0.6, damp: 0.5, levelDb: 0, duck: 0 },
  delay: {
    division: '1/8',
    feedback: 0.4,
    pingPong: false,
    dampHz: 6000,
    levelDb: 0,
    freeze: false,
    brake: false,
  },
  drive: { driveDb: 18, levelDb: 0 },
}

const level = z.number().min(RETURN_LEVEL_MIN_DB).max(RETURN_LEVEL_MAX_DB).exactOptional()

/** The reverb's size and damping ranges. */
export const REVERB_RANGES = {
  size: [0, 1],
  damp: [0, 1],
  duck: [0, 1],
} as const satisfies Record<string, readonly [number, number]>

/** A change to the reverb return: omit a field to keep it (one sent as `undefined` is refused). */
export const reverbPatchSchema = z
  .object({
    type: z.enum(REVERB_TYPES).exactOptional(),
    size: z.number().min(REVERB_RANGES.size[0]).max(REVERB_RANGES.size[1]).exactOptional(),
    damp: z.number().min(REVERB_RANGES.damp[0]).max(REVERB_RANGES.damp[1]).exactOptional(),
    levelDb: level,
    duck: z.number().min(REVERB_RANGES.duck[0]).max(REVERB_RANGES.duck[1]).exactOptional(),
  })
  .strict()
export type ReverbPatch = z.infer<typeof reverbPatchSchema>

/** The delay's feedback and damping ranges. */
export const DELAY_RANGES = {
  feedback: [0, 0.9],
  dampHz: [200, 18000],
} as const satisfies Record<string, readonly [number, number]>

/** A change to the delay return. */
export const delayPatchSchema = z
  .object({
    division: z.custom<Division>(isDivision, 'not a division').exactOptional(),
    feedback: z
      .number()
      .min(DELAY_RANGES.feedback[0])
      .max(DELAY_RANGES.feedback[1])
      .exactOptional(),
    pingPong: z.boolean().exactOptional(),
    dampHz: z.number().min(DELAY_RANGES.dampHz[0]).max(DELAY_RANGES.dampHz[1]).exactOptional(),
    levelDb: level,
    freeze: z.boolean().exactOptional(),
    brake: z.boolean().exactOptional(),
  })
  .strict()
export type DelayPatch = z.infer<typeof delayPatchSchema>

/** The drive's range, dB. */
export const DRIVE_RANGES = {
  driveDb: [0, 36],
} as const satisfies Record<string, readonly [number, number]>

/** A change to the drive return. */
export const drivePatchSchema = z
  .object({
    driveDb: z.number().min(DRIVE_RANGES.driveDb[0]).max(DRIVE_RANGES.driveDb[1]).exactOptional(),
    levelDb: level,
  })
  .strict()
export type DrivePatch = z.infer<typeof drivePatchSchema>

export function applyDrivePatch(drive: DriveReturn, patch: DrivePatch): DriveReturn {
  return { ...drive, ...patch }
}

export const DRIVE_DEF_NAME = 'usyn-return-drive'

export function applyReverbPatch(reverb: ReverbReturn, patch: ReverbPatch): ReverbReturn {
  return { ...reverb, ...patch }
}

export function applyDelayPatch(delay: DelayReturn, patch: DelayPatch): DelayReturn {
  return { ...delay, ...patch }
}

/** The reverb's fall under a loud dry sound at duck 1, dB (#187). */
export const DUCK_DEPTH_DB = 24

/**
 * The level of the engines' buses, summed, at which the duck is full (linear:
 * −30 dBFS). A voice peaks near 0.07 on its bus, twice that: a soft note still
 * ducks most of the way, a softer one in proportion.
 */
export const DUCK_FULL_AT = 1 / 32

/** The duck detector (#187): one node that follows the level of every engine's bus, summed. */
export const DUCK_DETECTOR_DEF_NAME = 'usyn-return-duck'

/** The returns as the store keeps them: the brake is a held control, never stored (#186). */
export function storedReturns(returns: Returns): Returns {
  return returns.delay.brake ? { ...returns, delay: { ...returns.delay, brake: false } } : returns
}

/** While frozen or braking the delay keeps the time it has: a tempo or division change lands after (#185, #186). */
export function delayTimeHeld(delay: DelayReturn): boolean {
  return delay.freeze || delay.brake
}

/** The longest delay the return holds (seconds): a bar at 60 BPM. A longer division is held here, off its grid. */
export const DELAY_MAX_SECONDS = 4
export const DELAY_MIN_SECONDS = 0.001

/** The delay time, in seconds, of `division` at `bpm`, within the return's range. */
export function delaySeconds(division: Division, bpm: number): number {
  const seconds = (divisionBeats(division) * msPerBeat(bpm)) / 1000
  return Math.min(DELAY_MAX_SECONDS, Math.max(DELAY_MIN_SECONDS, seconds))
}
