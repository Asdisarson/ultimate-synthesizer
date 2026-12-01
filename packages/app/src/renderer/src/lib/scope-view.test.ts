import { frameSpectrum, SCOPE_FRAMES } from '@usyn/sc-core/dsp'
import { describe, expect, it } from 'vitest'
import {
  columnHz,
  createDrawPacer,
  DRAW_INTERVAL_MS,
  findLockedStart,
  findPeriod,
  findTrigger,
  holdSpectrumPeaks,
  lockLabel,
  REDUCED_MOTION_INTERVAL_MS,
  SCOPE_MIN_PEAK,
  SCOPE_SILENCE_PEAK,
  SCOPE_SPAN,
  SPECTRUM_MAX_HZ,
  SPECTRUM_MIN_HZ,
  SPECTRUM_PEAK_HOLD_MS,
  sampleBetween,
  scopeGain,
  scopeLabel,
  scopePeak,
  smoothColumns,
  spectrumColumns,
  spectrumHzAt,
  tunerLabel,
} from './scope-view.js'

const SR = 48_000

function sine(hz: number, amp = 0.5, frames = SCOPE_FRAMES, phase = 0): Float32Array {
  const out = new Float32Array(frames)
  for (let i = 0; i < frames; i++) out[i] = amp * Math.sin((2 * Math.PI * hz * i) / SR + phase)
  return out
}

const argmax = (values: ArrayLike<number>) => {
  let best = 0
  for (let i = 1; i < values.length; i++) {
    if ((values[i] as number) > (values[best] as number)) best = i
  }
  return best
}

describe('spectrumColumns (frame → log-frequency display)', () => {
  it('spans 20 Hz … 20 kHz on a log axis', () => {
    expect(columnHz(0, 100)).toBeCloseTo(SPECTRUM_MIN_HZ, 6)
    expect(columnHz(99, 100)).toBeCloseTo(SPECTRUM_MAX_HZ, 3)
    // Log: the middle column sits at the geometric mean (632 Hz), not the arithmetic one.
    expect(columnHz(49.5, 100)).toBeCloseTo(Math.sqrt(SPECTRUM_MIN_HZ * SPECTRUM_MAX_HZ), 0)
  })

  it('a synthetic sine peaks in the column of its frequency', () => {
    for (const hz of [110, 440, 1000, 5000]) {
      const spectrum = frameSpectrum(sine(hz), SR)
      const columns = spectrumColumns(spectrum, 300)
      const peak = argmax(columns)
      // At the note: within a bin (23.4 Hz — the low end's resolution), or 5% higher up.
      expect(Math.abs(columnHz(peak, 300) - hz)).toBeLessThan(Math.max(spectrum.binHz, hz * 0.05))
      expect(columns[peak] as number).toBeGreaterThan(-10)
    }
  })

  it('fills the low columns, which are narrower than a bin, by interpolating', () => {
    const spectrum = frameSpectrum(sine(1000), SR)
    const columns = spectrumColumns(spectrum, 300)
    expect([...columns].every(Number.isFinite)).toBe(true)
    // Far from the tone, the Hann skirts are far down.
    expect(columns[0] as number).toBeLessThan(-60)
  })

  it('reads silence as the floor', () => {
    const columns = spectrumColumns(frameSpectrum(new Float32Array(SCOPE_FRAMES), SR), 50)
    expect([...columns].every((v) => v <= -150)).toBe(true)
  })

  it('reuses the buffer it is given', () => {
    const out = new Float32Array(64)
    expect(spectrumColumns(frameSpectrum(sine(440), SR), 64, out)).toBe(out)
  })
})

describe('smoothColumns', () => {
  it('rises at once and falls at the given rate', () => {
    const prev = new Float32Array([-60, -10, -50])
    const next = new Float32Array([-20, -80, -50])
    const out = smoothColumns(prev, next, 100, 60)
    // -60 → -20 at once; -10 falls 6 dB in 100 ms at 60 dB/s; equal stays.
    expect([...out]).toEqual([-20, -16, -50])
  })

  it('never falls below the new frame', () => {
    const out = smoothColumns(new Float32Array([-10]), new Float32Array([-12]), 1000, 60)
    expect(out[0]).toBe(-12)
  })

  it('takes the new frame whole when there is nothing to smooth from', () => {
    const next = new Float32Array([-1, -2])
    expect([...smoothColumns(null, next, 16, 60)]).toEqual([-1, -2])
    expect([...smoothColumns(new Float32Array(3), next, 16, 60)]).toEqual([-1, -2])
  })
})

describe('findTrigger (scope mode)', () => {
  it('locks onto a rising zero crossing, leaving a full span after it', () => {
    const samples = sine(440, 0.5, SCOPE_FRAMES, 1.3)
    const at = findTrigger(samples, SCOPE_SPAN)
    expect(at).toBeGreaterThan(0)
    expect(at + SCOPE_SPAN).toBeLessThanOrEqual(samples.length)
    expect(samples[at - 1] as number).toBeLessThan(0)
    expect(samples[at] as number).toBeGreaterThanOrEqual(0)
  })

  it('takes the latest crossing that still fits, so the trace is the freshest', () => {
    const samples = sine(440, 0.5)
    const at = findTrigger(samples, SCOPE_SPAN)
    const period = SR / 440
    expect(samples.length - SCOPE_SPAN - at).toBeLessThan(period + 1)
  })

  it('a steady trace stays put frame to frame: the same phase lands on the same index offset', () => {
    // Two frames a whole number of periods apart trigger at the same phase.
    const period = 100 // 480 Hz at 48 kHz
    const a = sine(SR / period, 0.5, SCOPE_FRAMES, 0.4)
    const b = sine(SR / period, 0.5, SCOPE_FRAMES, 0.4 + 2 * Math.PI * (7 / period))
    const ta = findTrigger(a, SCOPE_SPAN)
    const tb = findTrigger(b, SCOPE_SPAN)
    expect((((ta - tb - 7) % period) + period) % period).toBe(0)
  })

  it('ignores wiggles around zero on a falling slope (hysteresis: no false triggers on noise)', () => {
    const hz = 300
    const clean = sine(hz, 0.5)
    const noisy = clean.map((v, i) => v + (i % 2 === 0 ? 0.02 : -0.02))
    const at = findTrigger(noisy, SCOPE_SPAN)
    expect(at).toBeGreaterThan(0)
    // At a rising crossing of the tone itself, never a falling one the wiggle crossed.
    const phase = ((2 * Math.PI * hz * at) / SR) % (2 * Math.PI)
    const fromRising = Math.min(phase, 2 * Math.PI - phase)
    expect(fromRising).toBeLessThan(0.1)
  })

  it('is -1 for silence and for a DC offset (free-run)', () => {
    expect(findTrigger(new Float32Array(SCOPE_FRAMES), SCOPE_SPAN)).toBe(-1)
    expect(findTrigger(new Float32Array(SCOPE_FRAMES).fill(0.3), SCOPE_SPAN)).toBe(-1)
  })

  it('scales its hysteresis to the signal: a quiet tone (the master at −90 dB) still triggers', () => {
    const quiet = sine(440, 0.2 * 10 ** (-90 / 20))
    expect(findTrigger(quiet, SCOPE_SPAN)).toBeGreaterThan(0)
  })
})

describe('scopeGain', () => {
  it('normalizes the span to its peak, loud or quiet', () => {
    expect(scopeGain(sine(440, 0.5), 0, SCOPE_SPAN)).toBeCloseTo(2, 2)
    expect(scopeGain(sine(440, 0.01), 0, SCOPE_SPAN)).toBeCloseTo(100, 0)
    expect(scopeGain(new Float32Array([0, 2, -1]), 0, 3)).toBe(0.5)
  })

  it('stops at −60 dBFS: silence stays flat instead of blowing up', () => {
    expect(scopeGain(new Float32Array(SCOPE_FRAMES), 0, SCOPE_SPAN)).toBe(1 / SCOPE_MIN_PEAK)
    expect(scopeGain(sine(440, 1e-6), 0, SCOPE_SPAN)).toBe(1 / SCOPE_MIN_PEAK)
  })

  it('reads only its span', () => {
    const samples = new Float32Array([1, 0.25, 0.25, 1])
    expect(scopeGain(samples, 1, 2)).toBe(4)
  })
})

describe('scopePeak and scopeLabel (the scope trace’s level, #33)', () => {
  it('reads the span’s true peak, below the auto-gain’s −60 dBFS stop too', () => {
    expect(scopePeak(new Float32Array([0, -0.5, 0.25]), 0, 3)).toBe(0.5)
    expect(scopePeak(sine(440, 10 ** (-70 / 20)), 0, SCOPE_SPAN)).toBeCloseTo(10 ** (-70 / 20), 6)
    expect(scopePeak(new Float32Array([1, 0.25, 0.25, 1]), 1, 2)).toBe(0.25)
  })

  it('labels a quiet trace by its level — −70 dBFS is not "silent"', () => {
    expect(scopeLabel(0.5)).toBe('peak −6 dBFS')
    expect(scopeLabel(1)).toBe('peak 0 dBFS')
    expect(scopeLabel(10 ** (-70 / 20))).toBe('peak −70 dBFS')
    expect(scopeLabel(10 ** (-89.6 / 20))).toBe('peak −90 dBFS')
  })

  it('reads "silent" only under −90 dBFS', () => {
    expect(SCOPE_SILENCE_PEAK).toBeCloseTo(10 ** (-90 / 20), 9)
    expect(scopeLabel(10 ** (-91 / 20))).toBe('silent')
    expect(scopeLabel(0)).toBe('silent')
  })
})

describe('createDrawPacer (throttling the canvas)', () => {
  it('draws each new frame, but never twice within the interval', () => {
    const pacer = createDrawPacer()
    expect(pacer.due(0, false)).toBe(true)
    pacer.drew(0)
    expect(pacer.due(DRAW_INTERVAL_MS - 1, false)).toBe(false)
    expect(pacer.due(DRAW_INTERVAL_MS, false)).toBe(true)
  })

  it('under reduced motion, draws at most every REDUCED_MOTION_INTERVAL_MS', () => {
    const pacer = createDrawPacer()
    pacer.drew(1000)
    expect(pacer.due(1000 + DRAW_INTERVAL_MS, true)).toBe(false)
    expect(pacer.due(1000 + REDUCED_MOTION_INTERVAL_MS - 1, true)).toBe(false)
    expect(pacer.due(1000 + REDUCED_MOTION_INTERVAL_MS, true)).toBe(true)
  })

  it('says how long until the next draw may run', () => {
    const pacer = createDrawPacer()
    pacer.drew(500)
    expect(pacer.wait(510, true)).toBe(REDUCED_MOTION_INTERVAL_MS - 10)
    expect(pacer.wait(500 + REDUCED_MOTION_INTERVAL_MS + 5, true)).toBe(0)
  })

  it('over a second of 60 Hz display frames and 30 Hz scope frames, draws ≤ 30 times (≤ 4 reduced)', () => {
    for (const [reduced, max] of [
      [false, 31],
      [true, 4],
    ] as const) {
      const pacer = createDrawPacer()
      let fresh = false
      let draws = 0
      for (let t = 0; t < 1000; t += 1000 / 60) {
        if (Math.floor(t / 33.3) !== Math.floor((t - 1000 / 60) / 33.3)) fresh = true
        if (fresh && pacer.due(t, reduced)) {
          pacer.drew(t)
          fresh = false
          draws += 1
        }
      }
      expect(draws).toBeLessThanOrEqual(max)
      expect(draws).toBeGreaterThan(reduced ? 2 : 20)
    }
  })
})

describe('findPeriod and findLockedStart (the note-locked trace)', () => {
  const saw = (hz: number, amp = 0.5) => {
    const out = new Float32Array(SCOPE_FRAMES)
    for (let i = 0; i < out.length; i++) out[i] = amp * (2 * (((i * hz) / SR) % 1) - 1)
    return out
  }
  /** A slave saw restarted by a master at `hz`: several rising crossings a cycle. */
  const synced = (hz: number, ratio: number) => {
    const out = new Float32Array(SCOPE_FRAMES)
    for (let i = 0; i < out.length; i++) {
      const master = ((i * hz) / SR) % 1
      out[i] = 0.5 * (2 * ((master * ratio) % 1) - 1)
    }
    return out
  }

  it('finds a sine’s period between samples', () => {
    expect(findPeriod(sine(440))).toBeCloseTo(SR / 440, 1)
    expect(findPeriod(sine(1234.5))).toBeCloseTo(SR / 1234.5, 1)
  })

  it('finds the fundamental of a saw and of a hard-synced saw, not a harmonic or a multiple', () => {
    expect(findPeriod(saw(110))).toBeCloseTo(SR / 110, 0)
    expect(findPeriod(synced(220, 2.5))).toBeCloseTo(SR / 220, 0)
    // Periods that fall between samples, band-limited as the engines' saws are: never the double.
    const bandLimited = (hz: number) => {
      const out = new Float32Array(SCOPE_FRAMES)
      for (let k = 1; k * hz < SR * 0.45; k++) {
        for (let i = 0; i < out.length; i++) {
          out[i] = (out[i] as number) + (0.3 / k) * Math.sin((2 * Math.PI * k * hz * i) / SR)
        }
      }
      return out
    }
    for (const hz of [82.4, 477.6, 955.2, 1234.5, 1567.9, 2093, 2637, 3136, 3951.1]) {
      expect(findPeriod(bandLimited(hz))).toBeCloseTo(SR / hz, 0)
    }
  })

  it('finds the same period however quiet the tone is, down to the silence floor', () => {
    expect(findPeriod(sine(440, 1e-4))).toBeCloseTo(SR / 440, 1)
    expect(findPeriod(sine(440, 1e-6))).toBeNull()
    expect(findPeriod(new Float32Array(SCOPE_FRAMES))).toBeNull()
  })

  it('finds none in noise, and none for a note too low for two cycles and a start', () => {
    let seed = 1
    const noise = Float32Array.from({ length: SCOPE_FRAMES }, () => {
      seed = (seed * 16807) % 2147483647
      return seed / 2147483647 - 0.5
    })
    expect(findPeriod(noise)).toBeNull()
    expect(findPeriod(sine(50))).toBeNull()
    expect(findPeriod(sine(65))).toBeNull()
    expect(findPeriod(sine(75))).toBeCloseTo(SR / 75, 0)
  })

  it('starts a locked trace at the same point of the cycle whatever the frame’s phase', () => {
    const period = SR / 220
    const span = 2 * period
    const phases = [0, 0.13, 0.37, 0.61, 0.89].map((shift) => {
      const out = new Float32Array(SCOPE_FRAMES)
      for (let i = 0; i < out.length; i++) {
        const master = ((i * 220) / SR + shift) % 1
        out[i] = 0.5 * (2 * ((master * 2.5) % 1) - 1)
      }
      const start = findLockedStart(out, period, span)
      expect(start).toBeGreaterThanOrEqual(0)
      expect(start + Math.ceil(span)).toBeLessThanOrEqual(out.length)
      // Where in the master's cycle the trace starts.
      return ((start * 220) / SR + shift) % 1
    })
    for (const phase of phases) expect(Math.abs(phase - (phases[0] as number))).toBeLessThan(0.02)
  })

  it('locks an offset wave, and gives up at once on a frame that is not finite', () => {
    const pulse = new Float32Array(SCOPE_FRAMES)
    for (let i = 0; i < pulse.length; i++) pulse[i] = ((i * 220) / SR) % 1 < 0.2 ? 0.5 : -0.5
    expect(findPeriod(pulse)).toBeCloseTo(SR / 220, 0)
    const lifted = sine(440).map((v) => v + 0.8)
    expect(findPeriod(lifted)).toBeCloseTo(SR / 440, 1)
    for (const bad of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN]) {
      const broken = sine(440)
      broken[100] = bad
      expect(findPeriod(broken)).toBeNull()
    }
  })

  it('labels the locked trace with its cycles and pitch', () => {
    expect(lockLabel(220)).toBe('2 cycles · 220 Hz · A3 ±0 ct')
    expect(lockLabel(2093)).toBe('2 cycles · 2.09 kHz · C7 ±0 ct')
  })
})

describe("the scope's study helpers (#211)", () => {
  it('sampleBetween returns the samples themselves and the curve between them', () => {
    const tone = sine(4000)
    expect(sampleBetween(tone, 100)).toBe(tone[100])
    // Halfway between two samples of a 4 kHz sine: the sine there, not their mean.
    const exact = 0.5 * Math.sin((2 * Math.PI * 4000 * 100.5) / SR)
    const mean = ((tone[100] as number) + (tone[101] as number)) / 2
    expect(Math.abs(sampleBetween(tone, 100.5) - exact)).toBeLessThan(0.01)
    expect(Math.abs(mean - exact)).toBeGreaterThan(0.01)
    expect(sampleBetween(tone, -50.5)).toBe(0)
  })

  it('tunerLabel names the nearest note and the cents off it', () => {
    expect(tunerLabel(440)).toBe('A4 ±0 ct')
    expect(tunerLabel(445)).toBe('A4 +20 ct')
    expect(tunerLabel(261.0)).toBe('C4 −4 ct')
    expect(tunerLabel(110)).toBe('A2 ±0 ct')
  })

  it('spectrumHzAt reads the log axis from 20 Hz to 20 kHz, clamped at its ends', () => {
    expect(spectrumHzAt(0, 1000)).toBeCloseTo(20, 5)
    expect(spectrumHzAt(1000, 1000)).toBeCloseTo(20_000, 3)
    expect(spectrumHzAt(500, 1000)).toBeCloseTo(Math.sqrt(20 * 20_000), 3)
    expect(spectrumHzAt(-5, 1000)).toBeCloseTo(20, 5)
  })

  it("holdSpectrumPeaks keeps each column's highest level for the hold, then lets it fall to the spectrum", () => {
    let peaks = holdSpectrumPeaks(null, [-20, -60], 0, 0)
    expect([...peaks.levels]).toEqual([-20, -60])
    peaks = holdSpectrumPeaks(peaks, [-50, -40], SPECTRUM_PEAK_HOLD_MS, 30)
    expect([...peaks.levels]).toEqual([-20, -40])
    // Past the hold it falls, by the time since the last frame, and never under the spectrum.
    peaks = holdSpectrumPeaks(peaks, [-50, -40], SPECTRUM_PEAK_HOLD_MS + 500, 500)
    expect(peaks.levels[0]).toBeCloseTo(-32, 3)
    peaks = holdSpectrumPeaks(peaks, [-50, -40], SPECTRUM_PEAK_HOLD_MS + 5000, 4500)
    expect(peaks.levels[0]).toBe(-50)
    // Another width: a new start.
    expect(holdSpectrumPeaks(peaks, [-10, -10, -10], 9000, 30).levels).toHaveLength(3)
  })
})
