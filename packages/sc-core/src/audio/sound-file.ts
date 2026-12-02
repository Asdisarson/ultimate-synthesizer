/**
 * A pure-TS sound-file header probe for WAV, RF64, AIFF, AIFC and FLAC — what
 * the sampler runs on a file BEFORE scsynth reads it, so an unknown format or
 * a sample over 10 minutes is refused without a multi-GB load.
 *
 * It reads headers only, through a `ByteSource` (random-access reads), so a
 * big file costs a few small reads: WAV and AIFF chunks are walked by their
 * sizes, never loaded. No `node:*` here; the fs-backed source lives in
 * engines/samples.ts.
 *
 * The length check trusts the header's CLAIM: a tiny file whose header says
 * 11 minutes is refused, since libsndfile sizes its read from the header. A
 * length the header can't state (a streaming WAV's 0xFFFFFFFF data size, a
 * FLAC with total samples 0) is refused too. Codecs are limited to those
 * whose frame count the header bounds: PCM, float, A-law, µ-law (WAV, AIFC)
 * and FLAC, whose STREAMINFO carries the exact total. A compressed WAV/AIFC
 * codec (ADPCM, MP3 …) decodes to several times the frames its data size
 * suggests, so it is refused rather than mis-measured.
 */

/** Samples longer than this (seconds) are refused (design grill #2: 10 min). */
export const MAX_SAMPLE_SECONDS = 600
/** Real audio lives in 8–384 kHz; anything else is a corrupt or hostile header. */
export const MIN_SAMPLE_RATE = 8000
export const MAX_SAMPLE_RATE = 384_000
export const MAX_CHANNELS = 32

export type SoundFileFormat = 'wav' | 'rf64' | 'aiff' | 'aifc' | 'flac'

export interface SoundFileInfo {
  readonly format: SoundFileFormat
  readonly sampleRate: number
  readonly channels: number
  /** Sample frames the file holds (a truncated WAV: what is really there). */
  readonly frames: number
  readonly seconds: number
}

/** Random-access reads; `read` may return fewer bytes than asked at the end. */
export interface ByteSource {
  readonly size: number
  read(offset: number, length: number): Promise<Uint8Array>
}

/** A file the sampler won't load, and why (the message is for the user). */
export class SoundFileProbeError extends Error {
  override name = 'SoundFileProbeError'
}

export function bytesSource(bytes: Uint8Array): ByteSource {
  return {
    size: bytes.length,
    read: async (offset, length) =>
      bytes.subarray(Math.min(offset, bytes.length), Math.min(offset + length, bytes.length)),
  }
}

/** More chunks than any real file has: stop a crafted file from walking forever. */
const MAX_CHUNKS = 4096
const WAV_PCM = 0x0001
const WAV_FLOAT = 0x0003
const WAV_ALAW = 0x0006
const WAV_MULAW = 0x0007
const WAV_EXTENSIBLE = 0xfffe
const WAV_CODECS = new Set([WAV_PCM, WAV_FLOAT, WAV_ALAW, WAV_MULAW])
/** AIFC encodings whose frames are fixed-size: big/little-endian PCM, float, A-law, µ-law. */
const AIFC_ENCODINGS = new Set([
  'NONE',
  'twos',
  'sowt',
  'raw ',
  'in24',
  'in32',
  'fl32',
  'FL32',
  'fl64',
  'FL64',
  'alaw',
  'ALAW',
  'ulaw',
  'ULAW',
])

export async function probeSoundFile(source: ByteSource): Promise<SoundFileInfo> {
  const head = await source.read(0, 12)
  const magic = ascii(head, 0, 4)
  if (magic === 'RIFF' && ascii(head, 8, 4) === 'WAVE')
    return checked(await probeWav(source, false))
  if (magic === 'RF64' && ascii(head, 8, 4) === 'WAVE') return checked(await probeWav(source, true))
  if (magic === 'FORM' && (ascii(head, 8, 4) === 'AIFF' || ascii(head, 8, 4) === 'AIFC')) {
    return checked(await probeAiff(source, ascii(head, 8, 4) === 'AIFC'))
  }
  if (magic === 'fLaC') return checked(await probeFlac(source))
  throw new SoundFileProbeError('not a WAV, RF64, AIFF, AIFC or FLAC file')
}

interface Header {
  readonly format: SoundFileFormat
  readonly sampleRate: number
  readonly channels: number
  /** What the header says. */
  readonly claimedFrames: number
  /** What the file can hold (≤ claimed for a truncated file). */
  readonly frames: number
}

function checked(header: Header): SoundFileInfo {
  const { format, sampleRate, channels } = header
  // The duration cap is frames ÷ rate, so an absurd rate or channel count in a
  // few-KB header would otherwise pass it and have scsynth allocate gigabytes.
  if (!(channels >= 1) || channels > MAX_CHANNELS) {
    throw new SoundFileProbeError(`the file has ${channels} channels (at most ${MAX_CHANNELS})`)
  }
  if (!(sampleRate >= MIN_SAMPLE_RATE && sampleRate <= MAX_SAMPLE_RATE)) {
    throw new SoundFileProbeError(
      `the file has an unsupported sample rate (${sampleRate} Hz; ${MIN_SAMPLE_RATE}–${MAX_SAMPLE_RATE} Hz)`,
    )
  }
  const claimedSeconds = header.claimedFrames / sampleRate
  if (claimedSeconds > MAX_SAMPLE_SECONDS) {
    throw new SoundFileProbeError(
      `the file is ${minutes(claimedSeconds)} long — longer than ${MAX_SAMPLE_SECONDS / 60} min`,
    )
  }
  if (header.frames <= 0) throw new SoundFileProbeError('the file holds no audio')
  return {
    format,
    sampleRate,
    channels,
    frames: header.frames,
    seconds: header.frames / sampleRate,
  }
}

/** m:ss, rounded down to the second. */
function minutes(seconds: number): string {
  const whole = Math.floor(seconds)
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

async function probeWav(source: ByteSource, rf64: boolean): Promise<Header> {
  let fmt: {
    codec: number
    channels: number
    sampleRate: number
    blockAlign: number
    bitsPerSample: number
  } | null = null
  let ds64: { dataSize: number; sampleCount: number } | null = null
  let offset = 12
  for (let count = 0; count < MAX_CHUNKS && offset + 8 <= source.size; count++) {
    const header = await source.read(offset, 8)
    if (header.length < 8) break
    const id = ascii(header, 0, 4)
    const size = view(header).getUint32(4, true)
    const body = offset + 8
    if (id === 'ds64' && rf64) {
      const b = await readExactly(source, body, 28, 'ds64')
      const v = view(b)
      ds64 = { dataSize: u64(v, 8), sampleCount: u64(v, 16) }
    } else if (id === 'fmt ') {
      const b = await readExactly(source, body, Math.min(size, 40), 'fmt')
      if (b.length < 16) throw new SoundFileProbeError('the WAV fmt chunk is truncated')
      const v = view(b)
      let codec = v.getUint16(0, true)
      if (codec === WAV_EXTENSIBLE) {
        if (b.length < 26) throw new SoundFileProbeError('the WAV fmt chunk is truncated')
        // The real codec is the first two bytes of the SubFormat GUID.
        codec = v.getUint16(24, true)
      }
      fmt = {
        codec,
        channels: v.getUint16(2, true),
        sampleRate: v.getUint32(4, true),
        blockAlign: v.getUint16(12, true),
        bitsPerSample: v.getUint16(14, true),
      }
    } else if (id === 'data') {
      if (!fmt) throw new SoundFileProbeError('the WAV file has no fmt chunk before its data')
      if (fmt.channels < 1) throw new SoundFileProbeError(`the file has ${fmt.channels} channels`)
      if (!WAV_CODECS.has(fmt.codec)) {
        throw new SoundFileProbeError(
          `WAV codec 0x${fmt.codec.toString(16).padStart(4, '0')} is not supported (PCM, float, A-law or µ-law only)`,
        )
      }
      if (fmt.blockAlign < 1) throw new SoundFileProbeError('the WAV fmt chunk has no block size')
      // libsndfile sizes a frame from the channels and the sample width, whatever the header's
      // block size says: a header that overstates it would understate the frames counted here.
      const frameBytes = fmt.channels * Math.ceil(fmt.bitsPerSample / 8)
      if (fmt.blockAlign !== frameBytes) {
        throw new SoundFileProbeError(
          `the WAV fmt chunk's block size (${fmt.blockAlign}) does not match its channels and sample width (${frameBytes})`,
        )
      }
      let claimed = size
      if (rf64 && size === 0xffffffff) {
        if (!ds64) throw new SoundFileProbeError('the RF64 file has no ds64 chunk')
        claimed = ds64.dataSize
      } else if (size === 0xffffffff) {
        throw new SoundFileProbeError('the WAV file is of unknown length (a streaming header)')
      }
      const present = Math.max(0, Math.min(claimed, source.size - body))
      const claimedFrames =
        rf64 && ds64 && ds64.sampleCount > 0
          ? ds64.sampleCount
          : Math.floor(claimed / fmt.blockAlign)
      return {
        format: rf64 ? 'rf64' : 'wav',
        sampleRate: fmt.sampleRate,
        channels: fmt.channels,
        claimedFrames,
        frames: Math.min(claimedFrames, Math.floor(present / fmt.blockAlign)),
      }
    }
    offset = body + size + (size % 2)
  }
  throw new SoundFileProbeError(
    fmt ? 'the WAV file has no data chunk' : 'the WAV file has no fmt chunk',
  )
}

async function probeAiff(source: ByteSource, aifc: boolean): Promise<Header> {
  let offset = 12
  for (let count = 0; count < MAX_CHUNKS && offset + 8 <= source.size; count++) {
    const header = await source.read(offset, 8)
    if (header.length < 8) break
    const id = ascii(header, 0, 4)
    const size = view(header).getUint32(4, false)
    const body = offset + 8
    if (id === 'COMM') {
      const b = await readExactly(source, body, aifc ? 22 : 18, 'COMM')
      const v = view(b)
      if (aifc) {
        const encoding = ascii(b, 18, 4)
        if (!AIFC_ENCODINGS.has(encoding)) {
          throw new SoundFileProbeError(
            `AIFC encoding '${encoding}' is not supported (uncompressed, float, A-law or µ-law only)`,
          )
        }
      }
      const frames = v.getUint32(2, false)
      return {
        format: aifc ? 'aifc' : 'aiff',
        channels: v.getUint16(0, false),
        sampleRate: decodeExtended80(b.subarray(8, 18)),
        claimedFrames: frames,
        frames,
      }
    }
    offset = body + size + (size % 2)
  }
  throw new SoundFileProbeError('the AIFF file has no COMM chunk')
}

async function probeFlac(source: ByteSource): Promise<Header> {
  // The first metadata block must be STREAMINFO (type 0), 34 bytes.
  const b = await readExactly(source, 4, 4 + 34, 'STREAMINFO')
  if (((b[0] as number) & 0x7f) !== 0) {
    throw new SoundFileProbeError('the FLAC file does not start with STREAMINFO')
  }
  // From byte 10 of STREAMINFO: 20 bits rate, 3 bits channels − 1, 5 bits bps − 1, 36 bits total.
  let bits = 0n
  for (let i = 0; i < 8; i++) bits = (bits << 8n) | BigInt(b[4 + 10 + i] as number)
  const sampleRate = Number(bits >> 44n)
  const channels = Number((bits >> 41n) & 0x7n) + 1
  const total = Number(bits & 0xfffffffffn)
  if (total === 0) throw new SoundFileProbeError('the FLAC file is of unknown length')
  return { format: 'flac', sampleRate, channels, claimedFrames: total, frames: total }
}

/**
 * IEEE 754 80-bit extended, big-endian (AIFF's sample rate): sign + 15-bit
 * exponent, then a 64-bit mantissa with an explicit integer bit.
 */
export function decodeExtended80(b: Uint8Array): number {
  const v = view(b)
  const signExp = v.getUint16(0, false)
  const exponent = signExp & 0x7fff
  const hi = v.getUint32(2, false)
  const lo = v.getUint32(6, false)
  if (exponent === 0 && hi === 0 && lo === 0) return 0
  if (exponent === 0x7fff) return Number.NaN
  const value = (hi * 2 ** 32 + lo) * 2 ** (exponent - 16383 - 63)
  return signExp & 0x8000 ? -value : value
}

async function readExactly(
  source: ByteSource,
  offset: number,
  length: number,
  what: string,
): Promise<Uint8Array> {
  const b = await source.read(offset, length)
  if (b.length < length) throw new SoundFileProbeError(`the file's ${what} is truncated`)
  return b
}

function view(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength)
}

function u64(v: DataView, offset: number): number {
  return v.getUint32(offset, true) + v.getUint32(offset + 4, true) * 2 ** 32
}

function ascii(b: Uint8Array, offset: number, length: number): string {
  let out = ''
  for (let i = offset; i < offset + length && i < b.length; i++) {
    out += String.fromCharCode(b[i] as number)
  }
  return out
}
