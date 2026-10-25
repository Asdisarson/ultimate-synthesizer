/**
 * How a param reads on the panel: its value as text under the knob (Hz↔kHz,
 * ms↔s, dB, %, st…), and whether its arc starts from zero. Where a value sits
 * on the knob, and the values it may hold, is param-math.ts.
 */
import type { ParamDef } from '@usyn/sc-core/engines'
import { toNorm } from './param-math.js'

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
