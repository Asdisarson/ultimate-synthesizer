// PROTOTYPE (#86) — throwaway; lives on branch proto/mixer only.
/**
 * Widgets the three variants share (the layouts don't): a slot chip, the slot
 * editor (type, bypass, params, clear, move), the LFO and follower modules,
 * the macro bank, the assignments list with its add row, and the fader with
 * its meter. All read and edit the demo mix.
 */
import {
  type Assignment,
  DIVISIONS,
  type Division,
  defaultInsertParams,
  ENGINES,
  type EngineId,
  getEngine,
  INSERT_TYPES,
  type Insert,
  type InsertType,
  LFO_SHAPES,
  type LfoShape,
  type ModSource,
  type ModTarget,
  STRIP_MOD_CONTROLS,
} from '@usyn/sc-core/engines'
import { type CSSProperties, type ReactNode, useRef, useState } from 'react'
import { useDismissLayer } from '../use-dismiss-layer.js'
import { ProtoKnob } from './ProtoKnob.js'
import {
  DEPTH_DEF,
  demoMeter,
  formatDb,
  INSERT_LABELS,
  INSERT_SHORT,
  insertKey,
  insertParamDefs,
  LFO_RATE_DEF,
  MACRO_DEF,
  macroKey,
  paramDef,
  paramLabel,
  SLOTS,
  sourceLabel,
  sourceShort,
  stripKey,
  targetLabel,
} from './proto-data.js'
import { useProtoMixState } from './proto-mix-context.js'

/* ---------- Slots ---------- */

export function SlotChip({
  insert,
  open,
  selected,
  onClick,
  short = true,
  slot,
}: {
  insert: Insert | null
  open?: boolean
  selected?: boolean
  onClick: () => void
  short?: boolean
  slot: number
}) {
  const label = insert
    ? short
      ? INSERT_SHORT[insert.type]
      : INSERT_LABELS[insert.type]
    : `Slot ${slot + 1}`
  return (
    <button
      type="button"
      className="mx-chip"
      data-empty={!insert}
      data-bypass={insert?.bypass ?? false}
      data-selected={selected}
      aria-expanded={open}
      title={
        insert
          ? `${INSERT_LABELS[insert.type]}${insert.bypass ? ' (bypassed)' : ''}`
          : 'Empty slot: add an effect'
      }
      onClick={onClick}
    >
      {insert ? <span className="mx-chip-dot" aria-hidden="true" /> : '+'}
      {label}
    </button>
  )
}

/** The slot's editor: the type, bypass, its params, clear, and a move within the chain. */
export function SlotEditor({
  engine,
  slot,
  onClose,
  floating = true,
  style,
}: {
  engine: EngineId
  slot: number
  onClose?: () => void
  /** A popover (dismissed by Esc or a press outside), or inline in the page. */
  floating?: boolean
  style?: CSSProperties
}) {
  const { mix, actions } = useProtoMixState()
  const insert = mix.inserts[engine][slot] ?? null
  const box = useRef<HTMLDivElement>(null)
  useDismissLayer(floating && Boolean(onClose), onClose ?? (() => {}))
  const setType = (type: string) => {
    if (type === '') actions.setSlot(engine, slot, null)
    else if (INSERT_TYPES.includes(type as InsertType))
      actions.setSlot(engine, slot, {
        type: type as InsertType,
        bypass: false,
        params: defaultInsertParams(type as InsertType),
      })
  }
  return (
    <div
      ref={box}
      className={floating ? 'mx-pop' : 'mx-inline-editor'}
      style={style}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="mx-pop-head">
        <h3>{insert ? INSERT_LABELS[insert.type] : `Slot ${slot + 1}`}</h3>
        <select
          className="mx-select"
          aria-label="Effect"
          value={insert?.type ?? ''}
          onChange={(e) => setType(e.target.value)}
        >
          <option value="">Empty</option>
          {INSERT_TYPES.map((t) => (
            <option key={t} value={t}>
              {INSERT_LABELS[t]}
            </option>
          ))}
        </select>
        {insert && (
          <button
            type="button"
            className="mx-btn"
            data-tone="on"
            aria-pressed={!insert.bypass}
            onClick={() => actions.toggleBypass(engine, slot)}
          >
            {insert.bypass ? 'Bypassed' : 'On'}
          </button>
        )}
        {onClose && (
          <button type="button" className="mx-x" aria-label="Close" onClick={onClose}>
            ×
          </button>
        )}
      </div>
      {insert ? (
        <div className="mx-pop-knobs">
          {insertParamDefs(insert.type).map((def) => (
            <ProtoKnob
              key={def.id}
              param={def}
              value={insert.params[def.id] ?? def.default}
              onChange={(v) => actions.setInsertParam(engine, slot, def.id, v)}
              learnKey={insertKey(engine, slot, def.id)}
            />
          ))}
        </div>
      ) : (
        <p className="mx-muted-label">Pick an effect for this slot.</p>
      )}
      {insert && (
        <div className="mx-pop-actions">
          <button
            type="button"
            className="mx-btn"
            onClick={() => actions.moveSlot(engine, slot, slot - 1)}
            disabled={slot === 0}
          >
            ◀ Earlier
          </button>
          <button
            type="button"
            className="mx-btn"
            onClick={() => actions.moveSlot(engine, slot, slot + 1)}
            disabled={slot === SLOTS - 1}
          >
            Later ▶
          </button>
          <button
            type="button"
            className="mx-btn"
            onClick={() => actions.setSlot(engine, slot, null)}
          >
            Clear
          </button>
        </div>
      )}
    </div>
  )
}

/* ---------- Faders ---------- */

const LEVEL_MIN = -90
const LEVEL_MAX = 6
export const faderFill = (db: number): number => (db - LEVEL_MIN) / (LEVEL_MAX - LEVEL_MIN)

export function VFader({
  db,
  meter,
  onChange,
  label,
}: {
  db: number
  meter: number
  onChange: (db: number) => void
  label: string
}) {
  return (
    <div className="mx-fader">
      <input
        type="range"
        min={LEVEL_MIN}
        max={LEVEL_MAX}
        step={0.5}
        value={db}
        aria-label={label}
        aria-valuetext={formatDb(db)}
        style={{ '--fill': `${faderFill(db) * 100}%` } as CSSProperties}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <span className="mx-vmeter" aria-hidden="true">
        <span style={{ transform: `scaleY(${meter})` }} />
      </span>
    </div>
  )
}

export function HFader({
  db,
  meter,
  onChange,
  label,
}: {
  db: number
  meter: number
  onChange: (db: number) => void
  label: string
}) {
  return (
    <div className="mx-hfader">
      <input
        type="range"
        min={LEVEL_MIN}
        max={LEVEL_MAX}
        step={0.5}
        value={db}
        aria-label={label}
        aria-valuetext={formatDb(db)}
        style={{ '--fill': `${faderFill(db) * 100}%` } as CSSProperties}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <span className="mx-hmeter" aria-hidden="true">
        <span style={{ transform: `scaleX(${meter})` }} />
      </span>
    </div>
  )
}

export function useStripMeter(engine: EngineId): number {
  const { mix } = useProtoMixState()
  const soloed = ENGINES.some((e) => mix.strips[e.id].solo)
  return demoMeter(mix.strips[engine], soloed)
}

export function MuteSolo({ engine, compact = false }: { engine: EngineId; compact?: boolean }) {
  const { mix, actions } = useProtoMixState()
  const strip = mix.strips[engine]
  return (
    <>
      <button
        type="button"
        className="mx-btn"
        data-tone="mute"
        aria-pressed={strip.mute}
        aria-label={`Mute ${getEngine(engine).label}`}
        onClick={() => actions.setStrip(engine, { mute: !strip.mute })}
      >
        {compact ? 'M' : 'Mute'}
      </button>
      <button
        type="button"
        className="mx-btn"
        data-tone="solo"
        aria-pressed={strip.solo}
        aria-label={`Solo ${getEngine(engine).label}`}
        onClick={() => actions.setStrip(engine, { solo: !strip.solo })}
      >
        {compact ? 'S' : 'Solo'}
      </button>
    </>
  )
}

/* ---------- Modulation ---------- */

const SHAPE_GLYPH: Record<LfoShape, string> = {
  sine: '∿',
  triangle: '⋀',
  saw: '⩘',
  square: '⊓',
  random: '⁂',
}

export function LfoModule({ index, compact = false }: { index: number; compact?: boolean }) {
  const { mix, actions } = useProtoMixState()
  const lfo = mix.mod.lfos[index]
  if (!lfo) return null
  const used = mix.mod.assignments.filter(
    (a) => a.source.kind === 'lfo' && a.source.index === index,
  ).length
  return (
    <section className="mx-lfo" data-compact={compact} aria-label={`LFO ${index + 1}`}>
      <header className="mx-lfo-head">
        <h3>LFO {index + 1}</h3>
        <span className="mx-muted-label">
          {used ? `${used} target${used > 1 ? 's' : ''}` : 'unused'}
        </span>
      </header>
      <div className="mx-seg" data-label="Shape">
        {LFO_SHAPES.map((shape) => (
          <button
            key={shape}
            type="button"
            aria-pressed={lfo.shape === shape}
            title={shape}
            onClick={() => actions.setLfo(index, { shape })}
          >
            {SHAPE_GLYPH[shape]}
          </button>
        ))}
      </div>
      <div className="mx-lfo-rate">
        {lfo.sync === null ? (
          <ProtoKnob
            param={LFO_RATE_DEF}
            value={lfo.rateHz}
            onChange={(v) => actions.setLfo(index, { rateHz: v })}
          />
        ) : (
          <span className="mx-lfo-synced">{lfo.sync}</span>
        )}
        <select
          className="mx-select"
          aria-label="Sync"
          value={lfo.sync ?? ''}
          onChange={(e) =>
            actions.setLfo(index, {
              sync: e.target.value === '' ? null : (e.target.value as Division),
            })
          }
        >
          <option value="">Free (Hz)</option>
          {DIVISIONS.map((d) => (
            <option key={d} value={d}>
              {d}
            </option>
          ))}
        </select>
      </div>
    </section>
  )
}

export function FollowerModule({ compact = false }: { compact?: boolean }) {
  const { mix, actions } = useProtoMixState()
  const f = mix.mod.follower
  return (
    <section className="mx-lfo" data-compact={compact} aria-label="Envelope follower">
      <header className="mx-lfo-head">
        <h3>Follower</h3>
      </header>
      <select
        className="mx-select"
        aria-label="Listens to"
        value={f.engine}
        onChange={(e) => actions.setFollower({ engine: e.target.value as EngineId })}
      >
        {ENGINES.map((e) => (
          <option key={e.id} value={e.id}>
            {e.label}
          </option>
        ))}
      </select>
      <div className="mx-pop-knobs">
        <ProtoKnob
          param={paramDef('attackMs', 1, 500, 10)}
          value={f.attackMs}
          onChange={(v) => actions.setFollower({ attackMs: v })}
        />
        <ProtoKnob
          param={paramDef('releaseMs', 10, 2000, 200)}
          value={f.releaseMs}
          onChange={(v) => actions.setFollower({ releaseMs: v })}
        />
      </div>
    </section>
  )
}

export function MacroBank({ size, short = false }: { size?: number; short?: boolean }) {
  const { mix, actions } = useProtoMixState()
  return (
    <div
      className="mx-macros"
      style={
        size
          ? ({ '--knob-size': `${size}px`, '--knob-cell': `${size + 22}px` } as CSSProperties)
          : undefined
      }
    >
      {mix.mod.macros.map((value, index) => (
        <ProtoKnob
          // biome-ignore lint/suspicious/noArrayIndexKey: the bank is fixed
          key={index}
          param={{
            ...MACRO_DEF,
            id: `macro${index + 1}`,
            label: short ? `M${index + 1}` : `Macro ${index + 1}`,
          }}
          value={value}
          onChange={(v) => actions.setMacro(index, v)}
          learnKey={macroKey(index)}
        />
      ))}
    </div>
  )
}

function depthStyle(depth: number): CSSProperties {
  const half = 50
  const w = Math.abs(depth) * half
  return depth >= 0
    ? { left: `${half}%`, width: `${w}%` }
    : { left: `${half - w}%`, width: `${w}%` }
}

export function AssignmentRow({ a, children }: { a: Assignment; children?: ReactNode }) {
  const { actions } = useProtoMixState()
  return (
    <div className="mx-assign">
      <span className="mx-src" data-kind={a.source.kind} title={sourceLabel(a.source)}>
        {sourceShort(a.source)}
      </span>
      <span className="mx-assign-target" title={targetLabel(a.target)}>
        {targetLabel(a.target)}
      </span>
      <label className="mx-depth-cell" title={`Depth ${Math.round(a.depth * 100)}%`}>
        <span className="mx-depth" aria-hidden="true">
          <span style={depthStyle(a.depth)} />
        </span>
        <input
          type="range"
          className="mx-depth-input"
          min={-1}
          max={1}
          step={0.01}
          value={a.depth}
          aria-label="Depth"
          onChange={(e) => actions.setDepth(a.id, Number(e.target.value))}
        />
      </label>
      {children ?? (
        <button
          type="button"
          className="mx-x"
          aria-label="Remove assignment"
          onClick={() => actions.unassign(a.id)}
        >
          ×
        </button>
      )}
    </div>
  )
}

interface TargetChoice {
  key: string
  label: string
  target: ModTarget
}

function targetChoices(mix: ReturnType<typeof useProtoMixState>['mix']): TargetChoice[] {
  const out: TargetChoice[] = []
  for (const engine of ENGINES) {
    for (const control of STRIP_MOD_CONTROLS) {
      out.push({
        key: stripKey(engine.id, control),
        label: `${engine.label} · ${paramLabel(control)}`,
        target: { kind: 'strip', engine: engine.id, control },
      })
    }
    for (const param of engine.params) {
      if (param.kind !== 'continuous' && param.kind !== 'int') continue
      out.push({
        key: `param:${engine.id}:${param.id}`,
        label: `${engine.label} · ${param.label}`,
        target: { kind: 'param', engine: engine.id, param: param.id },
      })
    }
    mix.inserts[engine.id].forEach((insert, slot) => {
      if (!insert) return
      for (const def of insertParamDefs(insert.type)) {
        out.push({
          key: insertKey(engine.id, slot, def.id),
          label: `${engine.label} · ${INSERT_SHORT[insert.type]} ${slot + 1} · ${def.label}`,
          target: { kind: 'insert', engine: engine.id, slot, param: def.id },
        })
      }
    })
  }
  return out
}

const SOURCES: { key: string; label: string; source: ModSource }[] = [
  ...[0, 1, 2, 3].map((index) => ({
    key: `lfo:${index}`,
    label: `LFO ${index + 1}`,
    source: { kind: 'lfo', index } as ModSource,
  })),
  { key: 'follower', label: 'Follower', source: { kind: 'follower' } },
  ...[0, 1, 2, 3, 4, 5, 6, 7].map((index) => ({
    key: `macro:${index}`,
    label: `Macro ${index + 1}`,
    source: { kind: 'macro', index } as ModSource,
  })),
]

export function AddAssignment({ fixedSource }: { fixedSource?: ModSource }) {
  const { mix, actions } = useProtoMixState()
  const [source, setSource] = useState(SOURCES[0]?.key ?? '')
  const [target, setTarget] = useState('')
  const [depth, setDepth] = useState(0.5)
  const choices = targetChoices(mix)
  const add = () => {
    const src = fixedSource ?? SOURCES.find((s) => s.key === source)?.source
    const tgt = choices.find((c) => c.key === target)?.target
    if (!src || !tgt) return
    actions.assign(src, tgt, depth)
    setTarget('')
  }
  return (
    <div className="mx-add">
      {!fixedSource && (
        <select
          className="mx-select"
          aria-label="Source"
          value={source}
          onChange={(e) => setSource(e.target.value)}
        >
          {SOURCES.map((s) => (
            <option key={s.key} value={s.key}>
              {s.label}
            </option>
          ))}
        </select>
      )}
      <span className="mx-muted-label">→</span>
      <select
        className="mx-select"
        aria-label="Target"
        value={target}
        onChange={(e) => setTarget(e.target.value)}
      >
        <option value="">Pick a target…</option>
        {choices.map((c) => (
          <option key={c.key} value={c.key}>
            {c.label}
          </option>
        ))}
      </select>
      <ProtoKnob param={DEPTH_DEF} value={depth} onChange={setDepth} />
      <button type="button" className="mx-btn" onClick={add} disabled={target === ''}>
        Assign
      </button>
    </div>
  )
}

export function AssignmentList({ filter }: { filter?: (a: Assignment) => boolean }) {
  const { mix } = useProtoMixState()
  const list = filter ? mix.mod.assignments.filter(filter) : mix.mod.assignments
  if (list.length === 0) return <p className="mx-muted-label">No assignments yet.</p>
  return (
    <div className="mx-assign-list">
      {list.map((a) => (
        <AssignmentRow key={a.id} a={a} />
      ))}
    </div>
  )
}
