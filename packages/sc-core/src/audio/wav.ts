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
      format = view.getUint16(body, true)
      channels = view.getUint16(body + 2, true)
      sampleRate = view.getUint32(body + 4, true)
      bitsPerSample = view.getUint16(body + 14, true)
      if (format === WAVE_FORMAT_EXTENSIBLE && chunkSize >= 40) {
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
