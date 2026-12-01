/**
 * The mixer view's words and lookups (#96): how a modulation source and a
 * target read, which targets an assignment can take, the assignment on a
 * target, and the ring a modulated knob wears.
 */
import {
  type Assignment,
  BUS_CHAINS,
  type BusChainId,
  ENGINES,
  type EngineId,
  getEngine,
  type InsertOwner,
  insertParamSpecs,
  isBusChain,
  isPick,
  LFO_COUNT,
  MACRO_COUNT,
  type MixState,
  type ModSource,
  type ModTarget,
  type ModulationState,
  STRIP_MOD_CONTROLS,
  type StripModControl,
  type StripState,
  sourceIsUnipolar,
  targetKey,
  toNorm,
} from '@usyn/sc-core/engines'
import type { KnobFaceProps } from '../components/KnobFace.js'
import { INSERT_SHORT, insertParam, stripParam } from './mixer-params.js'

const STRIP_CONTROL_LABELS: Readonly<Record<StripModControl, string>> = {
  levelDb: 'Level',
  pan: 'Pan',
  sendReverb: 'Reverb send',
  sendDelay: 'Delay send',
  sendDrive: 'Drive send',
}

/** `LFO 1`, `Follower`, `Macro 3`. */
export function sourceLabel(source: ModSource): string {
  switch (source.kind) {
    case 'lfo':
      return `LFO ${source.index + 1}`
    case 'follower':
      return 'Follower'
    case 'macro':
      return `Macro ${source.index + 1}`
  }
}

/** `L1`, `Fol`, `M3`: the pill on an assignment. */
export function sourceShort(source: ModSource): string {
  switch (source.kind) {
    case 'lfo':
      return `L${source.index + 1}`
    case 'follower':
      return 'Fol'
    case 'macro':
      return `M${source.index + 1}`
  }
}

/** A chain owner's name: an engine's label, or a return's or the master's (#190). */
export const BUS_CHAIN_LABELS: Readonly<Record<BusChainId, string>> = {
  reverb: 'Reverb',
  delay: 'Delay',
  drive: 'Drive',
  master: 'Master',
}

export function ownerLabel(owner: InsertOwner): string {
  return isBusChain(owner) ? BUS_CHAIN_LABELS[owner] : getEngine(owner).label
}

/** `FM · Index`, `FM · Chorus 2 · Rate`, `FM · Reverb send`; the slot's type comes from the mix. */
export function targetLabel(target: ModTarget, mix: MixState): string {
  const engine = ownerLabel(target.engine)
  switch (target.kind) {
    case 'param': {
      const param = getEngine(target.engine).params.find((p) => p.id === target.param)
      return `${engine} · ${param?.label ?? target.param}`
    }
    case 'insert': {
      const insert = mix.inserts[target.engine][target.slot]
      const slot = insert
        ? `${INSERT_SHORT[insert.type]} ${target.slot + 1}`
        : `Slot ${target.slot + 1}`
      const param = insert ? insertParam(insert.type, target.param)?.def.label : undefined
      return `${engine} · ${slot} · ${param ?? target.param}`
    }
    case 'strip':
      return `${engine} · ${STRIP_CONTROL_LABELS[target.control]}`
  }
}

export interface TargetChoice {
  readonly key: string
  readonly label: string
  readonly target: ModTarget
}

/** Every target an assignment can take now, engine by engine: its strip's four controls, its continuous params, its filled slots' knobs. */
export function targetChoices(mix: MixState): readonly TargetChoice[] {
  const choices: TargetChoice[] = []
  const add = (target: ModTarget) =>
    choices.push({ key: targetKey(target), label: targetLabel(target, mix), target })
  for (const engine of ENGINES) {
    for (const control of STRIP_MOD_CONTROLS) add({ kind: 'strip', engine: engine.id, control })
    for (const param of engine.params) {
      if (param.kind === 'continuous') add({ kind: 'param', engine: engine.id, param: param.id })
    }
    mix.inserts[engine.id].forEach((insert, slot) => {
      if (!insert) return
      // A pick (the waveshaper's curve) is not a target: the rack refuses it.
      for (const spec of insertParamSpecs(insert.type)) {
        if (!isPick(spec)) add({ kind: 'insert', engine: engine.id, slot, param: spec.id })
      }
    })
  }
  // The returns' and the master's chains (#190): their filled slots' knobs.
  for (const chain of BUS_CHAINS) {
    mix.inserts[chain].forEach((insert, slot) => {
      if (!insert) return
      for (const spec of insertParamSpecs(insert.type)) {
        if (!isPick(spec)) add({ kind: 'insert', engine: chain, slot, param: spec.id })
      }
    })
  }
  return choices
}

/** Every source a target can take, in the order the knob's menu offers them: the LFOs, the follower, the macros. */
export const MOD_SOURCES: readonly ModSource[] = [
  ...Array.from({ length: LFO_COUNT }, (_, index): ModSource => ({ kind: 'lfo', index })),
  { kind: 'follower' },
  ...Array.from({ length: MACRO_COUNT }, (_, index): ModSource => ({ kind: 'macro', index })),
]

/** The same source: the kind, and the index where the kind has one. */
export function sameSource(a: ModSource, b: ModSource): boolean {
  return sourceShort(a) === sourceShort(b)
}

/** The depth a source picked on a knob starts at: a quarter of the knob's travel. */
export const KNOB_ASSIGN_DEPTH = 0.25

/** The assignment onto `target`, if any (one per target). */
export function assignmentOn(mod: ModulationState, target: ModTarget): Assignment | undefined {
  const key = targetKey(target)
  return mod.assignments.find((assignment) => targetKey(assignment.target) === key)
}

/** The assignments a source drives, in the order they were made. */
export function assignmentsOf(mod: ModulationState, source: ModSource): readonly Assignment[] {
  return mod.assignments.filter(
    (assignment) =>
      assignment.source.kind === source.kind &&
      (assignment.source.kind === 'follower' ||
        (assignment.source as { index: number }).index === (source as { index: number }).index),
  )
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value))

/**
 * The ring around a modulated knob: how far the source reaches from the
 * knob's value (its base), and where the source is now — a macro knob's
 * value; an LFO or the follower has no position the window hears, so the dot
 * sits at the base.
 */
export function modRing(
  param: Parameters<typeof toNorm>[0],
  value: number,
  assignment: Assignment,
  mod: ModulationState,
): KnobFaceProps['mod'] {
  const base = toNorm(param, value)
  const { depth, source } = assignment
  const unipolar = sourceIsUnipolar(source)
  // A negative depth puts `to` below `from`: the arc is drawn between them either
  // way, and the dot at `amount` 1 then sits where the source pushes the value — down.
  const from = unipolar ? base : clamp01(base - depth)
  const to = clamp01(base + depth)
  const amount =
    source.kind === 'macro' ? (mod.macros[source.index] ?? 0) : source.kind === 'follower' ? 0 : 0.5
  return { reach: [from, to], amount }
}

/** `Reverb 35% · Delay 0%`: the engine panel's row. */
export function sendsSummary(strip: StripState): string {
  const pct = (value: number) => `${Math.round(value * 100)}%`
  return `Reverb ${pct(strip.sendReverb)} · Delay ${pct(strip.sendDelay)} · Drive ${pct(strip.sendDrive)}`
}

/** `+40%`, `−20%`, `0%`: a pan as text. */
export function formatPan(pan: number): string {
  const percent = Math.round(pan * 100)
  if (percent === 0) return '0%'
  return percent > 0 ? `+${percent}%` : `−${-percent}%`
}

export type { EngineId }
export { stripParam as stripControlParam }
