/**
 * The Mix tab (#96, the picked variant B): one row per engine in rail order —
 * its name, its four insert slots as chips, its Reverb, Delay and Drive sends
 * and its Pan as labelled knobs, its level as a fader, Mute and Solo — then
 * the three returns and the master section as rows of their own. A chip opens its
 * slot's editor inline under the engine's row; the engine rows scroll if the
 * open editor needs the room, the returns and the master never leave the
 * window. Every knob and fader is learnable by right-click (#93).
 */
import {
  DIVISIONS,
  ENGINE_IDS,
  ENGINES,
  type EngineId,
  type MixState,
  RETURN_METER_IDS,
  REVERB_TYPES,
  type ReverbType,
  type StripState,
} from '@usyn/sc-core/engines'
import { useEffect, useRef, useState } from 'react'
import type { K2Strip } from '../../input/k2-layout.js'
import { stripTarget } from '../../lib/midi-learn-view.js'
import {
  delayParam,
  driveParam,
  MASTER_COMP_FIELDS,
  MASTER_EQ_FIELDS,
  MASTER_OUT_FIELDS,
  masterParam,
  REVERB_LABELS,
  reverbParam,
  stripParam,
} from '../../lib/mixer-params.js'
import { assignmentOn } from '../../lib/mixer-view.js'
import { isSurface } from '../../lib/surface-mode.js'
import { k2Store, mixActions, useInstrument } from '../../state/app-stores.js'
import { selectApp, selectMix, selectModulation } from '../../state/instrument.js'
import { useStore } from '../../state/store.js'
import { usyn } from '../../usyn-client.js'
import { EngineGlyph } from '../icons.js'
import { InsertEditor } from './InsertEditor.js'
import { LevelFader } from './LevelFader.js'
import { LimiterLight, LoudestMark } from './LimiterLight.js'
import { LoudnessReadout } from './LoudnessReadout.js'
import { MixerKnob } from './MixerKnob.js'
import { MixerSelect } from './MixerSelect.js'
import { SlotChip } from './SlotChip.js'

interface OpenSlot {
  readonly engine: EngineId
  readonly slot: number
}

const DIVISION_OPTIONS = DIVISIONS.map((division) => ({ id: division, label: division }))

export function MixTable() {
  const mix = useInstrument(selectMix)
  const [open, setOpen] = useState<OpenSlot | null>(null)
  const toggle = (engine: EngineId, slot: number) =>
    setOpen((current) =>
      current?.engine === engine && current.slot === slot ? null : { engine, slot },
    )
  return (
    <div className="mixer-table">
      <div className="mixer-row mixer-header" aria-hidden="true">
        <span>Engine</span>
        <span>Inserts</span>
        <span>Sends and pan</span>
        <span>Level</span>
        <span />
      </div>
      <div className="mixer-strips">
        {ENGINES.map((engine) => (
          <StripRow
            key={engine.id}
            engine={engine.id}
            label={engine.label}
            strip={mix.strips[engine.id]}
            mix={mix}
            openSlot={open?.engine === engine.id ? open.slot : null}
            onToggle={(slot) => toggle(engine.id, slot)}
            onClose={() => setOpen(null)}
            onMoved={(slot) => setOpen({ engine: engine.id, slot })}
          />
        ))}
      </div>
      <div className="mixer-fixed">
        <ReverbRow mix={mix} />
        <DelayRow mix={mix} />
        <DriveRow mix={mix} />
        <MasterRow mix={mix} />
      </div>
    </div>
  )
}

/** The Xone:K2 column (1-4) that holds `strip` on the K2's page, while a K2 is taken. */
function useK2Column(strip: K2Strip): number | undefined {
  return useStore(k2Store, (k2) => {
    const column = k2.active ? k2.strips.indexOf(strip) : -1
    return column < 0 ? undefined : column + 1
  })
}

function StripRow({
  engine,
  label,
  strip,
  mix,
  openSlot,
  onToggle,
  onClose,
  onMoved,
}: {
  engine: EngineId
  label: string
  strip: StripState
  mix: MixState
  openSlot: number | null
  onToggle: (slot: number) => void
  onClose: () => void
  onMoved: (slot: number) => void
}) {
  const mod = useInstrument(selectModulation)
  const k2Column = useK2Column(engine)
  const knob = (control: 'sendReverb' | 'sendDelay' | 'sendDrive' | 'pan') => (
    <MixerKnob
      param={stripParam(control)}
      value={strip[control]}
      edit={{ kind: 'strip', engine, control }}
      learnTarget={stripTarget(engine, control)}
      assignment={assignmentOn(mod, { kind: 'strip', engine, control })}
    />
  )
  return (
    <>
      <div
        className="mixer-row mixer-strip"
        data-engine={engine}
        data-k2={k2Column}
        data-muted={strip.mute || undefined}
        data-solo={strip.solo || undefined}
      >
        <span className="mixer-name">
          <EngineGlyph engine={engine} />
          {label}
          <LoudestMark index={ENGINE_IDS.indexOf(engine)} />
        </span>
        <span className="mixer-chips">
          {mix.inserts[engine].map((insert, slot) => (
            <SlotChip
              // biome-ignore lint/suspicious/noArrayIndexKey: the slots are fixed positions
              key={slot}
              slot={slot}
              insert={insert}
              open={openSlot === slot}
              onToggle={() => onToggle(slot)}
            />
          ))}
        </span>
        <span className="mixer-knobs">
          {knob('sendReverb')}
          {knob('sendDelay')}
          {knob('sendDrive')}
          {knob('pan')}
        </span>
        <LevelFader
          label={`${label} level`}
          value={strip.levelDb}
          edit={{ kind: 'strip', engine, control: 'levelDb' }}
          learnTarget={stripTarget(engine, 'levelDb')}
          meter={ENGINE_IDS.indexOf(engine)}
        />
        <span className="mixer-ms">
          <button
            type="button"
            className="button mixer-button"
            data-tone="mute"
            aria-pressed={strip.mute}
            aria-label={`Mute ${label}`}
            title={`Mute ${label}`}
            onClick={() => mixActions.mix({ strips: { [engine]: { mute: !strip.mute } } })}
          >
            M
          </button>
          <button
            type="button"
            className="button mixer-button"
            data-tone="solo"
            aria-pressed={strip.solo}
            aria-label={`Solo ${label}`}
            title={`Solo ${label}`}
            onClick={() => mixActions.mix({ strips: { [engine]: { solo: !strip.solo } } })}
          >
            S
          </button>
        </span>
      </div>
      {openSlot !== null && (
        <div className="mixer-expand">
          <InsertEditor
            engine={engine}
            slot={openSlot}
            insert={mix.inserts[engine][openSlot] ?? null}
            onClose={onClose}
            onMoved={onMoved}
          />
        </div>
      )}
    </>
  )
}

function ReverbRow({ mix }: { mix: MixState }) {
  const { reverb } = mix.returns
  return (
    <div className="mixer-row mixer-return" data-return="reverb">
      <span className="mixer-name">Reverb</span>
      <span className="mixer-chips">
        {/* biome-ignore lint/a11y/useSemanticElements: a fieldset can't take the segmented look */}
        <span className="segmented" role="group" aria-label="Reverb type">
          {REVERB_TYPES.map((type: ReverbType) => (
            <button
              key={type}
              type="button"
              className="segment"
              data-selected={type === reverb.type}
              aria-pressed={type === reverb.type}
              onClick={() => {
                if (type !== reverb.type) mixActions.mix({ returns: { reverb: { type } } })
              }}
            >
              {REVERB_LABELS[type]}
            </button>
          ))}
        </span>
      </span>
      <span className="mixer-knobs">
        <MixerKnob
          param={reverbParam('size')}
          value={reverb.size}
          edit={{ kind: 'reverb', field: 'size' }}
        />
        <MixerKnob
          param={reverbParam('damp')}
          value={reverb.damp}
          edit={{ kind: 'reverb', field: 'damp' }}
        />
        <MixerKnob
          param={reverbParam('duck')}
          value={reverb.duck}
          edit={{ kind: 'reverb', field: 'duck' }}
        />
      </span>
      <LevelFader
        label="Reverb return level"
        value={reverb.levelDb}
        edit={{ kind: 'reverb', field: 'levelDb' }}
        meter={RETURN_METER_IDS.reverb}
      />
      <span />
    </div>
  )
}

/**
 * The delay's brake (#186): a hold button. While it is down the echo slows to
 * a stop; let go, it comes back. Main's state is what lights it, and a press
 * that ends anywhere (the pointer leaves, is cancelled, the window loses it)
 * lets go: a brake is never left on by a lost pointer-up.
 */
function BrakeButton({ braking }: { braking: boolean }) {
  const held = useRef(false)
  const set = (brake: boolean) => {
    if (held.current === brake) return
    held.current = brake
    mixActions.mix({ returns: { delay: { brake } } })
  }
  // Unmounted while held (the mixer closed under the finger): let go.
  useEffect(
    () => () => {
      if (held.current) mixActions.mix({ returns: { delay: { brake: false } } })
    },
    [],
  )
  return (
    <button
      type="button"
      className="button mixer-button"
      data-tone="on"
      data-delay="brake"
      aria-pressed={braking}
      title="Brake: hold to slow the echo to a stop; let go and it comes back."
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture?.(event.pointerId)
        set(true)
      }}
      onPointerUp={() => set(false)}
      onPointerCancel={() => set(false)}
      onLostPointerCapture={() => set(false)}
      onBlur={() => set(false)}
      onKeyDown={(event) => {
        if ((event.key === ' ' || event.key === 'Enter') && !event.repeat) set(true)
      }}
      onKeyUp={(event) => {
        if (event.key === ' ' || event.key === 'Enter') set(false)
      }}
    >
      Brake
    </button>
  )
}

function DelayRow({ mix }: { mix: MixState }) {
  const { delay } = mix.returns
  return (
    <div className="mixer-row mixer-return" data-return="delay">
      <span className="mixer-name">Delay</span>
      <span className="mixer-chips">
        <MixerSelect
          label="Delay time"
          value={delay.division}
          options={DIVISION_OPTIONS}
          className="mixer-select-narrow"
          onChange={(division) => mixActions.mix({ returns: { delay: { division } } })}
        />
        <button
          type="button"
          className="button mixer-button"
          data-tone="on"
          aria-pressed={delay.pingPong}
          onClick={() => mixActions.mix({ returns: { delay: { pingPong: !delay.pingPong } } })}
        >
          Ping-pong
        </button>
        <button
          type="button"
          className="button mixer-button"
          data-tone="on"
          data-delay="freeze"
          aria-pressed={delay.freeze}
          title="Freeze: hold the loop as it is. Nothing new goes in, and it keeps its time while the tempo moves."
          onClick={() => mixActions.mix({ returns: { delay: { freeze: !delay.freeze } } })}
        >
          Freeze
        </button>
        <BrakeButton braking={delay.brake} />
      </span>
      <span className="mixer-knobs">
        <MixerKnob
          param={delayParam('feedback')}
          value={delay.feedback}
          edit={{ kind: 'delay', field: 'feedback' }}
        />
        <MixerKnob
          param={delayParam('dampHz')}
          value={delay.dampHz}
          edit={{ kind: 'delay', field: 'dampHz' }}
        />
      </span>
      <LevelFader
        label="Delay return level"
        value={delay.levelDb}
        edit={{ kind: 'delay', field: 'levelDb' }}
        meter={RETURN_METER_IDS.delay}
      />
      <span />
    </div>
  )
}

/** The drive return's row (#189): how hard its sends are driven, and its level into the mix. */
function DriveRow({ mix }: { mix: MixState }) {
  const { drive } = mix.returns
  return (
    <div className="mixer-row mixer-return" data-return="drive">
      <span className="mixer-name">Drive</span>
      <span className="mixer-chips" />
      <span className="mixer-knobs">
        <MixerKnob
          param={driveParam('driveDb')}
          value={drive.driveDb}
          edit={{ kind: 'drive', field: 'driveDb' }}
        />
      </span>
      <LevelFader
        label="Drive return level"
        value={drive.levelDb}
        edit={{ kind: 'drive', field: 'levelDb' }}
        meter={RETURN_METER_IDS.drive}
      />
      <span />
    </div>
  )
}

/**
 * The mono check (#188): hear the mix in mono, to check it survives a mono
 * speaker. A listening aid of the Mac's: main's state lights it, it is never
 * stored, and a recording starting switches it off: then the button wears a
 * mark and its title says why, until it is switched again (the post window
 * has the line too). The note takes no room of its own: the row has none.
 * Needs SC running.
 */
function MonoCheck() {
  const booted = useInstrument((state) => selectApp(state).booted)
  const mono = useInstrument((state) => selectApp(state).masterMono)
  const note = useInstrument((state) => selectApp(state).masterMonoNote)
  return (
    <button
      type="button"
      className="button mixer-button"
      data-tone="solo"
      data-master="mono"
      data-note={note ? '' : undefined}
      aria-pressed={mono}
      disabled={!booted}
      title={
        note ?? 'Mono check: hear the mix in mono. Never saved, and a recording switches it off.'
      }
      onClick={() => {
        usyn.setMasterMono(!mono).catch((err: unknown) => {
          console.error(`[usyn] could not switch the mono check: ${String(err)}`)
        })
      }}
    >
      Mono
    </button>
  )
}

function MasterRow({ mix }: { mix: MixState }) {
  const { master } = mix
  const k2Column = useK2Column('master')
  return (
    <div className="mixer-row mixer-master" data-k2={k2Column}>
      <span className="mixer-name">
        Master
        <LimiterLight />
      </span>
      <span className="mixer-master-knobs">
        <span className="mixer-caption">EQ</span>
        {MASTER_EQ_FIELDS.map((field) => (
          <MixerKnob
            key={field}
            param={masterParam(field, master[field])}
            value={master[field]}
            edit={{ kind: 'master', field }}
          />
        ))}
        <span className="mixer-caption">Comp</span>
        {MASTER_COMP_FIELDS.map((field) => (
          <MixerKnob
            key={field}
            param={masterParam(field, master[field])}
            value={master[field]}
            edit={{ kind: 'master', field }}
          />
        ))}
        {MASTER_OUT_FIELDS.map((field) => (
          <MixerKnob
            key={field}
            param={masterParam(field, master[field])}
            value={master[field]}
            edit={{ kind: 'master', field }}
          />
        ))}
        {!isSurface() && <MonoCheck />}
      </span>
      {!isSurface() && <LoudnessReadout />}
    </div>
  )
}
