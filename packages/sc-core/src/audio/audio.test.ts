import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { analyzeWavData, analyzeWavFile, channelRmsDb } from './analyze.js'
import { decodeWav } from './wav.js'

function buildWav(opts: {
  format: 'pcm16' | 'pcm24' | 'float32'
  sampleRate: number
  channels: number
  samples: number[] // interleaved, -1..1
}): Uint8Array {
  const { format, sampleRate, channels, samples } = opts
  const bytesPerSample = format === 'pcm16' ? 2 : format === 'pcm24' ? 3 : 4
  const dataLength = samples.length * bytesPerSample
  const buf = new Uint8Array(44 + dataLength)
  const view = new DataView(buf.buffer)
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) buf[offset + i] = text.charCodeAt(i)
  }
  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + dataLength, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, format === 'float32' ? 3 : 1, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * channels * bytesPerSample, true)
  view.setUint16(32, channels * bytesPerSample, true)
  view.setUint16(34, bytesPerSample * 8, true)
  writeAscii(36, 'data')
  view.setUint32(40, dataLength, true)
  samples.forEach((value, i) => {
    const offset = 44 + i * bytesPerSample
    if (format === 'pcm16') {
      view.setInt16(offset, Math.round(value * 32767), true)
    } else if (format === 'pcm24') {
      let scaled = Math.round(value * 8388607)
      if (scaled < 0) scaled += 0x1000000
      buf[offset] = scaled & 0xff
      buf[offset + 1] = (scaled >> 8) & 0xff
      buf[offset + 2] = (scaled >> 16) & 0xff
    } else {
      view.setFloat32(offset, value, true)
    }
  })
  return buf
}

function sine(freq: number, sampleRate: number, seconds: number, amp: number): number[] {
  const frames = Math.floor(sampleRate * seconds)
  return Array.from(
    { length: frames },
    (_, i) => amp * Math.sin((2 * Math.PI * freq * i) / sampleRate),
  )
}

describe('decodeWav', () => {
  it('reads 16-bit PCM', () => {
    const wav = decodeWav(
      buildWav({ format: 'pcm16', sampleRate: 44100, channels: 1, samples: [0, 0.5, -0.5, 1] }),
    )
    expect(wav.sampleRate).toBe(44100)
    expect(wav.channels).toBe(1)
    expect(wav.frames).toBe(4)
    expect(wav.samples[1]).toBeCloseTo(0.5, 3)
    expect(wav.samples[2]).toBeCloseTo(-0.5, 3)
  })

  it('reads 24-bit PCM including negative values', () => {
    const wav = decodeWav(
      buildWav({ format: 'pcm24', sampleRate: 48000, channels: 1, samples: [0.25, -0.25] }),
    )
    expect(wav.samples[0]).toBeCloseTo(0.25, 4)
    expect(wav.samples[1]).toBeCloseTo(-0.25, 4)
  })

  it('reads 32-bit float stereo and derives frames per channel', () => {
    const wav = decodeWav(
      buildWav({
        format: 'float32',
        sampleRate: 48000,
        channels: 2,
        samples: [0.1, -0.1, 0.2, -0.2],
      }),
    )
    expect(wav.channels).toBe(2)
    expect(wav.frames).toBe(2)
    expect(wav.samples[3]).toBeCloseTo(-0.2, 6)
  })

  it('rejects non-WAV data', () => {
    expect(() => decodeWav(new Uint8Array(64))).toThrow(/RIFF/)
  })

  it('names an unsupported sample width before sizing anything by it', () => {
    const wav = buildWav({ format: 'pcm16', sampleRate: 44_100, channels: 1, samples: [0, 0.5] })
    new DataView(wav.buffer).setUint16(34, 0, true) // bits per sample
    expect(() => decodeWav(wav)).toThrow(/unsupported WAV format 1 \/ 0-bit/)
  })

  it('refuses a fmt chunk cut short', () => {
    const wav = buildWav({ format: 'pcm16', sampleRate: 44_100, channels: 1, samples: [] })
    expect(() => decodeWav(wav.subarray(0, 28))).toThrow(/fmt chunk is truncated/)
  })
})

describe('analyzeWavFile', () => {
  it('refuses what is not a regular file', async () => {
    await expect(analyzeWavFile(tmpdir())).rejects.toThrow(/not a regular file|EISDIR/)
  })
})

describe('analyzeWavData', () => {
  it('measures a sine: peak, RMS, duration, and pitch within 5 Hz', () => {
    const wav = decodeWav(
      buildWav({
        format: 'float32',
        sampleRate: 44100,
        channels: 1,
        samples: sine(440, 44100, 1, 0.5),
      }),
    )
    const analysis = analyzeWavData(wav)
    expect(analysis.durationSeconds).toBeCloseTo(1, 2)
    expect(analysis.peak).toBeCloseTo(0.5, 2)
    expect(analysis.rms).toBeCloseTo(0.5 / Math.SQRT2, 2)
    expect(analysis.silent).toBe(false)
    expect(analysis.clipped).toBe(false)
    expect(analysis.f0Hz).not.toBeNull()
    expect(Math.abs((analysis.f0Hz as number) - 440)).toBeLessThan(5)
  })

  it('flags silence with a null pitch', () => {
    const wav = decodeWav(
      buildWav({
        format: 'float32',
        sampleRate: 44100,
        channels: 2,
        samples: new Array(8192).fill(0),
      }),
    )
    const analysis = analyzeWavData(wav)
    expect(analysis.silent).toBe(true)
    expect(analysis.f0Hz).toBeNull()
    expect(analysis.rmsDb).toBe(Number.NEGATIVE_INFINITY)
  })

  it('flags clipping', () => {
    const samples = sine(100, 44100, 0.2, 1.5).map((v) => Math.max(-1, Math.min(1, v)))
    const wav = decodeWav(buildWav({ format: 'float32', sampleRate: 44100, channels: 1, samples }))
    expect(analyzeWavData(wav).clipped).toBe(true)
  })

  it('attaches a spectral summary; harmonicity waits for a known f0', () => {
    const wav = decodeWav(
      buildWav({
        format: 'float32',
        sampleRate: 44100,
        channels: 1,
        samples: sine(1000, 44100, 1, 0.5),
      }),
    )
    const plain = analyzeWavData(wav)
    expect(plain.spectrum?.centroidHz as number).toBeGreaterThan(990)
    expect(plain.spectrum?.centroidHz as number).toBeLessThan(1010)
    expect(plain.spectrum?.harmonicity).toBeNull()

    const withF0 = analyzeWavData(wav, { f0Hz: 1000 })
    expect(withF0.spectrum?.harmonicity as number).toBeGreaterThan(0.95)
  })

  it('keeps a summary between −80 and −60 dBFS null-or-finite, never NaN', () => {
    // RMS −70 dBFS: above the −80 dBFS silence rule, so a summary is attached, but
    // every frame is under the −60 dBFS activity gate, so nothing can be measured.
    const wav = decodeWav(
      buildWav({
        format: 'float32',
        sampleRate: 48000,
        channels: 1,
        samples: sine(440, 48000, 1, Math.SQRT2 * 10 ** (-70 / 20)),
      }),
    )
    const analysis = analyzeWavData(wav, { f0Hz: 440 })
    expect(analysis.silent).toBe(false)
    expect(analysis.spectrum).toBeDefined()
    for (const [key, value] of Object.entries(analysis.spectrum ?? {})) {
      expect(value === null || Number.isFinite(value), `${key} = ${value}`).toBe(true)
    }
  })

  it('omits the spectral summary for silence, like the pitch', () => {
    const wav = decodeWav(
      buildWav({
        format: 'float32',
        sampleRate: 44100,
        channels: 1,
        samples: new Array(8192).fill(0),
      }),
    )
    expect(analyzeWavData(wav).spectrum).toBeUndefined()
  })
})

describe('analyzeWavFile', () => {
  let dir: string
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'usyn-analyze-'))
  })
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('passes the known f0 through to the spectral summary', async () => {
    const path = join(dir, 'square.wav')
    const samples = sine(220, 48000, 1, 0.3).map((v) => (v >= 0 ? 0.3 : -0.3))
    await writeFile(path, buildWav({ format: 'pcm24', sampleRate: 48000, channels: 1, samples }))
    const analysis = await analyzeWavFile(path, { f0Hz: 220 })
    expect(analysis.spectrum?.harmonicity as number).toBeGreaterThan(0.9)
    expect(analysis.spectrum?.evenOddRatio as number).toBeLessThan(0.05)
  })
})

describe('channelRmsDb (#88: a strip’s pan shows as a left/right difference)', () => {
  it('gives each channel’s RMS in dB, from interleaved frames', () => {
    const frames = 1000
    const samples = new Float32Array(frames * 2)
    for (let i = 0; i < frames; i++) {
      samples[i * 2] = i % 2 === 0 ? 0.5 : -0.5 // left: a square at 0.5 → −6.02 dB
      samples[i * 2 + 1] = 0 // right: silent
    }
    const [left, right] = channelRmsDb({ sampleRate: 48000, channels: 2, frames, samples })
    expect(left).toBeCloseTo(-6.02, 1)
    expect(right).toBe(Number.NEGATIVE_INFINITY)
  })

  it('gives one value per channel, however many the take has', () => {
    const samples = new Float32Array(16 * 10).fill(0.25)
    expect(channelRmsDb({ sampleRate: 48000, channels: 16, frames: 10, samples })).toHaveLength(16)
  })
})
