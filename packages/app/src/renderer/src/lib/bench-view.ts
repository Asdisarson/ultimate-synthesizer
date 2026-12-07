/**
 * The Bench view's words and small sums (#236): a Bench param as the panel's
 * knob reads one, what a module is called in a chain that may hold two of a
 * kind, where a connection goes, and what a waiting modulator may be connected
 * to. Pure.
 */
import {
  type BenchConnection,
  type BenchParamSpec,
  type BenchPatch,
  closesLoop,
  type ModuleType,
  moduleSpec,
  paramSpec,
} from '@usyn/sc-core/bench'
import type { ParamDef, ParamUnit } from '@usyn/sc-core/engines'

/** The units the catalog implies, by param id; everything else is a plain number. */
const UNITS: Readonly<Record<string, ParamUnit>> = {
  freq: 'Hz',
  damp: 'Hz',
  time: 's',
  attack: 's',
  decay: 's',
  smooth: 's',
  shift: 'st',
  pitch: 'note',
}
/** Ids that mean another thing on one module. */
const UNITS_BY_MODULE: Readonly<Record<string, ParamUnit>> = {
  'agitate.rate': 'Hz',
  'peak.rate': 'Hz',
  'play.rate': 'x',
  'play.ratio': 'x',
}
/** Whole numbers. */
const INTS = new Set(['gen.count', 'comb.pitch'])

export function benchParamDef(type: ModuleType, spec: BenchParamSpec): ParamDef {
  const key = `${type}.${spec.id}`
  const int = INTS.has(key)
  const unit =
    UNITS_BY_MODULE[key] ??
    UNITS[spec.id] ??
    (spec.min === 0 && spec.max === 1 ? ('%' as const) : ('' as const))
  return {
    id: spec.id,
    label: spec.label,
    group: 'tone',
    kind: int ? 'int' : 'continuous',
    min: spec.min,
    max: spec.max,
    default: spec.default,
    step: int ? 1 : 0.001,
    curve: spec.curve === 'exp' && spec.min > 0 ? 'exp' : 'lin',
    unit,
    scope: 'live',
  }
}

/** A connection's depth as a knob: −200 % to 200 % of the target's range. */
export const DEPTH_DEF: ParamDef = {
  id: 'depth',
  label: 'Depth',
  group: 'tone',
  kind: 'continuous',
  min: -2,
  max: 2,
  default: 1,
  step: 0.001,
  curve: 'lin',
  unit: '%',
  scope: 'live',
}

/** The Bench's level into the mix, and an engine's amount into the Bench. */
export const LEVEL_DEF: ParamDef = { ...DEPTH_DEF, id: 'level', label: 'Level', min: 0, max: 2 }
export const INPUT_DEF: ParamDef = {
  ...DEPTH_DEF,
  id: 'toBench',
  label: 'To Bench',
  min: 0,
  max: 1,
  default: 0,
}

/** A module's type by its id, or null when the patch has none. */
export function moduleType(patch: BenchPatch, id: string): ModuleType | null {
  return (
    patch.processors.find((processor) => processor.id === id)?.type ??
    patch.modulators.find((modulator) => modulator.id === id)?.type ??
    null
  )
}

/** "Comb", or "Comb 2" for the second of its kind in the patch. */
export function moduleTitle(patch: BenchPatch, id: string): string {
  const type = moduleType(patch, id)
  if (type === null) return id
  const label = moduleSpec(type).label
  const peers = [...patch.processors, ...patch.modulators].filter((m) => m.type === type)
  if (peers.length < 2) return label
  return `${label} ${peers.findIndex((m) => m.id === id) + 1}`
}

/** "Comb · Decay": where a connection goes. */
export function connectionTarget(patch: BenchPatch, connection: BenchConnection): string {
  const type = moduleType(patch, connection.to.module)
  if (type === null) return connection.to.param
  return `${moduleTitle(patch, connection.to.module)} · ${paramSpec(type, connection.to.param).label}`
}

/** The connections that move `module`'s `param`. */
export function connectionsOn(
  patch: BenchPatch,
  module: string,
  param: string,
): readonly BenchConnection[] {
  return patch.connections.filter((c) => c.to.module === module && c.to.param === param)
}

/** May the modulator `from` be connected to a param of `module`? Not to itself, and no loop. */
export function mayConnect(patch: BenchPatch, from: string, module: string): boolean {
  if (from === module) return false
  if (patch.processors.some((processor) => processor.id === module)) return true
  return !closesLoop(patch.connections, from, module)
}

/** A level in dB for a read-out; −∞ under −90. */
export function levelText(amplitude: number): string {
  if (!(amplitude > 0)) return '−∞'
  const db = 20 * Math.log10(amplitude)
  return db < -90 ? '−∞' : `${db.toFixed(1).replace('-', '−')} dB`
}
