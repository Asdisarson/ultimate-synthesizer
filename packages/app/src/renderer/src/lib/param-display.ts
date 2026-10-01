/**
 * Display helpers for the static instrument shell: where a param's value sits
 * on its knob, and how its value reads. Deliberately small — the knob/param
 * math ticket (#22) owns fromNorm, step quantizing and the rest.
 */
import type { ParamDef } from '@usyn/sc-core/engines'

const MINUS = '−'
const NOTE_NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'] as const

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

/** The value's position on the knob, 0..1 — geometric for `exp` params. */
export function toNorm(param: ParamDef, value: number): number {
  if (!Number.isFinite(value)) return 0
  if (param.curve === 'exp') {
    if (value <= param.min) return 0
    return clamp01(Math.log(value / param.min) / Math.log(param.max / param.min))
  }
  return clamp01((value - param.min) / (param.max - param.min))
}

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

function formatHz(value: number): string {
  if (value >= 10_000) return `${num(value / 1000, 1)} kHz`
  if (value >= 1000) return `${num(value / 1000, 2)} kHz`
  if (value >= 100) return `${num(value, 0)} Hz`
  if (value >= 10) return `${num(value, 1)} Hz`
  return `${num(value, 2)} Hz`
}

function formatSeconds(value: number): string {
  if (value >= 10) return `${num(value, 1)} s`
  if (value >= 1) return `${num(value, 2)} s`
  const ms = value * 1000
  return ms < 10 ? `${num(ms, 1)} ms` : `${num(ms, 0)} ms`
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
      return formatHz(value)
    case 's':
      return formatSeconds(value)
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
