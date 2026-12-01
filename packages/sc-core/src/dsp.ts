/**
 * `@usyn/sc-core/dsp` — the DSP the Electron renderer runs too: the FFT and
 * the live display's frame maths. Browser-safe: nothing here may import a
 * Node module (engines/browser-safe.test.ts walks the graph).
 */
export { fft } from './audio/fft.js'
export {
  type FrameSpectrum,
  frameRms,
  frameSpectrum,
  peakFrequency,
  SCOPE_FRAMES,
  SCOPE_STEREO_FRAMES,
  type ScopeFrame,
  SPECTRUM_FLOOR_DB,
  unrollRing,
} from './audio/scope-dsp.js'
