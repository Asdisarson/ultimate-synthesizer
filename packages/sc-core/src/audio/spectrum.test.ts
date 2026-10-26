import { describe, expect, it } from 'vitest'
import { analyzeSpectrum, envelopeOnsets, type SpectralSummary } from './spectrum.js'
import type { WavData } from './wav.js'

const SR = 48_000

function mono(samples: Float32Array, sampleRate = SR): WavData {
  return { sampleRate, channels: 1, frames: samples.length, samples }
}

function render(seconds: number, fn: (t: number, i: number) => number): Float32Array {
  const out = new Float32Array(Math.round(seconds * SR))
  for (let i = 0; i < out.length; i++) out[i] = fn(i / SR, i)
  return out
}

/** Σ amps[k]·sin(2π·f0·ratios[k]·t), partials at or above Nyquist dropped. */
function partials(f0: number, ratios: number[], amps: number[], seconds: number): Float32Array {
  return render(seconds, (t) => {
    let sum = 0
    for (let k = 0; k < ratios.length; k++) {
      const freq = f0 * (ratios[k] as number)
      if (freq < SR / 2) sum += (amps[k] as number) * Math.sin(2 * Math.PI * freq * t)
    }
    return sum
  })
}

/** Band-limited sawtooth: harmonic k at amplitude 1/k up to Nyquist. */
function saw(f0: number, seconds: number, amp: number): Float32Array {
  const count = Math.floor(SR / 2 / f0)
  const ratios = Array.from({ length: count }, (_, i) => i + 1)
  return partials(
    f0,
    ratios,
    ratios.map((k) => (amp * 2) / (Math.PI * k)),
    seconds,
  )
}

/** Band-limited square: odd harmonics only, amplitude 1/k. */
function square(f0: number, seconds: number, amp: number): Float32Array {
  const ratios = Array.from({ length: Math.floor(SR / 2 / f0) }, (_, i) => i + 1).filter(
    (k) => k % 2 === 1,
  )
  return partials(
    f0,
    ratios,
    ratios.map((k) => (amp * 4) / (Math.PI * k)),
    seconds,
  )
}

function sine(freq: number, seconds: number, amp: number): Float32Array {
  return render(seconds, (t) => amp * Math.sin(2 * Math.PI * freq * t))
}

/** Deterministic PRNG (mulberry32) so the noise tests reproduce exactly. */
function seeded(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function whiteNoise(seconds: number, amp: number, seed = 1): Float32Array {
  const random = seeded(seed)
  return render(seconds, () => amp * (random() * 2 - 1))
}

function expectAllFinite(summary: SpectralSummary): void {
  for (const [key, value] of Object.entries(summary)) {
    if (value === null) continue
    expect(Number.isFinite(value), `${key} = ${value}`).toBe(true)
  }
}

describe('analyzeSpectrum — spectral shape', () => {
  it('reads a 1 kHz sine at centroid ≈ 1000 Hz with harmonicity > 0.95', () => {
    const summary = analyzeSpectrum(mono(sine(1000, 1, 0.5)), { f0Hz: 1000 })
    expect(summary.centroidHz as number).toBeGreaterThan(990)
    expect(summary.centroidHz as number).toBeLessThan(1010)
    expect(summary.harmonicity as number).toBeGreaterThan(0.95)
    expect(summary.rolloff85Hz as number).toBeGreaterThan(950)
    expect(summary.rolloff85Hz as number).toBeLessThan(1050)
    expect(summary.spreadHz as number).toBeLessThan(50)
    expect(summary.flatness as number).toBeLessThan(0.01)
  })

  it('reads white noise as flat (flatness > 0.5) and the centroid near SR/4', () => {
    const summary = analyzeSpectrum(mono(whiteNoise(1, 0.3)))
    expect(summary.flatness as number).toBeGreaterThan(0.5)
    expect(summary.centroidHz as number).toBeGreaterThan(SR / 4 - 1000)
    expect(summary.centroidHz as number).toBeLessThan(SR / 4 + 1000)
  })

  it('puts a saw centroid above a sine centroid at the same pitch', () => {
    const sawSummary = analyzeSpectrum(mono(saw(220, 1, 0.3)))
    const sineSummary = analyzeSpectrum(mono(sine(220, 1, 0.3)))
    expect(sawSummary.centroidHz as number).toBeGreaterThan((sineSummary.centroidHz as number) * 2)
  })

  it('weights frames by their energy: a quiet tail barely moves the centroid', () => {
    // 1 s of loud 1 kHz, then 1 s of 4 kHz at −40 dBFS RMS (still above the −60 dBFS gate).
    // Energy-weighted ≈ 1002 Hz; weighting every frame equally would read ≈ 2.5 kHz.
    const quietAmp = Math.SQRT2 * 10 ** (-40 / 20)
    const summary = analyzeSpectrum(
      mono(
        render(2, (t) =>
          t < 1
            ? 0.5 * Math.sin(2 * Math.PI * 1000 * t)
            : quietAmp * Math.sin(2 * Math.PI * 4000 * t),
        ),
      ),
    )
    expect(summary.centroidHz as number).toBeGreaterThan(990)
    expect(summary.centroidHz as number).toBeLessThan(1300)
  })

  it('leaves harmonicity and evenOddRatio null without a known f0', () => {
    const summary = analyzeSpectrum(mono(saw(220, 0.5, 0.3)))
    expect(summary.harmonicity).toBeNull()
    expect(summary.evenOddRatio).toBeNull()
  })

  it('reads a saw as harmonic with even/odd energy ≈ 1/3', () => {
    const summary = analyzeSpectrum(mono(saw(220, 1, 0.3)), { f0Hz: 220 })
    expect(summary.harmonicity as number).toBeGreaterThan(0.95)
    // Σ(1/2k)² / Σ(1/(2k−1))² = (π²/24) / (π²/8) = 1/3
    expect(summary.evenOddRatio as number).toBeGreaterThan(0.3)
    expect(summary.evenOddRatio as number).toBeLessThan(0.37)
  })

  it('reads a square (odd harmonics only) with evenOddRatio < 0.05', () => {
    const summary = analyzeSpectrum(mono(square(220, 1, 0.3)), { f0Hz: 220 })
    expect(summary.evenOddRatio as number).toBeLessThan(0.05)
    expect(summary.harmonicity as number).toBeGreaterThan(0.95)
  })

  it('reads noise as inharmonic against a given f0', () => {
    const summary = analyzeSpectrum(mono(whiteNoise(1, 0.3)), { f0Hz: 440 })
    expect(summary.harmonicity as number).toBeLessThan(0.25)
  })

  it('reads inharmonic bar partials as less harmonic than a saw', () => {
    const bar = analyzeSpectrum(
      mono(partials(220, [1, 2.756, 5.404, 8.933], [1, 0.8, 0.6, 0.4], 1)),
      { f0Hz: 220 },
    )
    const sawSummary = analyzeSpectrum(mono(saw(220, 1, 0.3)), { f0Hz: 220 })
    expect(bar.harmonicity as number).toBeLessThan(0.7)
    expect(bar.harmonicity as number).toBeLessThan(sawSummary.harmonicity as number)
  })

  it('drops harmonicity when the note is a semitone off the stated f0', () => {
    const inTune = analyzeSpectrum(mono(saw(220, 1, 0.3)), { f0Hz: 220 })
    const sharp = analyzeSpectrum(mono(saw(220 * 2 ** (1 / 12), 1, 0.3)), { f0Hz: 220 })
    expect(sharp.harmonicity as number).toBeLessThan((inTune.harmonicity as number) - 0.2)
  })

  it('mixes stereo to mono before measuring', () => {
    const tone = sine(1000, 0.5, 0.3)
    const stereo = new Float32Array(tone.length * 2)
    for (let i = 0; i < tone.length; i++) {
      stereo[2 * i] = tone[i] as number
      stereo[2 * i + 1] = tone[i] as number
    }
    const fromStereo = analyzeSpectrum({
      sampleRate: SR,
      channels: 2,
      frames: tone.length,
      samples: stereo,
    })
    const fromMono = analyzeSpectrum(mono(tone))
    expect(fromStereo.centroidHz as number).toBeCloseTo(fromMono.centroidHz as number, 6)
  })

  it('rejects a non-positive or non-finite f0', () => {
    const data = mono(sine(440, 0.2, 0.3))
    expect(() => analyzeSpectrum(data, { f0Hz: 0 })).toThrow(/f0/)
    expect(() => analyzeSpectrum(data, { f0Hz: Number.NaN })).toThrow(/f0/)
  })
})

describe('analyzeSpectrum — envelope', () => {
  it('measures the decay slope of a sine with a known T60 within 10%', () => {
    const t60 = 1.2
    const tau = t60 / Math.log(1000) // amplitude falls 60 dB over T60
    const summary = analyzeSpectrum(
      mono(render(2, (t) => 0.5 * Math.exp(-t / tau) * Math.sin(2 * Math.PI * 440 * t))),
    )
    const expected = -60 / t60
    expect(summary.decayDbPerSec as number).toBeLessThan(expected * 0.9)
    expect(summary.decayDbPerSec as number).toBeGreaterThan(expected * 1.1)
  })

  it('reads a steady tone as sustained: no decay, low modulation, no silent frames', () => {
    const summary = analyzeSpectrum(mono(sine(440, 1, 0.3)))
    expect(Math.abs(summary.decayDbPerSec as number)).toBeLessThan(1)
    expect(summary.envModDepth as number).toBeLessThan(0.1)
    expect(summary.silentFrameFraction).toBe(0)
  })

  it('finds the onset, active duration and silent share of a gated tone', () => {
    // 0.25 s silence, 1 s tone, 0.25 s silence
    const summary = analyzeSpectrum(
      mono(render(1.5, (t) => (t >= 0.25 && t < 1.25 ? 0.3 * Math.sin(2 * Math.PI * 440 * t) : 0))),
    )
    expect(Math.abs((summary.onsetSec as number) - 0.25)).toBeLessThanOrEqual(0.011)
    expect(Math.abs(summary.activeDurationSec - 1)).toBeLessThanOrEqual(0.021)
    expect(Math.abs(summary.silentFrameFraction - 1 / 3)).toBeLessThan(0.02)
  })

  it('reads sparse bursts as mostly silent and deeply modulated', () => {
    // three 60 ms bursts per second — a sparse grain cloud
    const summary = analyzeSpectrum(
      mono(render(2, (t) => (t % (1 / 3) < 0.06 ? 0.3 * Math.sin(2 * Math.PI * 440 * t) : 0))),
    )
    expect(summary.silentFrameFraction).toBeGreaterThan(0.5)
    expect(summary.envModDepth as number).toBeGreaterThan(0.8)
    expectAllFinite(summary)
  })

  it('ranks deeper amplitude modulation higher', () => {
    const am = (depth: number) =>
      analyzeSpectrum(
        mono(
          render(
            2,
            (t) =>
              0.3 *
              (1 - depth * (0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * t))) *
              Math.sin(2 * Math.PI * 440 * t),
          ),
        ),
      )
    const shallow = am(0.2).envModDepth as number
    const deep = am(0.8).envModDepth as number
    expect(deep).toBeGreaterThan(shallow * 2)
  })
})

describe('analyzeSpectrum — edge cases', () => {
  it('returns null shape metrics (never NaN) when everything is below −60 dBFS', () => {
    // RMS ≈ −70 dBFS: not "silent" by the −80 dBFS rule, but below the activity gate
    const summary = analyzeSpectrum(mono(sine(440, 1, Math.SQRT2 * 10 ** (-70 / 20))), {
      f0Hz: 440,
    })
    expect(summary.centroidHz).toBeNull()
    expect(summary.spreadHz).toBeNull()
    expect(summary.rolloff85Hz).toBeNull()
    expect(summary.flatness).toBeNull()
    expect(summary.harmonicity).toBeNull()
    expect(summary.evenOddRatio).toBeNull()
    expect(summary.onsetSec).toBeNull()
    expect(summary.activeDurationSec).toBe(0)
    expect(summary.decayDbPerSec).toBeNull()
    expect(summary.envModDepth).toBeNull()
    expect(summary.silentFrameFraction).toBe(1)
  })

  it('handles digital silence and an empty buffer', () => {
    const silent = analyzeSpectrum(mono(new Float32Array(SR)))
    expect(silent.centroidHz).toBeNull()
    expect(silent.silentFrameFraction).toBe(1)
    const empty = analyzeSpectrum(mono(new Float32Array(0)))
    expect(empty.centroidHz).toBeNull()
    expect(empty.activeDurationSec).toBe(0)
    expect(empty.silentFrameFraction).toBe(1)
  })

  it('analyzes a clip shorter than one FFT frame', () => {
    const summary = analyzeSpectrum(mono(sine(1000, 0.02, 0.3)), { f0Hz: 1000 })
    expectAllFinite(summary)
    expect(summary.centroidHz as number).toBeGreaterThan(800)
    expect(summary.centroidHz as number).toBeLessThan(1200)
  })

  it('reads two isolated blips a second apart as fully modulated, not NaN', () => {
    const summary = analyzeSpectrum(
      mono(render(1.2, (t) => (t < 0.01 || (t >= 1 && t < 1.01) ? 0.3 : 0))),
    )
    expect(summary.envModDepth).toBe(1)
    expectAllFinite(summary)
  })

  it('fits the decay only over active frames when the tail has gaps', () => {
    // a decaying tone chopped by 50 ms gates — gaps must not poison the slope with −Infinity
    const tau = 1 / Math.log(1000)
    const summary = analyzeSpectrum(
      mono(
        render(1.5, (t) =>
          t % 0.1 < 0.05 ? 0.5 * Math.exp(-t / tau) * Math.sin(2 * Math.PI * 440 * t) : 0,
        ),
      ),
    )
    expectAllFinite(summary)
    expect(summary.decayDbPerSec as number).toBeLessThan(-40)
  })
})

describe('envelopeOnsets', () => {
  /** Silence with a 30 ms burst of `level` starting at each sample index. */
  function bursts(starts: readonly number[], level = 0.05, seconds = 1): WavData {
    const out = new Float32Array(Math.round(seconds * SR))
    for (const start of starts) {
      for (let i = start; i < Math.min(out.length, start + 0.03 * SR); i++) {
        out[i] = level * Math.sin((2 * Math.PI * 440 * (i - start + 1)) / SR)
      }
    }
    return mono(out)
  }

  it('finds every note after silence, to the sample (not the 10 ms envelope frame)', () => {
    const starts = [4_817, 9_617, 14_418, 19_217, 24_019]
    const onsets = envelopeOnsets(bursts(starts))
    expect(onsets).toHaveLength(starts.length)
    for (let k = 0; k < starts.length; k++) {
      expect(Math.round((onsets[k] as number) * SR)).toBe(starts[k])
    }
  })

  it('reads a stereo file through its mono mixdown', () => {
    const left = bursts([4_817, 14_418]).samples
    const stereo = new Float32Array(left.length * 2)
    for (let i = 0; i < left.length; i++) {
      stereo[2 * i] = left[i] as number
      stereo[2 * i + 1] = left[i] as number
    }
    const onsets = envelopeOnsets({
      sampleRate: SR,
      channels: 2,
      frames: left.length,
      samples: stereo,
    })
    expect(onsets.map((s) => Math.round(s * SR))).toEqual([4_817, 14_418])
  })

  it('a note that has not gone silent for 20 ms is one note, and a sound under −60 dBFS is none', () => {
    // 30 ms bursts 35 ms apart leave a 5 ms gap: inside one envelope frame.
    expect(envelopeOnsets(bursts([4_800, 4_800 + 1_680]))).toHaveLength(1)
    expect(envelopeOnsets(bursts([4_800], 0.0005))).toEqual([])
    expect(envelopeOnsets(mono(new Float32Array(SR)))).toEqual([])
  })
})
