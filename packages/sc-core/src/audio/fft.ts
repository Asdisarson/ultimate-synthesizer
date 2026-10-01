/**
 * In-place iterative radix-2 complex FFT (decimation in time). Pure TS — no
 * native deps. The bit-reversal permutation and twiddle factors are computed
 * once per size and cached, so repeated same-size frames (the STFT case) only
 * pay for the butterflies.
 */

interface FftTables {
  readonly bitReverse: Uint32Array
  /** cos(2πk/N) for k < N/2. */
  readonly cos: Float64Array
  /** −sin(2πk/N) for k < N/2 (forward-transform sign). */
  readonly sin: Float64Array
}

const tablesBySize = new Map<number, FftTables>()

function tablesFor(n: number): FftTables {
  const cached = tablesBySize.get(n)
  if (cached) return cached

  const bits = Math.log2(n)
  const bitReverse = new Uint32Array(n)
  for (let i = 1; i < n; i++) {
    bitReverse[i] = ((bitReverse[i >> 1] as number) >> 1) | ((i & 1) << (bits - 1))
  }
  const half = n / 2
  const cos = new Float64Array(half)
  const sin = new Float64Array(half)
  for (let k = 0; k < half; k++) {
    const angle = (2 * Math.PI * k) / n
    cos[k] = Math.cos(angle)
    sin[k] = -Math.sin(angle)
  }

  const tables = { bitReverse, cos, sin }
  tablesBySize.set(n, tables)
  return tables
}

/** Forward DFT of (re, im) in place: X[k] = Σ x[n]·e^(−2πi·kn/N). N must be a power of two. */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length
  if (im.length !== n) {
    throw new RangeError(`fft: real/imaginary length mismatch (${n} vs ${im.length})`)
  }
  if (n < 1 || (n & (n - 1)) !== 0) {
    throw new RangeError(`fft: length ${n} is not a power of two`)
  }
  if (n === 1) return

  const { bitReverse, cos, sin } = tablesFor(n)
  for (let i = 0; i < n; i++) {
    const j = bitReverse[i] as number
    if (j > i) {
      const tr = re[i] as number
      re[i] = re[j] as number
      re[j] = tr
      const ti = im[i] as number
      im[i] = im[j] as number
      im[j] = ti
    }
  }

  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2
    const stride = n / size
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = cos[k * stride] as number
        const wi = sin[k * stride] as number
        const a = start + k
        const b = a + half
        const br = re[b] as number
        const bi = im[b] as number
        const tr = wr * br - wi * bi
        const ti = wr * bi + wi * br
        const ar = re[a] as number
        const ai = im[a] as number
        re[b] = ar - tr
        im[b] = ai - ti
        re[a] = ar + tr
        im[a] = ai + ti
      }
    }
  }
}
