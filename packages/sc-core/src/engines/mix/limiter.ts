/**
 * The limiter light and the clip finder (#183), from one meter frame. Pure and
 * browser-safe: the window reads it per frame.
 */

/** The master limiter's ceiling (`usyn-master`), linear. */
export const LIMITER_CEILING = 0.99

/**
 * The master limiter's lookahead (`Limiter.ar`'s `dur`, SC's own default, now
 * named). SC's Limiter delays its signal by twice this, so everything through
 * the master is `MASTER_LATENCY_S` late; whatever bypasses the master and has
 * to sit on the mix (the metronome's click, #133) is delayed by the same.
 */
export const MASTER_LIMITER_DUR = 0.01

/** The master's fixed latency in seconds: the limiter's 2 × `dur`. */
export const MASTER_LATENCY_S = 2 * MASTER_LIMITER_DUR

/** A strip within this many dB of the loudest is marked with it. */
export const LOUDEST_WITHIN_DB = 3

interface Peaks {
  readonly peaks: readonly number[]
}

export interface LimiterWork {
  /** The limiter is holding the mix down: a peak before it passed its ceiling. */
  readonly limiting: boolean
  /**
   * While it is: the engine strips that were loudest in this frame, by index.
   * Approximate: the strips are read before the master's EQ, compressor and
   * volume, the returns add to the mix too, and a strip's meter peak falls
   * slowly, so one that was loud a moment ago can still be marked. Empty otherwise.
   */
  readonly loudest: readonly number[]
}

const NOT_LIMITING: LimiterWork = { limiting: false, loudest: [] }

const peakOf = (meter: Peaks | undefined): number => Math.max(0, ...(meter?.peaks ?? []))

/**
 * What the limiter is doing in `frame`, and which of the first `engines`
 * strips drive it. A frame without the tap before the limiter (an older
 * scsynth, or none yet) reads as not limiting.
 */
export function limiterWork(
  frame: { readonly prePeaks?: readonly number[]; readonly strips?: readonly Peaks[] } | null,
  engines: number,
): LimiterWork {
  // Written so that a reading that is not a number is not limiting.
  if (!frame?.prePeaks || !(Math.max(0, ...frame.prePeaks) > LIMITER_CEILING)) return NOT_LIMITING
  const peaks = Array.from({ length: engines }, (_, index) => peakOf(frame.strips?.[index]))
  const top = Math.max(0, ...peaks)
  if (top <= 0) return { limiting: true, loudest: [] }
  const floor = top * 10 ** (-LOUDEST_WITHIN_DB / 20)
  return {
    limiting: true,
    loudest: peaks.flatMap((peak, index) => (peak >= floor ? [index] : [])),
  }
}
