// PROTOTYPE (#86) — throwaway; lives on branch proto/mixer only.
/**
 * Variant B · Rack rows. The mixer is a table read left to right: one row per
 * engine with its name, four inline slot chips, the sends and pan as small
 * knobs, a horizontal fader with its meter, mute and solo; the returns and the
 * master section are rows of the same table beneath. Nothing floats: a slot
 * chip expands its editor as a row right under its strip. Modulation is a
 * second table: each source a row with its settings and its assignments as
 * chips on the same line, the macros one row of eight knobs. The engine
 * panel's effects row shares the mod-wheel row's line, so it costs no height.
 */
import {
  DIVISIONS,
  type Division,
  ENGINES,
  type EngineDef,
  type EngineId,
  getEngine,
  REVERB_TYPES,
  type ReverbType,
} from '@usyn/sc-core/engines'
import { useState } from 'react'
import { EngineGlyph } from '../icons.js'
import { MacroRow } from '../MacroRow.js'
import { ProtoKnob } from './ProtoKnob.js'
import {
  DELAY_DEFS,
  formatDb,
  INSERT_SHORT,
  MASTER_DEFS,
  pct,
  REVERB_DEFS,
  STRIP_DEFS,
  sourceShort,
  stripKey,
  targetLabel,
} from './proto-data.js'
import { useProtoMixState } from './proto-mix-context.js'
import { writeParams } from './proto-params.js'
import {
  AddAssignment,
  AssignmentRow,
  FollowerModule,
  HFader,
  LfoModule,
  MacroBank,
  MuteSolo,
  SlotChip,
  SlotEditor,
  useStripMeter,
} from './proto-widgets.js'
import './MixerProtoB.css'

export function MixerB({ tab }: { tab: 'mix' | 'mod' }) {
  return (
    <section className="mx mxB" aria-label="Mixer">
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
            ? 'A chip opens its effect in place'
            : 'A source’s assignments sit on its row'}
        </span>
      </header>
      {tab === 'mix' ? <TableB /> : <ModB />}
    </section>
  )
}

function TableB() {
  const [open, setOpen] = useState<{ engine: EngineId; slot: number } | null>(null)
  return (
    <div className="mxB-table" data-label="Strips">
      <div className="mxB-row mxB-header">
        <span>Engine</span>
        <span>Inserts</span>
        <span>Sends · pan</span>
        <span>Level</span>
        <span />
      </div>
      {ENGINES.map((engine) => (
        <StripRowB
          key={engine.id}
          engine={engine.id}
          openSlot={open?.engine === engine.id ? open.slot : null}
          onOpen={(slot) => setOpen(slot === null ? null : { engine: engine.id, slot })}
        />
      ))}
      <ReverbRowB />
      <DelayRowB />
      <MasterRowB />
    </div>
  )
}

function StripRowB({
  engine,
  openSlot,
  onOpen,
}: {
  engine: EngineId
  openSlot: number | null
  onOpen: (slot: number | null) => void
}) {
  const { mix, actions } = useProtoMixState()
  const strip = mix.strips[engine]
  const meter = useStripMeter(engine)
  const def = getEngine(engine)
  return (
    <>
      <div className="mxB-row" data-muted={strip.mute}>
        <span className="mxB-name">
          <EngineGlyph engine={engine} />
          {def.label}
        </span>
        <span className="mxB-chips">
          {mix.inserts[engine].map((insert, slot) => (
            <SlotChip
              // biome-ignore lint/suspicious/noArrayIndexKey: slots are positions
              key={slot}
              slot={slot}
              insert={insert}
              open={openSlot === slot}
              onClick={() => onOpen(openSlot === slot ? null : slot)}
            />
          ))}
        </span>
        <span className="mxB-knobs">
          <ProtoKnob
            param={STRIP_DEFS.sendReverb}
            value={strip.sendReverb}
            onChange={(v) => actions.setStrip(engine, { sendReverb: v })}
            learnKey={stripKey(engine, 'sendReverb')}
          />
          <ProtoKnob
            param={STRIP_DEFS.sendDelay}
            value={strip.sendDelay}
            onChange={(v) => actions.setStrip(engine, { sendDelay: v })}
            learnKey={stripKey(engine, 'sendDelay')}
          />
          <ProtoKnob
            param={STRIP_DEFS.pan}
            value={strip.pan}
            onChange={(v) => actions.setStrip(engine, { pan: v })}
            learnKey={stripKey(engine, 'pan')}
          />
        </span>
        <span className="mxB-level">
          <HFader
            db={strip.levelDb}
            meter={meter}
            onChange={(db) => actions.setStrip(engine, { levelDb: db })}
            label={`${def.label} level`}
          />
          <span className="mx-db">{formatDb(strip.levelDb)}</span>
        </span>
        <span className="mxB-ms">
          <MuteSolo engine={engine} compact />
        </span>
      </div>
      {openSlot !== null && (
        <div className="mxB-expand">
          <SlotEditor
            engine={engine}
            slot={openSlot}
            floating={false}
            onClose={() => onOpen(null)}
          />
        </div>
      )}
    </>
  )
}

function ReverbRowB() {
  const { mix, actions } = useProtoMixState()
  const r = mix.returns.reverb
  return (
    <div className="mxB-row mxB-return">
      <span className="mxB-name">Reverb</span>
      <span className="mxB-chips">
        <span className="mx-seg" data-label="Reverb type">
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
        </span>
        <span className="mx-muted-label">return</span>
      </span>
      <span className="mxB-knobs">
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
      </span>
      <span className="mxB-level">
        <HFader
          db={r.levelDb}
          meter={0.4}
          onChange={(db) => actions.setReverb({ levelDb: db })}
          label="Reverb return level"
        />
        <span className="mx-db">{formatDb(r.levelDb)}</span>
      </span>
      <span />
    </div>
  )
}

function DelayRowB() {
  const { mix, actions } = useProtoMixState()
  const d = mix.returns.delay
  return (
    <div className="mxB-row mxB-return">
      <span className="mxB-name">Delay</span>
      <span className="mxB-chips">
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
        <span className="mx-muted-label">return</span>
      </span>
      <span className="mxB-knobs">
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
      </span>
      <span className="mxB-level">
        <HFader
          db={d.levelDb}
          meter={0.3}
          onChange={(db) => actions.setDelay({ levelDb: db })}
          label="Delay return level"
        />
        <span className="mx-db">{formatDb(d.levelDb)}</span>
      </span>
      <span />
    </div>
  )
}

const MASTER_KEYS = [
  'lowDb',
  'midDb',
  'highDb',
  'compThresholdDb',
  'compRatio',
  'compAttackMs',
  'compReleaseMs',
  'compMakeupDb',
] as const

function MasterRowB() {
  const { mix, actions } = useProtoMixState()
  return (
    <div className="mxB-row mxB-master">
      <span className="mxB-name">Master</span>
      <span className="mxB-master-knobs">
        <span className="mx-muted-label">EQ</span>
        {MASTER_KEYS.slice(0, 3).map((k) => (
          <ProtoKnob
            key={k}
            param={MASTER_DEFS[k]}
            value={mix.master[k]}
            onChange={(v) => actions.setMaster({ [k]: v })}
          />
        ))}
        <span className="mx-muted-label">Comp</span>
        {MASTER_KEYS.slice(3).map((k) => (
          <ProtoKnob
            key={k}
            param={MASTER_DEFS[k]}
            value={mix.master[k]}
            onChange={(v) => actions.setMaster({ [k]: v })}
          />
        ))}
        <span className="mx-muted-label mxB-master-note">Volume and limiter: the header</span>
      </span>
    </div>
  )
}

function ModB() {
  const { mix } = useProtoMixState()
  return (
    <div className="mxB-mod">
      <div className="mxB-modrows">
        {[0, 1, 2, 3].map((i) => (
          <div className="mxB-modrow" key={i}>
            <LfoModule index={i} compact />
            <div className="mxB-cords">
              {mix.mod.assignments
                .filter((a) => a.source.kind === 'lfo' && a.source.index === i)
                .map((a) => (
                  <AssignmentRow key={a.id} a={a} />
                ))}
            </div>
          </div>
        ))}
        <div className="mxB-modrow">
          <FollowerModule compact />
          <div className="mxB-cords">
            {mix.mod.assignments
              .filter((a) => a.source.kind === 'follower')
              .map((a) => (
                <AssignmentRow key={a.id} a={a} />
              ))}
          </div>
        </div>
      </div>
      <div className="mxB-macrorow">
        <MacroBank size={38} />
        <div className="mxB-cords mxB-macro-cords">
          {mix.mod.assignments
            .filter((a) => a.source.kind === 'macro')
            .map((a) => (
              <div key={a.id} className="mxB-cord-line">
                <span className="mx-src">{sourceShort(a.source)}</span>
                <span className="mx-assign-target">{targetLabel(a.target)}</span>
              </div>
            ))}
        </div>
      </div>
      <AddAssignment />
    </div>
  )
}

/** The engine panel's effects row, variant B: the mod wheel and the slots on one line. */
export function EffectsRowB({ engine, amount }: { engine: EngineDef; amount: number }) {
  const { mix } = useProtoMixState()
  const [open, setOpen] = useState<number | null>(null)
  const strip = mix.strips[engine.id]
  return (
    <div className="fxB-wrap">
      <MacroRow engine={engine} amount={amount} />
      <section className="fxB" aria-label="Effects">
        <span className="fxB-caption">Effects</span>
        {mix.inserts[engine.id].map((insert, slot) => (
          <SlotChip
            // biome-ignore lint/suspicious/noArrayIndexKey: slots are positions
            key={slot}
            slot={slot}
            insert={insert}
            open={open === slot}
            onClick={() => setOpen(open === slot ? null : slot)}
          />
        ))}
        <span className="fxB-sends" title="Sends to the reverb and the delay">
          {pct(strip.sendReverb)} · {pct(strip.sendDelay)}
        </span>
        {open !== null && (
          <SlotEditor
            engine={engine.id}
            slot={open}
            onClose={() => setOpen(null)}
            style={{ bottom: 'calc(100% + 8px)', right: 0 }}
          />
        )}
      </section>
    </div>
  )
}

export const CHIP_SHORT = INSERT_SHORT
