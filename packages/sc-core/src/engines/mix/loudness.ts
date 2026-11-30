/**
 * The loudness readout's words (#184). Pure and browser-safe.
 */

/**
 * The unit the readout names. LUFS, because the build's check landed within
 * 0.5 dB of the reference (a 1 kHz tone, the same in both channels, reads its
 * level, at two levels 20 dB apart: master.integration.test.ts holds it to
 * 0.1 dB). The figures are momentary and short-term only:
 * there is no integrated, gated figure.
 */
export const LOUDNESS_UNIT = 'LUFS'

/** Below this the readout shows a dash: nothing is playing. */
export const LOUDNESS_QUIET = -70

/** One figure as the readout words it: one decimal, a typographic minus, a dash for quiet or none. */
export function formatLoudness(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value) || value < LOUDNESS_QUIET) return '–'
  const text = Math.abs(value).toFixed(1)
  if (Number(text) === 0) return '0.0'
  return value < 0 ? `−${text}` : `+${text}`
}
