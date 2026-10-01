// Sub-sample f0 estimators for fact 6. sc-core's estimateF0 picks an INTEGER autocorrelation lag
// (≈16 cents per lag step at 440 Hz / 48 kHz) — too coarse to measure tuning error, so:
//   (1) normalized autocorrelation + parabolic peak interpolation (period in fractional samples)
//   (2) Hann-windowed, zero-padded (2^20) FFT peak + parabolic interpolation on log-magnitude
// Both are validated against a SinOsc reference recorded through the same path.

export function mono(samples, channels) {
  const frames = samples.length / channels
  const out = new Float64Array(frames)
  for (let i = 0; i < frames; i++) {
    let s = 0
    for (let c = 0; c < channels; c++) s += samples[i * channels + c]
    out[i] = s / channels
  }
  return out
}

function parabolic(ym1, y0, yp1) {
  const den = ym1 - 2 * y0 + yp1
  return den === 0 ? 0 : (0.5 * (ym1 - yp1)) / den
}

/** Returns the best positive-correlation period and the most negative one near the expected period. */
export function acfPeriod(x, sr, expectHz) {
  const P = sr / expectHz
  const minLag = Math.max(2, Math.floor(0.4 * P))
  const maxLag = Math.ceil(2.6 * P)
  const W = x.length - maxLag - 1
  const r = new Float64Array(maxLag + 2)
  let e0 = 0
  for (let n = 0; n < W; n++) e0 += x[n] * x[n]
  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    let c = 0
    let el = 0
    for (let n = 0; n < W; n++) {
      c += x[n] * x[n + lag]
      el += x[n + lag] * x[n + lag]
    }
    r[lag] = c / Math.sqrt(e0 * el)
  }
  let best = minLag
  let worst = minLag
  for (let lag = minLag; lag <= maxLag; lag++) {
    if (r[lag] > r[best]) best = lag
    if (lag <= 1.5 * P && r[lag] < r[worst]) worst = lag
  }
  const bestLag = best + parabolic(r[best - 1], r[best], r[best + 1])
  const worstLag = worst + parabolic(-r[worst - 1], -r[worst], -r[worst + 1])
  return {
    posPeakLag: bestLag,
    posPeakR: r[best],
    posPeakHz: sr / bestLag,
    negPeakLag: worstLag,
    negPeakR: r[worst],
  }
}

function fftInPlace(re, im) {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      ;[re[i], re[j]] = [re[j], re[i]]
      ;[im[i], im[j]] = [im[j], im[i]]
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len
    const wr = Math.cos(ang)
    const wi = Math.sin(ang)
    for (let i = 0; i < n; i += len) {
      let cr = 1
      let ci = 0
      for (let k = 0; k < len / 2; k++) {
        const ar = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci
        const ai = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr
        re[i + k + len / 2] = re[i + k] - ar
        im[i + k + len / 2] = im[i + k] - ai
        re[i + k] += ar
        im[i + k] += ai
        const t = cr * wr - ci * wi
        ci = cr * wi + ci * wr
        cr = t
      }
    }
  }
}

/** Strongest spectral peak in [loHz, hiHz], plus the peaks near 2× and 3× it. */
export function fftPeak(x, sr, loHz, hiHz, nfft = 1 << 20) {
  const re = new Float64Array(nfft)
  const im = new Float64Array(nfft)
  const n = Math.min(x.length, nfft)
  for (let i = 0; i < n; i++) re[i] = x[i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)))
  fftInPlace(re, im)
  const mag = (k) => Math.log(Math.hypot(re[k], im[k]) + 1e-30)
  const binHz = sr / nfft
  const peakIn = (lo, hi) => {
    let best = Math.ceil(lo / binHz)
    for (let k = best; k <= Math.floor(hi / binHz); k++) if (mag(k) > mag(best)) best = k
    return (best + parabolic(mag(best - 1), mag(best), mag(best + 1))) * binHz
  }
  const f1 = peakIn(loHz, hiHz)
  return { f1, f2: peakIn(1.9 * f1, 2.1 * f1), f3: peakIn(2.9 * f1, 3.1 * f1) }
}

export const cents = (measured, target) => 1200 * Math.log2(measured / target)
