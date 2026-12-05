import { describe, expect, it } from 'vitest'
import {
  bytesSource,
  decodeExtended80,
  MAX_SAMPLE_SECONDS,
  probeSoundFile,
  type SoundFileInfo,
  SoundFileProbeError,
} from './sound-file.js'

/**
 * The pure-TS sound-file header probe: WAV, RF64, AIFF, AIFC and FLAC headers
 * built byte by byte, so every field the probe reads is pinned.
 */

const ascii = (text: string): number[] => [...text].map((c) => c.charCodeAt(0))
const u16le = (v: number): number[] => [v & 0xff, (v >>> 8) & 0xff]
const u32le = (v: number): number[] => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, v >>> 24]
const u64le = (v: number): number[] => [...u32le(v % 2 ** 32), ...u32le(Math.floor(v / 2 ** 32))]
const u16be = (v: number): number[] => u16le(v).reverse()
const u32be = (v: number): number[] => u32le(v).reverse()

function chunk(id: string, body: number[], le = true): number[] {
  const size = le ? u32le(body.length) : u32be(body.length)
  return [...ascii(id), ...size, ...body, ...(body.length % 2 ? [0] : [])]
}

interface WavSpec {
  format?: number
  channels?: number
  sampleRate?: number
  bits?: number
  /** Bytes of sample data actually present. */
  dataBytes?: number
  /** What the data chunk's size field claims (default: dataBytes). */
  claimedDataBytes?: number
  /** Chunks before fmt (LIST, JUNK…). */
  before?: number[]
  extensibleSubFormat?: number
  /** What the fmt chunk claims as the block size (default: channels × bytes per sample). */
  blockAlign?: number
}

function fmtBody(spec: WavSpec): number[] {
  const channels = spec.channels ?? 1
  const bits = spec.bits ?? 16
  const rate = spec.sampleRate ?? 44_100
  const blockAlign = spec.blockAlign ?? (channels * bits) / 8
  const base = [
    ...u16le(spec.format ?? 1),
    ...u16le(channels),
    ...u32le(rate),
    ...u32le(rate * blockAlign),
    ...u16le(blockAlign),
    ...u16le(bits),
  ]
  if (spec.extensibleSubFormat === undefined) return base
  // cbSize 22, validBits, channel mask, then the SubFormat GUID (format code first).
  return [
    ...base,
    ...u16le(22),
    ...u16le(bits),
    ...u32le(0),
    ...u16le(spec.extensibleSubFormat),
    ...new Array(14).fill(0),
  ]
}

function wav(spec: WavSpec = {}): Uint8Array {
  const dataBytes = spec.dataBytes ?? 4410 * 2
  const data = [
    ...ascii('data'),
    ...u32le(spec.claimedDataBytes ?? dataBytes),
    ...new Array(dataBytes).fill(0),
  ]
  const body = [...ascii('WAVE'), ...(spec.before ?? []), ...chunk('fmt ', fmtBody(spec)), ...data]
  return new Uint8Array([...ascii('RIFF'), ...u32le(body.length), ...body])
}

function rf64(frames: number, dataBytesPresent = 64): Uint8Array {
  const ds64 = chunk('ds64', [...u64le(0), ...u64le(frames * 2), ...u64le(frames), ...u32le(0)])
  const data = [...ascii('data'), ...u32le(0xffffffff), ...new Array(dataBytesPresent).fill(0)]
  const body = [...ascii('WAVE'), ...ds64, ...chunk('fmt ', fmtBody({})), ...data]
  return new Uint8Array([...ascii('RF64'), ...u32le(0xffffffff), ...body])
}

/** 80-bit IEEE 754 extended, big-endian — AIFF's sample-rate field. */
function extended80(value: number): number[] {
  if (value === 0) return new Array(10).fill(0)
  const exponent = Math.floor(Math.log2(value))
  const mantissa = value / 2 ** exponent // 1 ≤ m < 2
  const hi = Math.floor(mantissa * 2 ** 31)
  const lo = Math.floor((mantissa * 2 ** 31 - hi) * 2 ** 32)
  return [...u16be(exponent + 16383), ...u32be(hi), ...u32be(lo)]
}

function aiff(opts: {
  frames: number
  channels?: number
  sampleRate?: number
  compression?: string
}): Uint8Array {
  const aifc = opts.compression !== undefined
  const comm = [
    ...u16be(opts.channels ?? 1),
    ...u32be(opts.frames),
    ...u16be(16),
    ...extended80(opts.sampleRate ?? 48_000),
    ...(aifc ? [...ascii(opts.compression as string), 0, 0] : []),
  ]
  const ssnd = chunk('SSND', [...u32be(0), ...u32be(0), 0, 0, 0, 0], false)
  const body = [...ascii(aifc ? 'AIFC' : 'AIFF'), ...chunk('COMM', comm, false), ...ssnd]
  return new Uint8Array([...ascii('FORM'), ...u32be(body.length), ...body])
}

function flac(opts: { sampleRate: number; channels: number; totalSamples: number }): Uint8Array {
  // STREAMINFO: block sizes (2+2), frame sizes (3+3), then 20 bits rate, 3 bits
  // channels − 1, 5 bits bps − 1, 36 bits total samples, then the 16-byte MD5.
  const bps = 16
  let bits = BigInt(opts.sampleRate)
  bits = (bits << 3n) | BigInt(opts.channels - 1)
  bits = (bits << 5n) | BigInt(bps - 1)
  bits = (bits << 36n) | BigInt(opts.totalSamples)
  const packed: number[] = []
  for (let i = 7; i >= 0; i--) packed.push(Number((bits >> BigInt(i * 8)) & 0xffn))
  const info = [
    ...u16be(4096),
    ...u16be(4096),
    0,
    0,
    0,
    0,
    0,
    0,
    ...packed,
    ...new Array(16).fill(0),
  ]
  return new Uint8Array([...ascii('fLaC'), 0x80, 0, 0, info.length, ...info])
}

const probe = (bytes: Uint8Array): Promise<SoundFileInfo> => probeSoundFile(bytesSource(bytes))

async function rejection(bytes: Uint8Array): Promise<SoundFileProbeError> {
  const err = await probe(bytes).then(
    () => null,
    (e: unknown) => e,
  )
  expect(err).toBeInstanceOf(SoundFileProbeError)
  return err as SoundFileProbeError
}

describe('probeSoundFile: WAV', () => {
  it('refuses a block size that is not the channels times the sample width', async () => {
    // A header that overstates it would count few frames for data libsndfile reads as many.
    await expect(probe(wav({ bits: 8, blockAlign: 65_535, dataBytes: 4096 }))).rejects.toThrow(
      /block size \(65535\) does not match/,
    )
  })

  it('reads a PCM WAV: format, rate, channels, frames, seconds', async () => {
    expect(await probe(wav({ sampleRate: 44_100, channels: 1, dataBytes: 44_100 * 2 }))).toEqual({
      format: 'wav',
      sampleRate: 44_100,
      channels: 1,
      frames: 44_100,
      seconds: 1,
    })
  })

  it('counts frames by the block size: stereo 24-bit', async () => {
    const info = await probe(wav({ channels: 2, bits: 24, sampleRate: 48_000, dataBytes: 600 }))
    expect(info).toMatchObject({ channels: 2, frames: 100 })
  })

  it('walks past LIST/JUNK chunks (odd-sized ones padded) to find fmt and data', async () => {
    const before = [...chunk('JUNK', new Array(27).fill(1)), ...chunk('LIST', ascii('INFOabcd'))]
    expect(await probe(wav({ before, dataBytes: 200 }))).toMatchObject({ frames: 100 })
  })

  it('accepts float, A-law, µ-law and WAVE_FORMAT_EXTENSIBLE PCM/float', async () => {
    expect((await probe(wav({ format: 3, bits: 32, dataBytes: 400 }))).frames).toBe(100)
    expect((await probe(wav({ format: 6, bits: 8, dataBytes: 100 }))).frames).toBe(100)
    expect((await probe(wav({ format: 7, bits: 8, dataBytes: 100 }))).frames).toBe(100)
    const extensible = wav({ format: 0xfffe, extensibleSubFormat: 3, bits: 32, dataBytes: 400 })
    expect((await probe(extensible)).frames).toBe(100)
  })

  it('refuses compressed WAV codecs: their frame count is not bounded by the header', async () => {
    // IMA ADPCM decodes to ~4× the frames its data size suggests — no duration check holds.
    expect((await rejection(wav({ format: 0x11, bits: 4, dataBytes: 100 }))).message).toMatch(
      /WAV codec 0x0011/,
    )
    const ext = wav({ format: 0xfffe, extensibleSubFormat: 0x55, dataBytes: 100 })
    expect((await rejection(ext)).message).toMatch(/WAV codec 0x0055/)
  })

  it('rejects a WAV whose header claims more than 10 minutes, however small the file', async () => {
    // 11 min of 16-bit mono at 44.1 kHz claimed; 10 bytes present.
    const claimed = 11 * 60 * 44_100 * 2
    const err = await rejection(wav({ dataBytes: 10, claimedDataBytes: claimed }))
    expect(err.message).toMatch(/11:00.*longer than 10 min/)
    expect(MAX_SAMPLE_SECONDS).toBe(600)
  })

  it('takes a header claiming exactly 10 minutes (and reports the frames present)', async () => {
    const claimed = 600 * 8000 * 2
    const info = await probe(wav({ sampleRate: 8000, dataBytes: 10, claimedDataBytes: claimed }))
    expect(info.frames).toBe(5)
    const full = await probe(wav({ sampleRate: 8000, bits: 8, dataBytes: 600 * 8000 }))
    expect(full.seconds).toBe(600)
  })

  it('refuses a rate or channel count no real audio has — a few-KB header must not ask for GBs', async () => {
    // 600 s is under the cap only because the rate is absurd: scsynth would allocate it all.
    const hugeRate = wav({ sampleRate: 4_000_000_000, dataBytes: 16, claimedDataBytes: 2 ** 31 })
    await expect(probe(hugeRate)).rejects.toThrow(/unsupported sample rate/)
    await expect(probe(wav({ sampleRate: 4000, dataBytes: 16 }))).rejects.toThrow(
      /unsupported sample rate/,
    )
    await expect(probe(wav({ channels: 33, dataBytes: 66 }))).rejects.toThrow(/33 channels/)
    await expect(
      probe(flac({ sampleRate: 1_048_575, channels: 8, totalSamples: 600 * 1_048_575 })),
    ).rejects.toThrow(/unsupported sample rate/)
    // The edges themselves are real audio.
    await expect(probe(wav({ sampleRate: 384_000, dataBytes: 16 }))).resolves.toMatchObject({
      sampleRate: 384_000,
    })
    await expect(probe(wav({ channels: 32, dataBytes: 64 }))).resolves.toMatchObject({
      channels: 32,
    })
  })

  it('a truncated WAV reports the frames the file holds (libsndfile loads its real count)', async () => {
    const info = await probe(wav({ dataBytes: 200, claimedDataBytes: 4000 }))
    expect(info.frames).toBe(100)
  })

  it('rejects a WAV with no frames, no data chunk, or no fmt chunk', async () => {
    expect((await rejection(wav({ dataBytes: 0 }))).message).toMatch(/no audio/)
    const noData = new Uint8Array([
      ...ascii('RIFF'),
      ...u32le(4 + 24),
      ...ascii('WAVE'),
      ...chunk('fmt ', fmtBody({})),
    ])
    expect((await rejection(noData)).message).toMatch(/no data chunk/)
    const noFmt = new Uint8Array([
      ...ascii('RIFF'),
      ...u32le(12),
      ...ascii('WAVE'),
      ...ascii('data'),
      ...u32le(0),
    ])
    expect((await rejection(noFmt)).message).toMatch(/no fmt chunk/)
  })

  it('rejects an unknown length (a streaming header) and an invalid fmt', async () => {
    expect((await rejection(wav({ claimedDataBytes: 0xffffffff }))).message).toMatch(
      /unknown length/,
    )
    expect((await rejection(wav({ channels: 0 }))).message).toMatch(/channels/)
    expect((await rejection(wav({ sampleRate: 0 }))).message).toMatch(/sample rate/)
  })
})

describe('probeSoundFile: RF64', () => {
  it('takes the frame count from ds64', async () => {
    expect(await probe(rf64(32))).toMatchObject({ format: 'rf64', frames: 32, channels: 1 })
  })

  it('rejects an RF64 claiming more than 10 minutes', async () => {
    expect((await rejection(rf64(601 * 44_100))).message).toMatch(/longer than 10 min/)
  })
})

describe('probeSoundFile: AIFF / AIFC', () => {
  it('reads COMM: frames, channels and the 80-bit sample rate', async () => {
    expect(await probe(aiff({ frames: 48_000, channels: 2, sampleRate: 48_000 }))).toEqual({
      format: 'aiff',
      sampleRate: 48_000,
      channels: 2,
      frames: 48_000,
      seconds: 1,
    })
  })

  it('reads AIFC with an uncompressed or float encoding, and refuses compressed ones', async () => {
    expect((await probe(aiff({ frames: 10, compression: 'sowt' }))).format).toBe('aifc')
    expect((await probe(aiff({ frames: 10, compression: 'fl32' }))).frames).toBe(10)
    expect((await rejection(aiff({ frames: 10, compression: 'ima4' }))).message).toMatch(
      /AIFC encoding 'ima4'/,
    )
  })

  it('rejects an AIFF claiming more than 10 minutes', async () => {
    expect((await rejection(aiff({ frames: 601 * 48_000 }))).message).toMatch(/longer than 10 min/)
  })

  it('decodes 80-bit extended floats', () => {
    for (const rate of [8000, 11_025, 22_050, 44_100, 48_000, 88_200, 96_000, 192_000]) {
      expect(decodeExtended80(new Uint8Array(extended80(rate)))).toBe(rate)
    }
    expect(decodeExtended80(new Uint8Array(10))).toBe(0)
  })
})

describe('probeSoundFile: FLAC', () => {
  it('reads STREAMINFO: rate, channels, the 36-bit total', async () => {
    const info = await probe(flac({ sampleRate: 96_000, channels: 2, totalSamples: 96_000 * 3 }))
    expect(info).toEqual({
      format: 'flac',
      sampleRate: 96_000,
      channels: 2,
      frames: 288_000,
      seconds: 3,
    })
  })

  it('rejects a FLAC over 10 minutes, and one of unknown length', async () => {
    const long = flac({ sampleRate: 44_100, channels: 1, totalSamples: 44_100 * 601 })
    expect((await rejection(long)).message).toMatch(/longer than 10 min/)
    const unknown = flac({ sampleRate: 44_100, channels: 1, totalSamples: 0 })
    expect((await rejection(unknown)).message).toMatch(/unknown length/)
  })
})

describe('probeSoundFile: not a sound file', () => {
  it('rejects text, random bytes, an empty file and a truncated header', async () => {
    const text = new TextEncoder().encode('hello, this is not audio at all\n')
    expect((await rejection(text)).message).toMatch(/not a WAV, RF64, AIFF, AIFC or FLAC file/)
    expect((await rejection(new Uint8Array(0))).message).toMatch(/not a WAV/)
    const random = Uint8Array.from({ length: 512 }, (_, i) => (i * 7919) % 251)
    expect((await rejection(random)).message).toMatch(/not a WAV/)
    expect((await rejection(wav().slice(0, 30))).message).toMatch(/no data chunk|truncated/)
    expect((await rejection(new Uint8Array(ascii('fLaC')))).message).toMatch(/truncated/)
  })

  it('rejects a chunk size that points past the end without looping', async () => {
    const bytes = wav({ before: [...ascii('JUNK'), ...u32le(0x7fffffff)] })
    expect((await rejection(bytes)).message).toMatch(/no fmt chunk|no data chunk/)
  })
})
