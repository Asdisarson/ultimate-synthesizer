// PROTOTYPE (#86) — throwaway; lives on branch proto/mixer only.
/**
 * Variant C · Strips + inspector. The mixer is two panes: on the left, nine
 * compact cards (seven strips, two returns) and the master, each a glance
 * (slots as four small squares, level and pan knobs, a meter, mute and solo);
 * on the right, an inspector for whatever is selected, with every param of
 * its inserts, sends or section laid out in full. The eight macro knobs stay
 * in a bank along the bottom on both tabs, like a hardware macro row. The
 * modulation tab puts the sources on the left and the selected source's
 * assignments in the inspector. The engine panel's effects row is four squares
 * in the engine head, beside the preset bar.
 */
import {
  DIVISIONS,
  type Division,
  defaultInsertParams,
  ENGINES,
  type EngineId,
  getEngine,
  INSERT_TYPES,
  type InsertType,
  REVERB_TYPES,
  type ReverbType,
} from '@usyn/sc-core/engines'
import { useState } from 'react'
import { EngineGlyph } from '../icons.js'
import { ProtoKnob } from './ProtoKnob.js'
import {
  DELAY_DEFS,
  formatDb,
  INSERT_LABELS,
  INSERT_SHORT,
  MASTER_DEFS,
  REVERB_DEFS,
  STRIP_DEFS,
  stripKey,
} from './proto-data.js'
import { useProtoMixState } from './proto-mix-context.js'
import { writeParams } from './proto-params.js'
import {
  AddAssignment,
  AssignmentList,
  FollowerModule,
  LfoModule,
  MacroBank,
  MuteSolo,
  SlotEditor,
  useStripMeter,
} from './proto-widgets.js'
import './MixerProtoC.css'

type Selection =
  | { kind: 'strip'; engine: EngineId; slot?: number }
  | { kind: 'reverb' }
  | { kind: 'delay' }
  | { kind: 'master' }
type SourceSel = { kind: 'lfo'; index: number } | { kind: 'follower' }

/** What the engine panel's row asked the mixer to open (a module-level hand-off, prototype only). */
let requested: Selection | null = null
export function requestSelection(sel: Selection): void {
  requested = sel
}

export function MixerC({ tab }: { tab: 'mix' | 'mod' }) {
  const [sel, setSel] = useState<Selection>(
    () => requested ?? { kind: 'strip', engine: 'subtractive' },
  )
  const [src, setSrc] = useState<SourceSel>({ kind: 'lfo', index: 0 })
  requested = null
  return (
    <section className="mx mxC" aria-label="Mixer">
      <header className="mx-head">
        <h2>Mixer</h2>
        <div className="mx-tabs">
          <button
            type="button"
            className="mx-tab"
            data-selected={tab === 'mix'}
            onClick={() => writeParams({ view: 'mixer' })}
          >
            Mix
          </button>
          <button
            type="button"
            className="mx-tab"
            data-selected={tab === 'mod'}
            onClick={() => writeParams({ view: 'mod' })}
          >
            Modulation
          </button>
        </div>
        <span className="mx-head-note">
          {tab === 'mix'
            ? 'Pick a strip; the inspector shows all of it'
            : 'Pick a source; the inspector lists what it moves'}
        </span>
      </header>
      <div className="mxC-body">
        {tab === 'mix' ? (
          <>
            <div className="mxC-cards">
              {ENGINES.map((engine) => (
                <CardC
                  key={engine.id}
                  engine={engine.id}
                  selected={sel.kind === 'strip' && sel.engine === engine.id}
                  onSelect={(slot) => setSel({ kind: 'strip', engine: engine.id, slot })}
                />
              ))}
              <ReturnCardC
                kind="reverb"
                selected={sel.kind === 'reverb'}
                onSelect={() => setSel({ kind: 'reverb' })}
              />
              <ReturnCardC
                kind="delay"
                selected={sel.kind === 'delay'}
                onSelect={() => setSel({ kind: 'delay' })}
              />
              <MasterCardC
                selected={sel.kind === 'master'}
                onSelect={() => setSel({ kind: 'master' })}
              />
            </div>
            <InspectorC sel={sel} />
          </>
        ) : (
          <>
            <div className="mxC-sources">
              {[0, 1, 2, 3].map((i) => (
                <button
                  key={i}
                  type="button"
                  className="mxC-source"
                  data-selected={src.kind === 'lfo' && src.index === i}
                  onClick={() => setSrc({ kind: 'lfo', index: i })}
                >
                  <LfoModule index={i} compact />
                </button>
              ))}
              <button
                type="button"
                className="mxC-source"
                data-selected={src.kind === 'follower'}
                onClick={() => setSrc({ kind: 'follower' })}
              >
                <FollowerModule compact />
              </button>
            </div>
            <aside className="mxC-inspector" aria-label="Assignments">
              <h3>{src.kind === 'lfo' ? `LFO ${src.index + 1}` : 'Follower'} moves</h3>
              <AssignmentList
                filter={(a) =>
                  src.kind === 'lfo'
                    ? a.source.kind === 'lfo' && a.source.index === src.index
                    : a.source.kind === 'follower'
                }
              />
              <AddAssignment fixedSource={src} />
            </aside>
          </>
        )}
      </div>
      <div className="mxC-bank">
        <span className="mxC-bank-caption">Macros</span>
        <MacroBank size={34} short />
        <span className="mx-muted-label">Right-click a macro to learn a controller</span>
      </div>
    </section>
  )
}

function CardC({
  engine,
  selected,
  onSelect,
}: {
  engine: EngineId
  selected: boolean
  onSelect: (slot?: number) => void
}) {
  const { mix, actions } = useProtoMixState()
  const strip = mix.strips[engine]
  const meter = useStripMeter(engine)
  const def = getEngine(engine)
  return (
    <section className="mxC-card" data-selected={selected} aria-label={`${def.label} strip`}>
      <button type="button" className="mxC-card-name" onClick={() => onSelect()}>
        <EngineGlyph engine={engine} />
        {def.label}
      </button>
      <div className="mxC-squares">
        {mix.inserts[engine].map((insert, slot) => (
          <button
            // biome-ignore lint/suspicious/noArrayIndexKey: slots are positions
            key={slot}
            type="button"
            className="mxC-square"
            data-empty={!insert}
            data-bypass={insert?.bypass ?? false}
            title={insert ? INSERT_LABELS[insert.type] : `Slot ${slot + 1}: empty`}
            onClick={() => onSelect(slot)}
          >
            {insert ? INSERT_SHORT[insert.type].slice(0, 2) : ''}
          </button>
        ))}
      </div>
      <div className="mxC-knobs">
        <ProtoKnob
          param={STRIP_DEFS.levelDb}
          value={strip.levelDb}
          onChange={(v) => actions.setStrip(engine, { levelDb: v })}
          learnKey={stripKey(engine, 'levelDb')}
        />
        <ProtoKnob
          param={STRIP_DEFS.pan}
          value={strip.pan}
          onChange={(v) => actions.setStrip(engine, { pan: v })}
          learnKey={stripKey(engine, 'pan')}
        />
      </div>
      <span className="mx-hmeter mxC-meter" aria-hidden="true">
        <span style={{ transform: `scaleX(${meter})` }} />
      </span>
      <div className="mxC-ms">
        <MuteSolo engine={engine} compact />
      </div>
    </section>
  )
}

function ReturnCardC({
  kind,
  selected,
  onSelect,
}: {
  kind: 'reverb' | 'delay'
  selected: boolean
  onSelect: () => void
}) {
  const { mix } = useProtoMixState()
  const r = mix.returns[kind]
  return (
    <section className="mxC-card mxC-return" data-selected={selected} aria-label={`${kind} return`}>
      <button type="button" className="mxC-card-name" onClick={onSelect}>
        {kind === 'reverb' ? 'Reverb' : 'Delay'}
      </button>
      <span className="mx-muted-label">
        {kind === 'reverb'
          ? mix.returns.reverb.type === 'gverb'
            ? 'GVerb'
            : 'FreeVerb'
          : mix.returns.delay.division}
      </span>
      <span className="mxC-card-db">{formatDb(r.levelDb)}</span>
    </section>
  )
}

function MasterCardC({ selected, onSelect }: { selected: boolean; onSelect: () => void }) {
  const { mix } = useProtoMixState()
  const m = mix.master
  return (
    <section className="mxC-card mxC-return" data-selected={selected} aria-label="Master section">
      <button type="button" className="mxC-card-name" onClick={onSelect}>
        Master
      </button>
      <span className="mx-muted-label">
        EQ {m.lowDb === 0 && m.midDb === 0 && m.highDb === 0 ? 'flat' : 'on'}
      </span>
      <span className="mxC-card-db">
        {m.compRatio === 1 ? 'no comp' : `${m.compRatio.toFixed(0)}:1`}
      </span>
    </section>
  )
}

const EQ_KEYS = ['lowDb', 'lowHz', 'midDb', 'midHz', 'highDb', 'highHz'] as const
const COMP_KEYS = [
  'compThresholdDb',
  'compRatio',
  'compAttackMs',
  'compReleaseMs',
  'compMakeupDb',
] as const

function InspectorC({ sel }: { sel: Selection }) {
  const { mix, actions } = useProtoMixState()
  if (sel.kind === 'strip') {
    const strip = mix.strips[sel.engine]
    const def = getEngine(sel.engine)
    return (
      <aside className="mxC-inspector" aria-label={`${def.label} inspector`}>
        <h3>{def.label}</h3>
        <div className="mxC-insp-row">
          <ProtoKnob
            param={STRIP_DEFS.sendReverb}
            value={strip.sendReverb}
            onChange={(v) => actions.setStrip(sel.engine, { sendReverb: v })}
            learnKey={stripKey(sel.engine, 'sendReverb')}
          />
          <ProtoKnob
            param={STRIP_DEFS.sendDelay}
            value={strip.sendDelay}
            onChange={(v) => actions.setStrip(sel.engine, { sendDelay: v })}
            learnKey={stripKey(sel.engine, 'sendDelay')}
          />
          <span className="mx-muted-label">Sends, after the fader</span>
        </div>
        <div className="mxC-insp-slots">
          {mix.inserts[sel.engine].map((insert, slot) =>
            insert ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: slots are positions
              <SlotEditor key={slot} engine={sel.engine} slot={slot} floating={false} />
            ) : (
              // biome-ignore lint/suspicious/noArrayIndexKey: slots are positions
              <EmptySlotC key={slot} engine={sel.engine} slot={slot} />
            ),
          )}
        </div>
      </aside>
    )
  }
  if (sel.kind === 'reverb') {
    const r = mix.returns.reverb
    return (
      <aside className="mxC-inspector" aria-label="Reverb return">
        <h3>Reverb return</h3>
        <div className="mx-seg" data-label="Reverb type">
          {REVERB_TYPES.map((t) => (
            <button
              key={t}
              type="button"
              aria-pressed={r.type === t}
              onClick={() => actions.setReverb({ type: t as ReverbType })}
            >
              {t === 'freeverb' ? 'FreeVerb' : 'GVerb'}
            </button>
          ))}
        </div>
        <div className="mxC-insp-row">
          <ProtoKnob
            param={REVERB_DEFS.size}
            value={r.size}
            onChange={(v) => actions.setReverb({ size: v })}
          />
          <ProtoKnob
            param={REVERB_DEFS.damp}
            value={r.damp}
            onChange={(v) => actions.setReverb({ damp: v })}
          />
          <ProtoKnob
            param={REVERB_DEFS.levelDb}
            value={r.levelDb}
            onChange={(v) => actions.setReverb({ levelDb: v })}
          />
        </div>
      </aside>
    )
  }
  if (sel.kind === 'delay') {
    const d = mix.returns.delay
    return (
      <aside className="mxC-inspector" aria-label="Delay return">
        <h3>Delay return</h3>
        <div className="mxC-insp-row">
          <select
            className="mx-select"
            aria-label="Division"
            value={d.division}
            onChange={(e) => actions.setDelay({ division: e.target.value as Division })}
          >
            {DIVISIONS.map((div) => (
              <option key={div} value={div}>
                {div}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="mx-btn"
            data-tone="on"
            aria-pressed={d.pingPong}
            onClick={() => actions.setDelay({ pingPong: !d.pingPong })}
          >
            Ping-pong
          </button>
        </div>
        <div className="mxC-insp-row">
          <ProtoKnob
            param={DELAY_DEFS.feedback}
            value={d.feedback}
            onChange={(v) => actions.setDelay({ feedback: v })}
          />
          <ProtoKnob
            param={DELAY_DEFS.dampHz}
            value={d.dampHz}
            onChange={(v) => actions.setDelay({ dampHz: v })}
          />
          <ProtoKnob
            param={DELAY_DEFS.levelDb}
            value={d.levelDb}
            onChange={(v) => actions.setDelay({ levelDb: v })}
          />
        </div>
      </aside>
    )
  }
  return (
    <aside className="mxC-inspector" aria-label="Master section">
      <h3>Master section</h3>
      <h4 className="mx-muted-label">EQ</h4>
      <div className="mxC-insp-row">
        {EQ_KEYS.map((k) => (
          <ProtoKnob
            key={k}
            param={MASTER_DEFS[k]}
            value={mix.master[k]}
            onChange={(v) => actions.setMaster({ [k]: v })}
          />
        ))}
      </div>
      <h4 className="mx-muted-label">Compressor</h4>
      <div className="mxC-insp-row">
        {COMP_KEYS.map((k) => (
          <ProtoKnob
            key={k}
            param={MASTER_DEFS[k]}
            value={mix.master[k]}
            onChange={(v) => actions.setMaster({ [k]: v })}
          />
        ))}
      </div>
      <p className="mx-muted-label">Volume and the limiter stay in the header.</p>
    </aside>
  )
}

function EmptySlotC({ engine, slot }: { engine: EngineId; slot: number }) {
  const { actions } = useProtoMixState()
  return (
    <div className="mx-inline-editor mxC-empty">
      <h3>Slot {slot + 1}</h3>
      <select
        className="mx-select"
        aria-label="Add an effect"
        value=""
        onChange={(e) => {
          const type = e.target.value as InsertType
          if (INSERT_TYPES.includes(type))
            actions.setSlot(engine, slot, {
              type,
              bypass: false,
              params: defaultInsertParams(type),
            })
        }}
      >
        <option value="">Add an effect…</option>
        {INSERT_TYPES.map((t) => (
          <option key={t} value={t}>
            {INSERT_LABELS[t]}
          </option>
        ))}
      </select>
    </div>
  )
}

/** The engine panel's effects row, variant C: four squares in the engine head. */
export function EffectsRowC({ engine }: { engine: { id: EngineId } }) {
  const { mix } = useProtoMixState()
  const open = (slot?: number) => {
    requestSelection({ kind: 'strip', engine: engine.id, slot })
    writeParams({ view: 'mixer' })
  }
  return (
    <div className="fxC" data-label="Effects">
      <span className="mx-muted-label">Effects</span>
      <div className="mxC-squares">
        {mix.inserts[engine.id].map((insert, slot) => (
          <button
            // biome-ignore lint/suspicious/noArrayIndexKey: slots are positions
            key={slot}
            type="button"
            className="mxC-square"
            data-empty={!insert}
            data-bypass={insert?.bypass ?? false}
            title={
              insert
                ? `${INSERT_LABELS[insert.type]} — open in the mixer`
                : `Slot ${slot + 1}: empty — open in the mixer`
            }
            onClick={() => open(slot)}
          >
            {insert ? INSERT_SHORT[insert.type].slice(0, 2) : ''}
          </button>
        ))}
      </div>
      <button type="button" className="mx-btn" onClick={() => open()}>
        Mixer ›
      </button>
    </div>
  )
}
