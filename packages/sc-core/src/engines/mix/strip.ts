/**
 * Channel strips (#88): each engine's level, pan, mute and solo on its way to
 * the mix. Global, not per preset (75.4). The rack keeps the state and sends
 * each strip node its controls (`stripControls`). Browser-safe: zod only.
 */
import { z } from 'zod'
import { ENGINE_IDS, type EngineId } from '../catalog.js'

/** A strip's level range in dB, the master volume's (−90 is as good as silent). */
export const STRIP_LEVEL_MIN_DB = -90
export const STRIP_LEVEL_MAX_DB = 6

export interface StripState {
  /** dB, −90..+6. */
  readonly levelDb: number
  /** −1 (left) .. 1 (right): a balance of the engine's stereo signal. */
  readonly pan: number
  readonly mute: boolean
  /** Any strip soloed turns off every strip that isn't. */
  readonly solo: boolean
  /** Post-fader send amounts, 0..1, to the reverb, the delay and the drive return (#91, #189). */
  readonly sendReverb: number
  readonly sendDelay: number
  readonly sendDrive: number
  /**
   * How much of the engine goes through the Bench's chain instead of straight
   * into the mix, 0..1 (#237): at 1 it is heard only through the Bench. The
   * mix's, like the level.
   */
  readonly toBench: number
}

export const DEFAULT_STRIP: StripState = {
  levelDb: 0,
  pan: 0,
  mute: false,
  solo: false,
  sendReverb: 0,
  sendDelay: 0,
  sendDrive: 0,
  toBench: 0,
}

export type Strips = Readonly<Record<EngineId, StripState>>

/** Every engine's strip at its default. */
export function defaultStrips(): Strips {
  return Object.fromEntries(ENGINE_IDS.map((id) => [id, DEFAULT_STRIP])) as Record<
    EngineId,
    StripState
  >
}

/** A change to one strip: omit a field to keep it (one sent as `undefined` is refused). */
export const stripPatchSchema = z
  .object({
    levelDb: z.number().min(STRIP_LEVEL_MIN_DB).max(STRIP_LEVEL_MAX_DB).exactOptional(),
    pan: z.number().min(-1).max(1).exactOptional(),
    mute: z.boolean().exactOptional(),
    solo: z.boolean().exactOptional(),
    sendReverb: z.number().min(0).max(1).exactOptional(),
    sendDelay: z.number().min(0).max(1).exactOptional(),
    sendDrive: z.number().min(0).max(1).exactOptional(),
    toBench: z.number().min(0).max(1).exactOptional(),
  })
  .strict()
export type StripPatch = z.infer<typeof stripPatchSchema>

export function applyStripPatch(strip: StripState, patch: StripPatch): StripState {
  return { ...strip, ...patch }
}

/** The controls of the strip node (`usyn-strip`): solo and mute folded into `on`. */
export interface StripControls {
  readonly levelDb: number
  readonly pan: number
  /** 1 sounds, 0 is silent. */
  readonly on: 0 | 1
  readonly sendReverb: number
  readonly sendDelay: number
  readonly sendDrive: number
  readonly toBench: number
}

/**
 * Each strip node's controls. A strip is on unless it is muted, or another
 * strip is soloed and it isn't. Mute wins over solo.
 */
export function stripControls(strips: Strips): Record<EngineId, StripControls> {
  const anySolo = ENGINE_IDS.some((id) => strips[id].solo)
  return Object.fromEntries(
    ENGINE_IDS.map((id) => {
      const { levelDb, pan, mute, solo, sendReverb, sendDelay, sendDrive, toBench } = strips[id]
      const on = !mute && (!anySolo || solo) ? 1 : 0
      return [id, { levelDb, pan, on, sendReverb, sendDelay, sendDrive, toBench }]
    }),
  ) as Record<EngineId, StripControls>
}

/** The strip controls that are sends: they travel with the engine's preset, the rest with the mix (#94, #189). */
export const STRIP_SENDS = ['sendReverb', 'sendDelay', 'sendDrive'] as const
export type StripSend = (typeof STRIP_SENDS)[number]

export function isStripSend(control: string): control is StripSend {
  return (STRIP_SENDS as readonly string[]).includes(control)
}
