// PROTOTYPE (#86) — throwaway; lives on branch proto/mixer only.
/**
 * Variant A · Console. The mixer is a wall of vertical strips, the hardware
 * metaphor: each engine top to bottom is its name, four stacked slot chips,
 * the two sends, pan, a long fader beside its meter, mute and solo; the two
 * returns are slimmer strips of the same shape, the master section a wider
 * one of knobs. Modulation is the second tab: the sources in a row, the macro
 * bank, the assignments as a list. A slot chip opens its editor as a popover
 * beside the strip. The engine panel's effects row is its own line under the
 * mod-wheel row.
 */
import {
  DIVISIONS,
  type Division,
  ENGINES,
  type EngineId,
  getEngine,
  REVERB_TYPES,
  type ReverbType,
} from '@usyn/sc-core/engines'
import { useState } from 'react'
import { EngineGlyph } from '../icons.js'
import { ProtoKnob } from './ProtoKnob.js'
import {
  DELAY_DEFS,
  formatDb,
  MASTER_DEFS,
  pct,
  REVERB_DEFS,
  SLOTS,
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
  SlotChip,
  SlotEditor,
  useStripMeter,
  VFader,
} from './proto-widgets.js'
import './MixerProtoA.css'

export function MixerA({ tab }: { tab: 'mix' | 'mod' }) {
  return (
    <section className="mx mxA" aria-label="Mixer">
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
            ? 'Seven strips, two returns, the master section'
            : 'Four LFOs, a follower, eight macros'}
        </span>
      </header>
      {tab === 'mix' ? <ConsoleA /> : <ModA />}
    </section>
  )
}

function ConsoleA() {
  const [open, setOpen] = useState<{ engine: EngineId; slot: number } | null>(null)
  return (
    <div className="mxA-console">
      {ENGINES.map((engine, index) => (
        <StripA
          key={engine.id}
          engine={engine.id}
          flip={index >= 5}
          openSlot={open?.engine === engine.id ? open.slot : null}
          onOpen={(slot) => setOpen(slot === null ? null : { engine: engine.id, slot })}
        />
      ))}
      <ReverbStripA />
      <DelayStripA />
      <MasterStripA />
    </div>
  )
}

function StripA({
  engine,
  flip,
  openSlot,
  onOpen,
}: {
  engine: EngineId
  flip: boolean
  openSlot: number | null
  onOpen: (slot: number | null) => void
}) {
  const { mix, actions } = useProtoMixState()
  const strip = mix.strips[engine]
  const meter = useStripMeter(engine)
  const def = getEngine(engine)
  return (
    <section className="mxA-strip" data-flip={flip} aria-label={`${def.label} strip`}>
      <header className="mxA-name">
        <EngineGlyph engine={engine} />
        <span>{def.label}</span>
      </header>
      <div className="mxA-slots">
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
      </div>
      {openSlot !== null && (
        <SlotEditor engine={engine} slot={openSlot} onClose={() => onOpen(null)} />
      )}
      <div className="mxA-sends">
        <ProtoKnob
          param={{ ...STRIP_DEFS.sendReverb, label: 'Rev' }}
          value={strip.sendReverb}
          onChange={(v) => actions.setStrip(engine, { sendReverb: v })}
          learnKey={stripKey(engine, 'sendReverb')}
        />
        <ProtoKnob
          param={{ ...STRIP_DEFS.sendDelay, label: 'Dly' }}
          value={strip.sendDelay}
          onChange={(v) => actions.setStrip(engine, { sendDelay: v })}
          learnKey={stripKey(engine, 'sendDelay')}
        />
      </div>
      <div className="mxA-pan">
        <ProtoKnob
          param={STRIP_DEFS.pan}
          value={strip.pan}
          onChange={(v) => actions.setStrip(engine, { pan: v })}
          learnKey={stripKey(engine, 'pan')}
        />
      </div>
      <div className="mxA-fader">
        <VFader
          db={strip.levelDb}
          meter={meter}
          onChange={(db) => actions.setStrip(engine, { levelDb: db })}
          label={`${def.label} level`}
        />
      </div>
      <span className="mxA-db">{formatDb(strip.levelDb)}</span>
      <div className="mxA-ms">
        <MuteSolo engine={engine} compact />
      </div>
    </section>
  )
}

function ReverbStripA() {
  const { mix, actions } = useProtoMixState()
  const r = mix.returns.reverb
  return (
    <section className="mxA-strip mxA-return" aria-label="Reverb return">
      <header className="mxA-name">
        <span>Reverb</span>
      </header>
      <div className="mx-seg" data-label="Reverb type">
        {REVERB_TYPES.map((t) => (
          <button
            key={t}
            type="button"
            aria-pressed={r.type === t}
            onClick={() => actions.setReverb({ type: t as ReverbType })}
          >
            {t === 'freeverb' ? 'Free' : 'GVerb'}
          </button>
        ))}
      </div>
      <div className="mxA-sends">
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
      </div>
      <div className="mxA-fader">
        <VFader
          db={r.levelDb}
          meter={0.4}
          onChange={(db) => actions.setReverb({ levelDb: db })}
          label="Reverb return level"
        />
      </div>
      <span className="mxA-db">{formatDb(r.levelDb)}</span>
      <span className="mx-muted-label mxA-foot">return</span>
    </section>
  )
}

function DelayStripA() {
  const { mix, actions } = useProtoMixState()
  const d = mix.returns.delay
  return (
    <section className="mxA-strip mxA-return" aria-label="Delay return">
      <header className="mxA-name">
        <span>Delay</span>
      </header>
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
        Ping
      </button>
      <div className="mxA-sends">
        <ProtoKnob
          param={{ ...DELAY_DEFS.feedback, label: 'Fdbk' }}
          value={d.feedback}
          onChange={(v) => actions.setDelay({ feedback: v })}
        />
        <ProtoKnob
          param={DELAY_DEFS.dampHz}
          value={d.dampHz}
          onChange={(v) => actions.setDelay({ dampHz: v })}
        />
      </div>
      <div className="mxA-fader">
        <VFader
          db={d.levelDb}
          meter={0.3}
          onChange={(db) => actions.setDelay({ levelDb: db })}
          label="Delay return level"
        />
      </div>
      <span className="mxA-db">{formatDb(d.levelDb)}</span>
      <span className="mx-muted-label mxA-foot">return</span>
    </section>
  )
}

const EQ_KEYS = ['lowDb', 'midDb', 'highDb', 'lowHz', 'midHz', 'highHz'] as const
const COMP_KEYS = [
  'compThresholdDb',
  'compRatio',
  'compAttackMs',
  'compReleaseMs',
  'compMakeupDb',
] as const

function MasterStripA() {
  const { mix, actions } = useProtoMixState()
  const m = mix.master
  return (
    <section className="mxA-strip mxA-master" aria-label="Master section">
      <header className="mxA-name">
        <span>Master</span>
      </header>
      <h4 className="mx-muted-label">EQ</h4>
      <div className="mxA-knobs">
        {EQ_KEYS.map((k) => (
          <ProtoKnob
            key={k}
            param={MASTER_DEFS[k]}
            value={m[k]}
            onChange={(v) => actions.setMaster({ [k]: v })}
          />
        ))}
      </div>
      <h4 className="mx-muted-label">Compressor</h4>
      <div className="mxA-knobs">
        {COMP_KEYS.map((k) => (
          <ProtoKnob
            key={k}
            param={MASTER_DEFS[k]}
            value={m[k]}
            onChange={(v) => actions.setMaster({ [k]: v })}
          />
        ))}
      </div>
      <p className="mx-muted-label mxA-foot">Volume and limiter: the header</p>
    </section>
  )
}

function ModA() {
  return (
    <div className="mxA-mod">
      <div className="mxA-sources">
        {[0, 1, 2, 3].map((i) => (
          <LfoModule key={i} index={i} />
        ))}
        <FollowerModule />
      </div>
      <MacroBank />
      <div className="mxA-assign">
        <h3 className="mx-muted-label">Assignments</h3>
        <AssignmentList />
        <AddAssignment />
      </div>
    </div>
  )
}

/** The engine panel's effects row, variant A: its own line under the mod wheel. */
export function EffectsRowA({ engine }: { engine: { id: EngineId } }) {
  const { mix } = useProtoMixState()
  const [open, setOpen] = useState<number | null>(null)
  const strip = mix.strips[engine.id]
  return (
    <section className="fxA" aria-label="Effects">
      <span className="fxA-caption">Effects</span>
      <div className="fxA-chips">
        {mix.inserts[engine.id].map((insert, slot) => (
          <SlotChip
            // biome-ignore lint/suspicious/noArrayIndexKey: slots are positions
            key={slot}
            slot={slot}
            insert={insert}
            short={false}
            open={open === slot}
            onClick={() => setOpen(open === slot ? null : slot)}
          />
        ))}
      </div>
      {open !== null && (
        <SlotEditor
          engine={engine.id}
          slot={open}
          onClose={() => setOpen(null)}
          style={{ bottom: 'calc(100% + 8px)', left: 90 }}
        />
      )}
      <span className="fxA-sends">
        <span className="mx-muted-label">Reverb</span> {pct(strip.sendReverb)}
        <span className="mx-muted-label">Delay</span> {pct(strip.sendDelay)}
        <span className="mx-muted-label">Level</span> {formatDb(strip.levelDb)}
      </span>
      <button
        type="button"
        className="mx-btn fxA-open"
        onClick={() => writeParams({ view: 'mixer' })}
      >
        Mixer ›
      </button>
    </section>
  )
}

export const SLOT_COUNT = SLOTS
