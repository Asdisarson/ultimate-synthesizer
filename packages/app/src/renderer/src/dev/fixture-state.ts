/**
 * The last static stand-in from the look prototype (#13): the loaded sample
 * the sampler and granular panels draw. Everything else the prototype faked —
 * held notes, the ringing dot, the mod wheel — is live since "Live engine
 * panel + header" (#27). Remove with the sampler ticket, which loads samples.
 */

export interface SampleInfo {
  readonly name: string
  readonly builtIn: boolean
  readonly durationS: number
  readonly channels: number
  readonly sampleRate: number
  /** Absolute peak per slice, 0..1 — 128 slices across the file. */
  readonly peaks: readonly number[]
}

/**
 * SuperCollider's bundled `sounds/a11wlk01.wav` — the default sample for the
 * sampler and granular engines (D5). Facts and peaks read from the real file
 * (SC 3.14.1): 188 893 frames, mono, 44.1 kHz, 16-bit.
 */
export const FIXTURE_SAMPLE: SampleInfo = {
  name: 'a11wlk01.wav',
  builtIn: true,
  durationS: 4.283,
  channels: 1,
  sampleRate: 44_100,
  peaks: [
    0.1, 0.08, 0.1, 0.19, 0.12, 0.09, 0.09, 0.08, 0.07, 0.08, 0.18, 0.13, 0.26, 0.34, 0.34, 0.37,
    0.41, 0.42, 0.37, 0.4, 0.32, 0.36, 0.37, 0.61, 0.73, 0.73, 0.45, 0.33, 0.33, 0.39, 0.32, 0.22,
    0.07, 0.21, 0.22, 0.21, 0.2, 0.23, 0.24, 0.24, 0.25, 0.22, 0.34, 0.39, 0.44, 0.56, 0.58, 0.38,
    0.24, 0.18, 0.08, 0.06, 0.09, 0.07, 0.08, 0.08, 0.09, 0.1, 0.15, 0.13, 0.14, 0.75, 0.82, 0.84,
    0.74, 0.51, 0.33, 0.16, 0.16, 0.14, 0.13, 0.13, 0.11, 0.12, 0.11, 0.09, 0.08, 0.07, 0.07, 0.09,
    0.08, 0.08, 0.07, 0.06, 0.13, 0.32, 0.29, 0.29, 0.28, 0.23, 0.18, 0.08, 0.06, 0.08, 0.07, 0.24,
    0.52, 0.53, 0.51, 0.46, 0.52, 0.54, 0.42, 0.31, 0.2, 0.11, 0.11, 0.27, 0.41, 0.43, 0.33, 0.24,
    0.18, 0.12, 0.1, 0.08, 0.08, 0.07, 0.05, 0.06, 0.06, 0.09, 0.06, 0.07, 0.07, 0.05, 0.08, 0.07,
  ],
}
