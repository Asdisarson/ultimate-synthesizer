/** Minimal RIFF/WAVE reader: PCM 16/24/32-bit int and 32/64-bit float, mono+. */
export interface WavData {
  readonly sampleRate: number
  readonly channels: number
  readonly frames: number
  /** Interleaved samples normalized to -1..1. */
  readonly samples: Float32Array
}

const WAVE_FORMAT_PCM = 1
const WAVE_FORMAT_IEEE_FLOAT = 3
const WAVE_FORMAT_EXTENSIBLE = 0xfffe

export function decodeWav(buf: Uint8Array): WavData {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  if (ascii(buf, 0, 4) !== 'RIFF' || ascii(buf, 8, 4) !== 'WAVE') {
    throw new Error('not a RIFF/WAVE file')
  }

  let format = 0
  let channels = 0
  let sampleRate = 0
  let bitsPerSample = 0
  let dataOffset = -1
  let dataLength = 0

  let offset = 12
  while (offset + 8 <= buf.length) {
    const chunkId = ascii(buf, offset, 4)
    const chunkSize = view.getUint32(offset + 4, true)
    const body = offset + 8
    if (chunkId === 'fmt ') {
      if (chunkSize < 16 || body + 16 > buf.length) throw new Error('WAV fmt chunk is truncated')
      format = view.getUint16(body, true)
      channels = view.getUint16(body + 2, true)
      sampleRate = view.getUint32(body + 4, true)
      bitsPerSample = view.getUint16(body + 14, true)
      if (format === WAVE_FORMAT_EXTENSIBLE && chunkSize >= 40 && body + 26 <= buf.length) {
        // The real format lives in the first two bytes of the SubFormat GUID.
        format = view.getUint16(body + 24, true)
      }
    } else if (chunkId === 'data') {
      dataOffset = body
      dataLength = Math.min(chunkSize, buf.length - body)
    }
    offset = body + chunkSize + (chunkSize % 2)
  }

  if (dataOffset < 0) throw new Error('WAV file has no data chunk')
  if (channels < 1 || sampleRate <= 0) throw new Error('WAV file has an invalid fmt chunk')

  // Before anything is sized by it: a format this reader has no branch for below.
  const known =
    (format === WAVE_FORMAT_PCM && [16, 24, 32].includes(bitsPerSample)) ||
    (format === WAVE_FORMAT_IEEE_FLOAT && [32, 64].includes(bitsPerSample))
  if (!known) throw new Error(`unsupported WAV format ${format} / ${bitsPerSample}-bit`)

  const bytesPerSample = bitsPerSample / 8
  const totalSamples = Math.floor(dataLength / bytesPerSample)
  const samples = new Float32Array(totalSamples)

  if (format === WAVE_FORMAT_PCM && bitsPerSample === 16) {
    for (let i = 0; i < totalSamples; i++) {
      samples[i] = view.getInt16(dataOffset + i * 2, true) / 32768
    }
  } else if (format === WAVE_FORMAT_PCM && bitsPerSample === 24) {
    for (let i = 0; i < totalSamples; i++) {
      const base = dataOffset + i * 3
      let value =
        (buf[base] as number) | ((buf[base + 1] as number) << 8) | ((buf[base + 2] as number) << 16)
      if (value >= 0x800000) value -= 0x1000000
      samples[i] = value / 8388608
    }
  } else if (format === WAVE_FORMAT_PCM && bitsPerSample === 32) {
    for (let i = 0; i < totalSamples; i++) {
      samples[i] = view.getInt32(dataOffset + i * 4, true) / 2147483648
    }
  } else if (format === WAVE_FORMAT_IEEE_FLOAT && bitsPerSample === 32) {
    for (let i = 0; i < totalSamples; i++) {
      samples[i] = view.getFloat32(dataOffset + i * 4, true)
    }
  } else if (format === WAVE_FORMAT_IEEE_FLOAT && bitsPerSample === 64) {
    for (let i = 0; i < totalSamples; i++) {
      samples[i] = view.getFloat64(dataOffset + i * 8, true)
    }
  } else {
    throw new Error(`unsupported WAV format ${format} / ${bitsPerSample}-bit`)
  }

  return {
    sampleRate,
    channels,
    frames: Math.floor(totalSamples / channels),
    samples,
  }
}

function ascii(buf: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...buf.subarray(offset, offset + length))
}

/** Mono 16-bit PCM WAV bytes from samples in −1..1 (clamped): test fixtures and generated samples. */
export function encodeWav16(samples: Float32Array, sampleRate: number): Uint8Array {
  const dataBytes = samples.length * 2
  const out = new Uint8Array(44 + dataBytes)
  const view = new DataView(out.buffer)
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) out[offset + i] = value.charCodeAt(i)
  }
  text(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  text(8, 'WAVE')
  text(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, WAVE_FORMAT_PCM, true)
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true) // byte rate
  view.setUint16(32, 2, true) // block align
  view.setUint16(34, 16, true)
  text(36, 'data')
  view.setUint32(40, dataBytes, true)
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] as number))
    view.setInt16(44 + i * 2, Math.round(s * 32767), true)
  }
  return out
}

/** A mono sine as 16-bit WAV bytes. */
export function sineWav(opts: {
  readonly freq: number
  readonly seconds: number
  readonly sampleRate?: number
  readonly amp?: number
}): Uint8Array {
  const rate = opts.sampleRate ?? 44_100
  const amp = opts.amp ?? 0.5
  const samples = new Float32Array(Math.round(opts.seconds * rate))
  for (let i = 0; i < samples.length; i++) {
    samples[i] = amp * Math.sin((2 * Math.PI * opts.freq * i) / rate)
  }
  return encodeWav16(samples, rate)
}
