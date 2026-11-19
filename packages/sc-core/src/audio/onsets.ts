import { basename } from 'node:path'
import { openRegularFile } from '../engines/samples.js'
import { SLICE_MAX, SLICE_MIN_GAP, slicePoints } from '../engines/slices.js'
import { fft } from './fft.js'
import { ACTIVE_RMS } from './spectrum.js'
import { decodeWav, type WavData } from './wav.js'

/**
 * Where to cut a sample into slices, found in its audio (#132, research #122):
 * a spectral-flux onset pass in plain JS over `decodeWav` and `fft`, with no
 * dependency and nothing on scsynth.
 *
 * The clip's channel 0 (the one the Sampler plays) is read in Hann frames of
 * about 23 ms, half a frame apart. Each frame's magnitudes are summed into
 * bands a fifth of an octave wide and log-compressed, so a quiet hat counts
 * beside a loud kick and the top octaves do not outvote the low ones. The
 * flux of a frame is how much its bands rose over the frame before. An onset
 * is a local peak of the flux above 1.5 times the median around it plus a
 * floor, at least 50 ms from a stronger one. Each is then moved to where the
 * level starts to rise, to the millisecond; a change with no rise in level (one
 * steady tone giving way to another) stays where its frame puts it, half a
 * frame either way.
 *
 * Only WAV decodes here (`decodeWav`: PCM and float RIFF/WAVE), and a file is
 * decoded whole, so `sliceDecodeFile` refuses anything else and anything over
 * SLICE_DECODE_MAX_BYTES. Equal division and dragging need no decode.
 */

/** A file bigger than this is not decoded: 64 MiB, over six minutes of 16-bit stereo at 44.1 kHz. */
export const SLICE_DECODE_MAX_BYTES = 64 * 1024 ** 2
/** The columns of a decoded sample's overview (`sliceWavePeaks`). */
export const SLICE_PEAK_COLUMNS = 256

const FRAME_SECONDS = 0.0232
const BANDS_PER_OCTAVE = 5
/** The log compression's gain: a band at -40 dB of full scale still reads as log(2). */
const COMPRESSION = 100
/** Half the span of the threshold's median, around each frame. */
const MEDIAN_SECONDS = 0.1
const THRESHOLD_RATIO = 1.5
/** No onset is weaker than this share of the clip's strongest. */
const THRESHOLD_FLOOR = 0.06
const MIN_GAP_SECONDS = 0.05
/** Sound that starts this soon after the file does starts with it. */
const START_SNAP_SECONDS = 0.002
/** The refinement's step: the level is read a millisecond at a time. */
const REFINE_BLOCK_SECONDS = 0.001
/** How far up a rise in level an onset sits. */
const RISE_SHARE = 0.1

/**
 * The points of the slices `data`'s onsets cut it into: where its sound starts
 * (the file's start, unless it opens with silence), then its strongest onsets,
 * at most fifteen, in order. Fractions 0..1 of the clip, as `slicePoints`
 * keeps them. Only the start for a clip with nothing to cut at (one steady
 * tone); none for silence.
 */
export function sliceOnsetPoints(data: WavData): number[] {
  const mono = channel0(data)
  const { sampleRate } = data
  const first = mono.findIndex((sample) => Math.abs(sample) > ACTIVE_RMS)
  if (first < 0) return []
  const start = first < START_SNAP_SECONDS * sampleRate ? 0 : first
  const gap = Math.max(
    Math.round(MIN_GAP_SECONDS * sampleRate),
    Math.ceil(SLICE_MIN_GAP * mono.length),
  )

  // The strongest first: each takes its place unless a stronger one is too close.
  const cuts: number[] = []
  for (const onset of onsets(mono, sampleRate).sort((a, b) => b.strength - a.strength)) {
    if (cuts.length === SLICE_MAX - 1) break
    if (onset.at < start + gap) continue
    if (cuts.every((taken) => Math.abs(taken - onset.at) >= gap)) cuts.push(onset.at)
  }
  return slicePoints([start, ...cuts].map((at) => at / mono.length))
}

/**
 * A decoded sample's overview: the absolute peak of each of `columns` equal
 * stretches of channel 0, 0..1 to two decimals (what the window draws for the
 * built-in sample, from a table).
 */
export function sliceWavePeaks(data: WavData, columns = SLICE_PEAK_COLUMNS): number[] {
  const mono = channel0(data)
  const peaks = new Array<number>(columns).fill(0)
  for (let i = 0; i < mono.length; i++) {
    const column = Math.min(columns - 1, Math.floor((i * columns) / mono.length))
    const level = Math.abs(mono[i] as number)
    if (level > (peaks[column] as number)) peaks[column] = level
  }
  return peaks.map((peak) => Math.min(1, Math.round(peak * 100) / 100))
}

/**
 * Decode the WAV file at `path` whole. Rejects, saying why, for anything that
 * is not a regular file, is over `maxBytes`, or is not a WAV `decodeWav` reads
 * (AIFF, FLAC and RF64 load into scsynth, but nothing here decodes them).
 */
export async function sliceDecodeFile(
  path: string,
  opts: { readonly maxBytes?: number } = {},
): Promise<WavData> {
  const maxBytes = opts.maxBytes ?? SLICE_DECODE_MAX_BYTES
  const name = basename(path)
  const handle = await openRegularFile(path)
  let bytes: Uint8Array
  try {
    const { size } = await handle.stat()
    if (size > maxBytes) {
      throw new Error(`${name} is too big to read here (${size} bytes; the limit is ${maxBytes})`)
    }
    bytes = await handle.readFile()
  } finally {
    await handle.close()
  }
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4))
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') {
    throw new Error(`only a WAV file can be read here, and ${name} is not one`)
  }
  try {
    return decodeWav(bytes)
  } catch (err) {
    throw new Error(`${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** Channel 0 of a clip, frame by frame (a mono clip as it is). */
function channel0(data: WavData): Float32Array {
  const { samples, channels, frames } = data
  if (channels === 1) return samples.subarray(0, frames)
  const mono = new Float32Array(frames)
  for (let i = 0; i < frames; i++) mono[i] = samples[i * channels] as number
  return mono
}

interface Onset {
  /** The sample it starts at. */
  readonly at: number
  /** Its flux: how much the spectrum rose. */
  readonly strength: number
}

/** Every onset of `mono`, in order: the flux's peaks over their threshold, each moved to its rise. */
function onsets(mono: Float32Array, sampleRate: number): Onset[] {
  const size = frameSize(sampleRate)
  const hop = size / 2
  const flux = spectralFlux(mono, size)
  const strongest = flux.reduce((max, value) => Math.max(max, value), 0)
  if (strongest <= 0) return []

  const span = Math.max(1, Math.round((MEDIAN_SECONDS * sampleRate) / hop))
  const found: Onset[] = []
  for (let f = 0; f < flux.length; f++) {
    const value = flux[f] as number
    if (value < (flux[f - 1] ?? 0) || value <= (flux[f + 1] ?? 0)) continue
    const around = flux.slice(Math.max(0, f - span), f + span + 1).sort()
    const median = around[Math.floor(around.length / 2)] as number
    if (value <= THRESHOLD_RATIO * median + THRESHOLD_FLOOR * strongest) continue
    // Frame f reads mono[f·hop − size, f·hop), and its flux peaks once what is new has entered
    // it: an onset lies in the frame's last two hops (a loud one, which the compression
    // saturates at once, in the very last).
    const at = risePoint(mono, f * hop - 2 * hop, f * hop, sampleRate)
    found.push({ at, strength: value })
  }
  return found
}

/** A power of two near FRAME_SECONDS of audio: 1024 at 44.1 and 48 kHz. */
function frameSize(sampleRate: number): number {
  const exponent = Math.round(Math.log2(sampleRate * FRAME_SECONDS))
  return 2 ** Math.min(13, Math.max(6, exponent))
}

/**
 * Each frame's flux: the sum, over the bands, of how much the band's
 * compressed magnitude rose over the frame before. A frame of silence leads
 * the clip, so a sound that starts with the file is an onset like any other.
 */
function spectralFlux(mono: Float32Array, size: number): Float64Array {
  const hop = size / 2
  const window = hann(size)
  const bands = bandEdges(size / 2)
  // No frame runs past the clip: where the file ends is not an onset.
  const frames = Math.floor(mono.length / hop) + 1
  const flux = new Float64Array(frames)
  const re = new Float64Array(size)
  const im = new Float64Array(size)
  let before = new Float64Array(bands.length - 1)
  let now = new Float64Array(bands.length - 1)
  for (let f = 0; f < frames; f++) {
    const from = f * hop - size
    for (let i = 0; i < size; i++) {
      const index = from + i
      re[i] =
        index >= 0 && index < mono.length ? (mono[index] as number) * (window[i] as number) : 0
    }
    im.fill(0)
    fft(re, im)
    let rise = 0
    for (let band = 0; band < now.length; band++) {
      let magnitude = 0
      for (let k = bands[band] as number; k < (bands[band + 1] as number); k++) {
        magnitude += Math.hypot(re[k] as number, im[k] as number)
      }
      // A full-scale sine reads 1 before the compression: its Hann peak is size / 4.
      const level = Math.log1p((COMPRESSION * magnitude) / (size / 4))
      now[band] = level
      if (level > (before[band] as number)) rise += level - (before[band] as number)
    }
    flux[f] = rise
    ;[before, now] = [now, before]
  }
  return flux
}

/** Band edges in FFT bins, from bin 1 to `top`: BANDS_PER_OCTAVE to the octave, none narrower than a bin. */
function bandEdges(top: number): number[] {
  const edges = [1]
  const ratio = 2 ** (1 / BANDS_PER_OCTAVE)
  let edge = 1
  while ((edges[edges.length - 1] as number) < top) {
    edge *= ratio
    const next = Math.min(top, Math.max((edges[edges.length - 1] as number) + 1, Math.round(edge)))
    edges.push(next)
  }
  return edges
}

/** Periodic Hann window. */
function hann(length: number): Float64Array {
  const window = new Float64Array(length)
  for (let i = 0; i < length; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / length)
  return window
}

/**
 * Where the level starts to rise in `mono[from, to)`: the first millisecond,
 * after the quietest one before the loudest, that is a tenth of the way up
 * between them. The middle of the stretch when the level does not clearly rise
 * in it.
 */
function risePoint(mono: Float32Array, from: number, to: number, sampleRate: number): number {
  const block = Math.max(1, Math.round(REFINE_BLOCK_SECONDS * sampleRate))
  const nominal = Math.max(0, Math.round((from + to) / 2))
  from = Math.max(0, from)
  const blocks = Math.floor((Math.min(mono.length, to) - from) / block)
  if (blocks < 2) return nominal
  const energy = new Float64Array(blocks)
  let loudest = 0
  for (let b = 0; b < blocks; b++) {
    let sum = 0
    for (let i = from + b * block; i < from + (b + 1) * block; i++) sum += (mono[i] as number) ** 2
    energy[b] = sum
    if (sum > (energy[loudest] as number)) loudest = b
  }
  let quietest = 0
  for (let b = 1; b <= loudest; b++)
    if ((energy[b] as number) <= (energy[quietest] as number)) quietest = b
  const low = energy[quietest] as number
  const high = energy[loudest] as number
  if (high - low < high / 2) return nominal
  const level = low + RISE_SHARE * (high - low)
  for (let b = quietest; b <= loudest; b++) {
    if ((energy[b] as number) > level) return from + b * block
  }
  return nominal
}
