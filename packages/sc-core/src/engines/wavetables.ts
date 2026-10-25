import type { EngineInstaller, InstallContext } from './rack.js'

/**
 * The wavetable engine's tables: eight single-cycle waves that `VOsc` scans
 * by `position`, built by Node in server buffers (`/b_alloc` + `/b_gen sine1`)
 * once per scsynth generation. Buffers survive CmdPeriod, so a Panic keeps
 * them; a new scsynth starts with none, so the rack runs this installer again.
 *
 * Brightness rises with position: each table's spectral centroid (the
 * analyzer's power-weighted mean frequency) is above the one before it —
 * sine 1 × f0 … 24 equal harmonics 12.5 × f0. The grill's palette (#2: sine,
 * +2nd, tri, saw8, saw32, sq32, formant, 24-equal) is therefore ordered by
 * centroid, not as listed: a triangle (1.04 × f0) is darker than a sine with
 * its octave at half level (1.2), and a square darker than a saw of equal
 * partial count (2.21 vs 2.51). The digits count partials, so square32 is 32
 * odd harmonics (up to the 63rd): a square cut at the 31st (1.94) would sit
 * barely above saw8 (1.78) — through the voice's RLPF, even fully open, the
 * two measured 0.5% apart.
 *
 * Between two tables VOsc crossfades the waveforms. Three crossfades dip
 * before they brighten, inherent to the shapes: saw8 → square32 ≈5% (the
 * saw's even harmonics fade out first), square32 → saw32 ≈3.5% (the square's
 * partials above the 32nd fade out first), triangle → sine+2nd ≈0.5%.
 *
 * Every table is a `sine1` amplitude list (harmonic k at index k − 1, sine
 * phase), normalized to a peak of 1 by the server. Like any fixed table, the
 * brightest ones alias on high notes.
 */

export interface Wavetable {
  readonly id: string
  /** `sine1` partial amplitudes, harmonic 1 first. */
  readonly amps: readonly number[]
}

const harmonics = (count: number, amp: (k: number) => number): number[] =>
  Array.from({ length: count }, (_, i) => amp(i + 1))

const odd = (k: number) => k % 2 === 1

export const WAVETABLES: readonly Wavetable[] = [
  { id: 'sine', amps: [1] },
  // Odd harmonics at 1/k², alternating in sign: the triangle's own shape.
  { id: 'triangle', amps: harmonics(31, (k) => (odd(k) ? (-1) ** ((k - 1) / 2) / k ** 2 : 0)) },
  // The octave at half level — the first two partials of the saws that follow.
  { id: 'sine+2nd', amps: [1, 0.5] },
  { id: 'saw8', amps: harmonics(8, (k) => 1 / k) },
  { id: 'square32', amps: harmonics(63, (k) => (odd(k) ? 1 / k : 0)) },
  { id: 'saw32', amps: harmonics(32, (k) => 1 / k) },
  // The fundamental under a cluster of partials around the 10th (σ = 2).
  {
    id: 'formant',
    amps: harmonics(16, (k) => (k === 1 ? 1 : 0.8 * Math.exp(-(((k - 10) / 2) ** 2) / 2))),
  },
  { id: 'equal24', amps: harmonics(24, () => 1) },
]

/** Frames per table buffer: a 1024-point wavetable in SC's wavetable format (2 floats a point). */
export const WAVETABLE_FRAMES = 2048
/** `/b_gen sine1` flags: normalize (1) + wavetable format (2) + clear first (4). */
const SINE1_FLAGS = 7

/**
 * Builds the tables at the first free block of the generation's bufnums
 * (256–263 on a fresh scsynth), one command at a time, awaiting each `/done`.
 * The block reserves one more bufnum than it fills: `VOsc` reads table B+N at
 * a position ≥ B+N−1 (sc-reply-facts fact 5), so no same-size buffer may ever
 * sit there — the SynthDef's clip keeps it unreachable, the guard keeps it
 * empty. On a failure the whole block stays reserved for the generation: the
 * server may still hold any of it.
 */
export const wavetableInstaller: EngineInstaller = {
  name: 'wavetables',
  engines: ['wavetable'],
  async install({ port, bufnums, signal }: InstallContext) {
    const send = async (
      address: string,
      args: (number | string)[],
      amps: readonly number[] = [],
    ) => {
      // An install that outlives its generation must not touch the next one's buffers.
      if (signal.aborted) throw new Error('the scsynth generation ended during the install')
      await port.bufferCommand({
        address,
        // Floats always: the encoder would tag a 0 or 1 as an int.
        args: [...args, ...amps.map((value) => ({ type: 'f' as const, value }))],
      })
    }
    const tableBase = bufnums.alloc(WAVETABLES.length + 1)
    for (const [index, table] of WAVETABLES.entries()) {
      const bufnum = tableBase + index
      await send('/b_alloc', [bufnum, WAVETABLE_FRAMES, 1])
      await send('/b_gen', [bufnum, 'sine1', SINE1_FLAGS], table.amps)
    }
    return { tableBase, numTables: WAVETABLES.length }
  },
}
