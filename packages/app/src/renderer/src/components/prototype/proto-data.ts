// PROTOTYPE (#86) — throwaway; lives on branch proto/mixer only.
/**
 * Demo state for the #86 mixer prototype: the mix (strips, insert slots,
 * returns, master section), the modulation and a MIDI learn table, all in
 * memory. The variants read and edit it through `useProtoMix`; nothing reaches
 * main. The shapes are sc-core's own, so the build can swap in the real stores.
 */
import {
  type Assignment,
  DEFAULT_MASTER_SECTION,
  DEFAULT_MODULATION,
  DEFAULT_RETURNS,
  defaultInsertParams,
  defaultStrips,
  ENGINES,
  type EngineId,
  getEngine,
  type Insert,
  type InsertType,
  insertParamSpecs,
  type LfoSettings,
  MASTER_RANGES,
  type MasterSection,
  type ModSource,
  type ModTarget,
  type ModulationState,
  type ParamDef,
  type Returns,
  type StripState,
  type Strips,
} from '@usyn/sc-core/engines'
import { useCallback, useState } from 'react'
import type { KnobLearn } from '../../lib/midi-learn-view.js'
import type { KnobMenuActions } from '../KnobMenu.js'
import type { Demo } from './proto-params.js'

export const SLOTS = 4

export const INSERT_LABELS: Record<InsertType, string> = {
  drive: 'Drive',
  eq: 'EQ',
  compressor: 'Compressor',
  chorus: 'Chorus',
  bitcrusher: 'Bitcrusher',
  phaser: 'Phaser',
  autofilter: 'Autofilter',
  tape: 'Tape',
  gate: 'Gate',
}

/** Short names for a chip. */
export const INSERT_SHORT: Record<InsertType, string> = {
  drive: 'Drive',
  eq: 'EQ',
  compressor: 'Comp',
  chorus: 'Chorus',
  bitcrusher: 'Crush',
  phaser: 'Phaser',
  autofilter: 'Filter',
  tape: 'Tape',
  gate: 'Gate',
}

const PARAM_LABELS: Record<string, string> = {
  driveDb: 'Drive',
  toneHz: 'Tone',
  outDb: 'Out',
  lowDb: 'Low',
  lowHz: 'Low freq',
  midDb: 'Mid',
  midHz: 'Mid freq',
  highDb: 'High',
  highHz: 'High freq',
  thresholdDb: 'Threshold',
  ratio: 'Ratio',
  attackMs: 'Attack',
  releaseMs: 'Release',
  makeupDb: 'Makeup',
  rateHz: 'Rate',
  depthMs: 'Depth',
  delayMs: 'Delay',
  feedback: 'Feedback',
  mix: 'Mix',
  bits: 'Bits',
  depth: 'Depth',
  depthOct: 'Depth',
  cutoffHz: 'Cutoff',
  resonance: 'Resonance',
  warmthHz: 'Warmth',
  wow: 'Wow',
  rangeDb: 'Range',
  compThresholdDb: 'Threshold',
  compRatio: 'Ratio',
  compAttackMs: 'Attack',
  compReleaseMs: 'Release',
  compMakeupDb: 'Makeup',
  levelDb: 'Level',
  pan: 'Pan',
  sendReverb: 'Reverb',
  sendDelay: 'Delay',
  size: 'Size',
  damp: 'Damp',
  dampHz: 'Damp',
}

export function paramLabel(id: string): string {
  return PARAM_LABELS[id] ?? id
}

function unitOf(id: string): ParamDef['unit'] {
  if (id.endsWith('Db')) return 'dB'
  if (id.endsWith('Hz')) return 'Hz'
  if (id.endsWith('Ms')) return 's'
  if (id.endsWith('Oct')) return 'oct'
  if (id === 'ratio' || id === 'compRatio') return 'x'
  if (id === 'bits') return ''
  if (id === 'pan') return '%'
  return '%'
}

/** A ParamDef for a knob the catalog has no entry for: an insert, strip, return, master or LFO control. */
export function paramDef(
  id: string,
  min: number,
  max: number,
  def: number,
  label = paramLabel(id),
): ParamDef {
  const unit = unitOf(id)
  const ms = id.endsWith('Ms')
  return {
    id,
    label,
    group: 'tone',
    kind: id === 'bits' ? 'int' : 'continuous',
    min: ms ? min / 1000 : min,
    max: ms ? max / 1000 : max,
    default: ms ? def / 1000 : def,
    step: id === 'bits' ? 1 : 0.001,
    curve: min > 0 && max / min >= 20 ? 'exp' : 'lin',
    unit,
    scope: 'live',
  }
}

/** Milliseconds live as seconds on the knob (the panel formats `s`), so a value crosses here. */
export const toKnob = (id: string, value: number): number =>
  id.endsWith('Ms') ? value / 1000 : value
export const fromKnob = (id: string, value: number): number =>
  id.endsWith('Ms') ? value * 1000 : value

export function insertParamDefs(type: InsertType): ParamDef[] {
  return insertParamSpecs(type).map((spec) => paramDef(spec.id, spec.min, spec.max, spec.default))
}

export const STRIP_DEFS = {
  levelDb: paramDef('levelDb', -90, 6, 0),
  pan: paramDef('pan', -1, 1, 0),
  sendReverb: paramDef('sendReverb', 0, 1, 0),
  sendDelay: paramDef('sendDelay', 0, 1, 0),
} as const

export const REVERB_DEFS = {
  size: paramDef('size', 0, 1, 0.5),
  damp: paramDef('damp', 0, 1, 0.5),
  levelDb: paramDef('levelDb', -90, 6, 0),
} as const

export const DELAY_DEFS = {
  feedback: paramDef('feedback', 0, 0.95, 0.4),
  dampHz: paramDef('dampHz', 200, 18000, 6000),
  levelDb: paramDef('levelDb', -90, 6, 0),
} as const

export const MASTER_DEFS = Object.fromEntries(
  (Object.keys(MASTER_RANGES) as (keyof MasterSection)[]).map((id) => [
    id,
    paramDef(id, MASTER_RANGES[id][0], MASTER_RANGES[id][1], DEFAULT_MASTER_SECTION[id]),
  ]),
) as Record<keyof MasterSection, ParamDef>

export const LFO_RATE_DEF = paramDef('rateHz', 0.01, 20, 1)
export const MACRO_DEF = paramDef('macro', 0, 1, 0, 'Macro')
export const DEPTH_DEF = paramDef('depth', -1, 1, 0, 'Depth')

/** A knob's identity in the learn table. */
export type KnobKey = string
export const stripKey = (engine: EngineId, control: string): KnobKey => `strip:${engine}:${control}`
export const insertKey = (engine: EngineId, slot: number, param: string): KnobKey =>
  `insert:${engine}:${slot}:${param}`
export const macroKey = (index: number): KnobKey => `macro:${index}`
export const paramKey = (engine: EngineId, param: string): KnobKey => `param:${engine}:${param}`

export interface ProtoLearn {
  readonly mapped: Readonly<Record<KnobKey, { channel: number; controller: number }>>
  readonly learning: KnobKey | null
}

export interface ProtoMix {
  readonly strips: Strips
  readonly inserts: Readonly<Record<EngineId, readonly (Insert | null)[]>>
  readonly returns: Returns
  readonly master: MasterSection
  readonly mod: ModulationState
  readonly learn: ProtoLearn
}

const insert = (type: InsertType, params: Record<string, number> = {}, bypass = false): Insert => ({
  type,
  bypass,
  params: { ...defaultInsertParams(type), ...params },
})

const emptySlots = (): (Insert | null)[] => Array.from({ length: SLOTS }, () => null)

function emptyInserts(): Record<EngineId, (Insert | null)[]> {
  return Object.fromEntries(ENGINES.map((e) => [e.id, emptySlots()])) as Record<
    EngineId,
    (Insert | null)[]
  >
}

function emptyState(): ProtoMix {
  return {
    strips: defaultStrips(),
    inserts: emptyInserts(),
    returns: DEFAULT_RETURNS,
    master: DEFAULT_MASTER_SECTION,
    mod: DEFAULT_MODULATION,
    learn: { mapped: {}, learning: null },
  }
}

function busyState(): ProtoMix {
  const base = emptyState()
  const inserts = { ...base.inserts }
  inserts.fm = [
    insert('chorus', { rateHz: 0.3, mix: 0.4 }),
    insert('drive', { driveDb: 9 }),
    null,
    null,
  ]
  inserts.subtractive = [insert('eq', { lowDb: 2, highDb: -3 }), insert('compressor'), null, null]
  inserts.sampler = [insert('tape', { wow: 0.35 }), null, null, null]
  inserts.granular = [null, insert('phaser', {}, true), null, null]
  const strips: Record<EngineId, StripState> = { ...base.strips }
  strips.fm = { ...strips.fm, levelDb: -6, sendReverb: 0.35 }
  strips.subtractive = { ...strips.subtractive, pan: -0.2, sendDelay: 0.25 }
  strips.physical = { ...strips.physical, mute: true }
  strips.sampler = { ...strips.sampler, levelDb: -3, sendReverb: 0.5 }
  strips.granular = { ...strips.granular, levelDb: -12, pan: 0.4, sendReverb: 0.6 }
  const lfos: LfoSettings[] = [...base.mod.lfos]
  lfos[0] = { shape: 'sine', rateHz: 0.5, sync: null }
  lfos[1] = { shape: 'square', rateHz: 1, sync: '1/4' }
  lfos[3] = { shape: 'random', rateHz: 6, sync: null }
  const assignments: Assignment[] = [
    {
      id: 'a1',
      source: { kind: 'macro', index: 0 },
      target: { kind: 'strip', engine: 'fm', control: 'levelDb' },
      depth: -1,
    },
    {
      id: 'a2',
      source: { kind: 'lfo', index: 1 },
      target: { kind: 'param', engine: 'subtractive', param: 'cutoff' },
      depth: 0.5,
    },
    {
      id: 'a3',
      source: { kind: 'lfo', index: 0 },
      target: { kind: 'insert', engine: 'fm', slot: 0, param: 'rateHz' },
      depth: 0.3,
    },
    {
      id: 'a4',
      source: { kind: 'follower' },
      target: { kind: 'strip', engine: 'granular', control: 'sendReverb' },
      depth: 0.6,
    },
    {
      id: 'a5',
      source: { kind: 'macro', index: 4 },
      target: { kind: 'param', engine: 'fm', param: 'index' },
      depth: 0.8,
    },
  ]
  return {
    strips,
    inserts,
    returns: {
      reverb: { type: 'gverb', size: 0.7, damp: 0.4, levelDb: -6 },
      delay: { division: '1/8d', feedback: 0.45, pingPong: true, dampHz: 4000, levelDb: -9 },
    },
    master: { ...base.master, highDb: -2, compThresholdDb: -18, compRatio: 3, compMakeupDb: 2 },
    mod: {
      lfos,
      follower: { engine: 'fm', attackMs: 10, releaseMs: 200 },
      macros: [0.75, 0.3, 0, 0, 0.5, 0, 0, 0],
      assignments,
    },
    learn: { mapped: {}, learning: null },
  }
}

function learningState(): ProtoMix {
  const busy = busyState()
  return {
    ...busy,
    learn: {
      mapped: {
        [stripKey('fm', 'pan')]: { channel: 1, controller: 10 },
        [macroKey(0)]: { channel: 1, controller: 74 },
        [insertKey('fm', 0, 'rateHz')]: { channel: 2, controller: 20 },
      },
      learning: stripKey('fm', 'levelDb'),
    },
  }
}

export function demoState(demo: Demo): ProtoMix {
  if (demo === 'empty') return emptyState()
  if (demo === 'learning') return learningState()
  return busyState()
}

export interface ProtoActions {
  setStrip(engine: EngineId, patch: Partial<StripState>): void
  setSlot(engine: EngineId, slot: number, next: Insert | null): void
  setInsertParam(engine: EngineId, slot: number, param: string, value: number): void
  toggleBypass(engine: EngineId, slot: number): void
  moveSlot(engine: EngineId, from: number, to: number): void
  setReverb(patch: Partial<Returns['reverb']>): void
  setDelay(patch: Partial<Returns['delay']>): void
  setMaster(patch: Partial<MasterSection>): void
  setLfo(index: number, patch: Partial<LfoSettings>): void
  setFollower(patch: Partial<ModulationState['follower']>): void
  setMacro(index: number, value: number): void
  setDepth(id: string, depth: number): void
  assign(source: ModSource, target: ModTarget, depth: number): void
  unassign(id: string): void
  learn(key: KnobKey): void
  unlearn(key: KnobKey): void
  cancelLearn(): void
}

let nextId = 100

export function useProtoMix(demo: Demo): [ProtoMix, ProtoActions] {
  const [state, setState] = useState<ProtoMix>(() => demoState(demo))
  const update = useCallback((fn: (s: ProtoMix) => ProtoMix) => setState(fn), [])
  const [actions] = useState<ProtoActions>(() => ({
    setStrip: (engine, patch) =>
      update((s) => ({
        ...s,
        strips: { ...s.strips, [engine]: { ...s.strips[engine], ...patch } },
      })),
    setSlot: (engine, slot, next) =>
      update((s) => {
        const slots = [...s.inserts[engine]]
        slots[slot] = next
        return { ...s, inserts: { ...s.inserts, [engine]: slots } }
      }),
    setInsertParam: (engine, slot, param, value) =>
      update((s) => {
        const slots = [...s.inserts[engine]]
        const current = slots[slot]
        if (!current) return s
        slots[slot] = { ...current, params: { ...current.params, [param]: value } }
        return { ...s, inserts: { ...s.inserts, [engine]: slots } }
      }),
    toggleBypass: (engine, slot) =>
      update((s) => {
        const slots = [...s.inserts[engine]]
        const current = slots[slot]
        if (!current) return s
        slots[slot] = { ...current, bypass: !current.bypass }
        return { ...s, inserts: { ...s.inserts, [engine]: slots } }
      }),
    moveSlot: (engine, from, to) =>
      update((s) => {
        if (to < 0 || to >= SLOTS) return s
        const slots = [...s.inserts[engine]]
        const [moved] = slots.splice(from, 1)
        slots.splice(to, 0, moved ?? null)
        return { ...s, inserts: { ...s.inserts, [engine]: slots } }
      }),
    setReverb: (patch) =>
      update((s) => ({
        ...s,
        returns: { ...s.returns, reverb: { ...s.returns.reverb, ...patch } },
      })),
    setDelay: (patch) =>
      update((s) => ({ ...s, returns: { ...s.returns, delay: { ...s.returns.delay, ...patch } } })),
    setMaster: (patch) => update((s) => ({ ...s, master: { ...s.master, ...patch } })),
    setLfo: (index, patch) =>
      update((s) => {
        const lfos = [...s.mod.lfos]
        lfos[index] = { ...(lfos[index] as LfoSettings), ...patch }
        return { ...s, mod: { ...s.mod, lfos } }
      }),
    setFollower: (patch) =>
      update((s) => ({ ...s, mod: { ...s.mod, follower: { ...s.mod.follower, ...patch } } })),
    setMacro: (index, value) =>
      update((s) => {
        const macros = [...s.mod.macros]
        macros[index] = value
        return { ...s, mod: { ...s.mod, macros } }
      }),
    setDepth: (id, depth) =>
      update((s) => ({
        ...s,
        mod: {
          ...s.mod,
          assignments: s.mod.assignments.map((a) => (a.id === id ? { ...a, depth } : a)),
        },
      })),
    assign: (source, target, depth) =>
      update((s) => {
        const key = targetKeyOf(target)
        const kept = s.mod.assignments.filter((a) => targetKeyOf(a.target) !== key)
        return {
          ...s,
          mod: { ...s.mod, assignments: [...kept, { id: `a${nextId++}`, source, target, depth }] },
        }
      }),
    unassign: (id) =>
      update((s) => ({
        ...s,
        mod: { ...s.mod, assignments: s.mod.assignments.filter((a) => a.id !== id) },
      })),
    learn: (key) => update((s) => ({ ...s, learn: { ...s.learn, learning: key } })),
    unlearn: (key) =>
      update((s) => {
        const mapped = { ...s.learn.mapped }
        delete mapped[key]
        return {
          ...s,
          learn: { mapped, learning: s.learn.learning === key ? null : s.learn.learning },
        }
      }),
    cancelLearn: () => update((s) => ({ ...s, learn: { ...s.learn, learning: null } })),
  }))
  return [state, actions]
}

export function targetKeyOf(target: ModTarget): string {
  if (target.kind === 'param') return paramKey(target.engine, target.param)
  if (target.kind === 'insert') return insertKey(target.engine, target.slot, target.param)
  return stripKey(target.engine, target.control)
}

export function knobLearnOf(learn: ProtoLearn, key: KnobKey): KnobLearn {
  const mapped = learn.mapped[key]
  return {
    mapped: mapped
      ? {
          channel: mapped.channel,
          controller: mapped.controller,
          target: { kind: 'macro', index: 0 },
        }
      : null,
    learning: learn.learning === key,
  }
}

export function learnActionsOf(actions: ProtoActions, key: KnobKey): KnobMenuActions {
  return {
    learn: () => actions.learn(key),
    unlearn: () => actions.unlearn(key),
    cancel: () => actions.cancelLearn(),
  }
}

/** The assignment on a knob, if any. */
export function assignmentOn(mod: ModulationState, key: KnobKey): Assignment | undefined {
  return mod.assignments.find((a) => targetKeyOf(a.target) === key)
}

export function sourceLabel(source: ModSource): string {
  if (source.kind === 'lfo') return `LFO ${source.index + 1}`
  if (source.kind === 'macro') return `Macro ${source.index + 1}`
  return 'Follower'
}

export function sourceShort(source: ModSource): string {
  if (source.kind === 'lfo') return `L${source.index + 1}`
  if (source.kind === 'macro') return `M${source.index + 1}`
  return 'Fol'
}

export function targetLabel(target: ModTarget): string {
  const engine = getEngine(target.engine).label
  if (target.kind === 'param') {
    const param = getEngine(target.engine).params.find((p) => p.id === target.param)
    return `${engine} · ${param?.label ?? target.param}`
  }
  if (target.kind === 'insert')
    return `${engine} · slot ${target.slot + 1} · ${paramLabel(target.param)}`
  return `${engine} · ${paramLabel(target.control)}`
}

export function formatDb(db: number): string {
  if (db <= -90) return '−∞'
  const text = Math.abs(db) < 10 ? db.toFixed(1) : db.toFixed(0)
  return `${db > 0 ? '+' : ''}${text.replace('-', '−')} dB`
}

export function formatPan(pan: number): string {
  const n = Math.round(Math.abs(pan) * 100)
  if (n === 0) return 'C'
  return pan < 0 ? `L${n}` : `R${n}`
}

export function pct(v: number): string {
  return `${Math.round(v * 100)}%`
}

/** A strip's meter position for the demo: the level with a little life. */
export function demoMeter(strip: StripState, soloed: boolean): number {
  if (strip.mute || (soloed && !strip.solo) || strip.levelDb <= -90) return 0
  return Math.min(1, Math.max(0, (strip.levelDb + 60) / 66))
}
