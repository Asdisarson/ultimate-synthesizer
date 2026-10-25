/**
 * The clock's shapes shared by main, the renderer and (later) the MCP: its
 * settings, the `clock` event, and the two untrusted payloads the renderer's
 * MIDI clock follower sends main (#46, 46.1, 46.7, 46.10). Browser-safe: zod only.
 */
import { z } from 'zod'
import type { ClockSync } from './follower.js'
import { BPM_MAX, BPM_MIN } from './tempo.js'

/** Where the tempo comes from (46.1): the internal tempo, or MIDI clock in. Never auto-detected. */
export const CLOCK_SOURCES = ['internal', 'midi'] as const
export type ClockSource = (typeof CLOCK_SOURCES)[number]

/**
 * The clock's own settings (#55's slice of the performance state; the store
 * ticket persists them in `state.json`). `bpm` is the internal tempo.
 */
export interface ClockSettings {
  readonly bpm: number
  readonly source: ClockSource
}

export const DEFAULT_CLOCK_SETTINGS: ClockSettings = { bpm: 120, source: 'internal' }

/** A change to the settings: omit a field to keep it (one sent as `undefined` is refused, as in settings-store). */
export const clockSettingsPatchSchema = z
  .object({
    bpm: z.number().min(BPM_MIN).max(BPM_MAX).exactOptional(),
    source: z.enum(CLOCK_SOURCES).exactOptional(),
  })
  .strict()
export type ClockSettingsPatch = z.infer<typeof clockSettingsPatchSchema>

/** 4 beats to a bar, for anything that cares about the bar line (46.4). */
export const BEATS_PER_BAR = 4

/**
 * The `clock` event (46.7), sent at each beat boundary and on any change.
 * `sync` and `beat` go beyond 46.7's list: `locked` alone can't tell
 * waiting apart from lost (46.2 shows both), and the bar line needs the beat's index.
 */
export interface ClockState {
  /** The tempo the clock runs at: the internal tempo, or MIDI clock's fitted tempo. */
  readonly bpm: number
  readonly source: ClockSource
  /** Internal: always. MIDI: following ticks now. */
  readonly locked: boolean
  /** Steps are due: internal always runs; MIDI runs from Start / Continue until Stop. */
  readonly running: boolean
  /** `internal`, or how the MIDI clock is followed. */
  readonly sync: 'internal' | ClockSync
  /** The beat that falls at `beatAtMs` (a whole number: the last beat boundary). */
  readonly beat: number
  /** When `beat` fell, on main's time base (`performance.timeOrigin + performance.now()`). */
  readonly beatAtMs: number
  readonly beatsPerBar: typeof BEATS_PER_BAR
}

/** MIDI clock tempos main accepts from the follower: Logic's own range, wider than 20-300. */
export const FOLLOW_BPM_MIN = 5
export const FOLLOW_BPM_MAX = 990

const finite = z.number().refine(Number.isFinite, 'must be a finite number')

/**
 * The follower's state (follower.ts `FollowerState`) as the renderer sends it
 * main, on change: `phaseAtMs` is on the page's `performance.now()` base, and
 * main converts it with the handshake's offset.
 */
export const clockFollowSchema = z
  .object({
    sync: z.enum(['waiting', 'locked', 'lost']),
    bpm: finite.min(FOLLOW_BPM_MIN).max(FOLLOW_BPM_MAX).nullable(),
    phaseAtMs: finite.nullable(),
    running: z.boolean(),
  })
  .strict()
  .refine(
    (update) => update.sync === 'waiting' || (update.bpm !== null && update.phaseAtMs !== null),
    'a locked or lost clock carries a tempo and a phase',
  )
export type ClockFollowUpdate = z.infer<typeof clockFollowSchema>

/** The page's clock, sent before any follower update: its `timeOrigin` and `performance.now()`. */
export const clockHandshakeSchema = z
  .object({
    timeOrigin: finite.positive(),
    now: finite.nonnegative(),
  })
  .strict()
export type ClockHandshake = z.infer<typeof clockHandshakeSchema>
