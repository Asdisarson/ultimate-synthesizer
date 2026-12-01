/**
 * How a param reads on the panel: its value as text under the knob (Hz↔kHz,
 * ms↔s, dB, %, st…), and whether its arc starts from zero. Where a value sits
 * on the knob, and the values it may hold, is sc-core's param-math (`@usyn/sc-core/engines`).
 */
import { type ParamDef, quantize, toNorm } from '@usyn/sc-core/engines'

const MINUS = '−'
const NOTE_NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'] as const

/** A range that straddles zero draws its arc from zero (a dB trim still fills from the bottom). */
export function isBipolar(param: ParamDef): boolean {
  return param.min < 0 && param.max > 0 && param.unit !== 'dB'
}

/** Where the value arc starts, 0..1. */
export function zeroNorm(param: ParamDef): number {
  return isBipolar(param) ? toNorm(param, 0) : 0
}

/** MIDI note → name, C4 = 60 (the musical-typing convention). */
export function noteName(midi: number): string {
  const note = Math.round(midi)
  const octave = Math.floor(note / 12) - 1
  const name = NOTE_NAMES[((note % 12) + 12) % 12]
  return `${name}${octave < 0 ? `${MINUS}${-octave}` : octave}`
}

/** `digits` decimals, typographic minus, and a plus sign when `signed` and positive. */
function num(value: number, digits: number, signed = false): string {
  const text = Math.abs(value).toFixed(digits)
  if (Number(text) === 0) return text
  if (value < 0) return `${MINUS}${text}`
  return signed ? `+${text}` : text
}

function decimalsForStep(step: number): number {
  if (step >= 1) return 0
  return Math.min(3, Math.max(0, Math.ceil(-Math.log10(step) - 1e-9)))
}

/** One display band: values below `below` (in the param's own unit) show `scale`d to `digits`. */
interface Band {
  readonly below: number
  readonly scale: number
  readonly digits: number
  readonly unit: string
}

const HZ_BANDS: readonly Band[] = [
  { below: 10, scale: 1, digits: 2, unit: 'Hz' },
  { below: 100, scale: 1, digits: 1, unit: 'Hz' },
  { below: 1000, scale: 1, digits: 0, unit: 'Hz' },
  { below: 10_000, scale: 1e-3, digits: 2, unit: 'kHz' },
  { below: Number.POSITIVE_INFINITY, scale: 1e-3, digits: 1, unit: 'kHz' },
]

const SECOND_BANDS: readonly Band[] = [
  { below: 0.01, scale: 1000, digits: 1, unit: 'ms' },
  { below: 1, scale: 1000, digits: 0, unit: 'ms' },
  { below: 10, scale: 1, digits: 2, unit: 's' },
  { below: Number.POSITIVE_INFINITY, scale: 1, digits: 1, unit: 's' },
]

/**
 * The first band the value still sits below once it is rounded the way that
 * band shows it — so 9 999 Hz reads "10.0 kHz", not "10.00 kHz", and 999.6 Hz
 * reads "1.00 kHz", not "1000 Hz".
 */
function banded(value: number, bands: readonly Band[]): string {
  const magnitude = Math.abs(value)
  const band =
    bands.find(({ below, scale, digits }) => {
      const shown = Number((magnitude * scale).toFixed(digits)) / scale
      return shown < below
    }) ?? bands[bands.length - 1]
  if (!band) return num(value, 0)
  return `${num(value * band.scale, band.digits)} ${band.unit}`
}

/** A param value as the panel shows it under the knob. */
export function formatParamValue(param: ParamDef, value: number): string {
  const signed = isBipolar(param)
  if (param.kind === 'toggle') return value >= 0.5 ? 'On' : 'Off'
  if (param.kind === 'choice') return param.choices?.[Math.round(value)] ?? String(value)
  switch (param.unit) {
    case 'note':
      return noteName(value)
    case 'Hz':
      return banded(value, HZ_BANDS)
    case 's':
      return banded(value, SECOND_BANDS)
    case 'dB':
      return `${num(value, 1, true)} dB`
    case '%':
      return `${num(value * 100, 0, signed)}%`
    case 'st':
      return `${num(value, 2, signed)} st`
    case 'ct':
      return `${num(value, 1, signed)} ct`
    case 'oct':
      return `${num(value, 2, signed)} oct`
    case 'x':
      return `${num(value, 2, signed)}×`
    case '/s':
      return `${num(value, value >= 10 ? 0 : 1)}/s`
    default:
      return param.kind === 'int' ? num(value, 0) : num(value, decimalsForStep(param.step), signed)
  }
}

const NOTE_STEPS: Readonly<Record<string, number>> = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 }

/** "c4", "f#3", "bb2" → a MIDI note (C4 = 60), or null. */
function parseNote(text: string): number | null {
  const match = /^([a-g])([#♯b♭]?)(-?\d+)$/.exec(text)
  if (!match) return null
  const step = NOTE_STEPS[match[1] as string] as number
  const shift = match[2] === '#' || match[2] === '♯' ? 1 : match[2] ? -1 : 0
  return (Number(match[3]) + 1) * 12 + step + shift
}

/**
 * A value typed for a param (#213), as the panel would show it or shorter:
 * "2.5k" and "2500 Hz" for a frequency, "120 ms" and "0.12 s" for a time, "40"
 * and "40%" for an amount, "−6" for a trim, "c4" for a note. A bare number is
 * read in the unit the panel shows for it (2 on a frequency is 2 Hz, 2k is
 * 2 kHz; on a time it is milliseconds while the knob reads in ms, seconds once
 * `current` reads a second or more). Clamped to the param's range and quantized like a drag.
 * Null for text that is no value, and for a switch or a choice.
 */
export function parseParamValue(param: ParamDef, input: string, current?: number): number | null {
  if (param.kind === 'toggle' || param.kind === 'choice') return null
  const text = input.trim().toLowerCase().replace(/−/g, '-').replace(/,/g, '.').replace(/\s+/g, '')
  if (text === '') return null
  if (param.unit === 'note') {
    const note = parseNote(text)
    if (note !== null) return clampTo(param, note)
  }
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))([a-z%×/]*)$/.exec(text)
  if (!match) return null
  const number = Number(match[1])
  const suffix = match[2] as string
  if (!Number.isFinite(number)) return null
  let value = number
  switch (param.unit) {
    case 'Hz':
      if (suffix === 'k' || suffix === 'khz') value = number * 1000
      else if (suffix !== '' && suffix !== 'hz') return null
      break
    case 's':
      // A bare number is in the unit the knob shows now: seconds once it reads "2.50 s".
      if (suffix === 's' || (suffix === '' && current !== undefined && Math.abs(current) >= 1)) {
        value = number
      } else if (suffix === '' || suffix === 'ms') value = number / 1000
      else return null
      break
    case '%':
      if (suffix !== '' && suffix !== '%') return null
      value = number / 100
      break
    default:
      break
  }
  return clampTo(param, value)
}

function clampTo(param: ParamDef, value: number): number {
  return quantize(param, Math.min(param.max, Math.max(param.min, value)))
}
