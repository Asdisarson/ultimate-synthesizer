/**
 * A track's own source (#126): the sequencer plays each track's steps as
 * scheduled notes of one source of its own, on the track's engine. So live
 * keys and a track share an engine as two sources (74.15): a key-up never cuts
 * a step, and a step's end never cuts a key.
 *
 * The whole prefix is reserved: no input may play, hold a pedal or release
 * notes as a track (`commands.ts`), as none may as the arp.
 *
 * Pure and browser-safe: the voice manager reads it too. A track's step ends
 * at its gate, as written, whatever pedal is down (voice-manager.ts).
 */

/** Every source under this prefix is a track's, and reserved. */
export const TRACK_SOURCE_PREFIX = 'track:'

/** The source of `engine`'s track: one track per engine (74.1). */
export function trackSource<Engine extends string>(
  engine: Engine,
): `${typeof TRACK_SOURCE_PREFIX}${Engine}` {
  return `${TRACK_SOURCE_PREFIX}${engine}`
}

/** Whether `source` is a track's: anything under the reserved prefix. */
export function isTrackSource(source: string): boolean {
  return source.startsWith(TRACK_SOURCE_PREFIX)
}
