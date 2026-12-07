/**
 * The Bench view (#236): in the panel area in place of the engine panel, as the
 * mixer and the Scope view are. One row for the patch (its name, the saved
 * ones, Save, the Bench's level), the chain as a strip of chips, the module in
 * focus with its knobs, snapshots and roll, the Bench modulators and their
 * connections in a column beside it, and one amount per engine for what plays
 * into the chain (#237).
 *
 * A connection is made without wires: press Connect on a modulator, then click
 * the knob it should move. Every change goes to main as a Bench command; the
 * view keeps no patch of its own (`state/bench.ts`). Musical typing still
 * plays the rail's engine while it is up.
 */
import {
  BENCH_MODULES,
  type BenchConnection,
  type BenchModulator,
  type BenchPatch,
  type BenchProcessor,
  MODULATOR_TYPES,
  type ModuleType,
  moduleSpec,
  PROCESSOR_TYPES,
  SNAPSHOT_SLOTS,
} from '@usyn/sc-core/bench'
import { ENGINES, type EngineId } from '@usyn/sc-core/engines'
import { useEffect, useState } from 'react'
import {
  benchParamDef,
  connectionsOn,
  connectionTarget,
  DEPTH_DEF,
  INPUT_DEF,
  LEVEL_DEF,
  levelText,
  mayConnect,
  moduleTitle,
} from '../../lib/bench-view.js'
import { benchEditor, useBench, useBenchOverride, useInstrument } from '../../state/app-stores.js'
import { type BenchEdit, type BenchViewState, benchEditKey } from '../../state/bench.js'
import { selectApp, selectMix } from '../../state/instrument.js'
import { useRenderCount } from '../../use-render-count.js'
import { usyn } from '../../usyn-client.js'
import { EngineGlyph } from '../icons.js'
import { ParamControl } from '../ParamControl.js'
import { useDismissLayer } from '../use-dismiss-layer.js'

const whole = (state: BenchViewState): BenchViewState => state

/** A select that adds: it shows its prompt again once the pick is sent. */
function AddSelect({
  label,
  types,
  className,
}: {
  label: string
  types: readonly ModuleType[]
  className: string
}) {
  return (
    <label className={`preset-select bench-add ${className}`}>
      <span className="visually-hidden">{label}</span>
      <select
        value=""
        aria-label={label}
        onChange={(event) => {
          const type = event.currentTarget.value as ModuleType
          event.currentTarget.blur()
          if (type) void benchEditor.run({ op: 'add', type })
        }}
      >
        <option value="">{label}</option>
        {types.map((type) => (
          <option key={type} value={type} title={BENCH_MODULES[type].about}>
            {BENCH_MODULES[type].label}
          </option>
        ))}
      </select>
    </label>
  )
}

/** One value as the panel's knob, held by the Bench editor while it is dragged. */
function EditKnob({
  edit,
  def,
  value,
  help,
}: {
  edit: BenchEdit
  def: Parameters<typeof ParamControl>[0]['param']
  value: number
  help?: string
}) {
  const override = useBenchOverride(benchEditKey(edit))
  return (
    <ParamControl
      param={def}
      value={override ?? value}
      onChange={(next, held) => (held ? benchEditor.drag(edit, next) : benchEditor.set(edit, next))}
      onRelease={() => benchEditor.release(edit)}
      {...(help ? { help } : {})}
    />
  )
}

/**
 * A module's param: its knob, a tag when connections move it, and, while a
 * modulator waits to be connected, a target over the knob that takes the click.
 */
function ModuleKnob({
  patch,
  module,
  type,
  param,
  value,
  connecting,
  locked,
}: {
  patch: BenchPatch
  module: string
  type: ModuleType
  param: string
  value: number
  connecting: string | null
  /** Whether the roll leaves it be; undefined for a modulator (it has no roll). */
  locked?: boolean
}) {
  const spec = moduleSpec(type).params.find((p) => p.id === param)
  if (!spec) return null
  const moved = connectionsOn(patch, module, param)
  const target = connecting !== null && mayConnect(patch, connecting, module)
  return (
    <div className="bench-knob" data-module={module} data-param={param} data-moved={moved.length}>
      <EditKnob
        edit={{ kind: 'param', id: module, param }}
        def={benchParamDef(type, spec)}
        value={value}
      />
      {moved.length > 0 && (
        <span
          className="bench-moved"
          title={`Moved by ${moved.map((c) => moduleTitle(patch, c.from)).join(', ')}`}
        >
          {moved.length}
        </span>
      )}
      {locked !== undefined && (
        <button
          type="button"
          className="bench-lock"
          aria-pressed={locked}
          aria-label={`${spec.label}: ${locked ? 'the roll leaves it be' : 'the roll may move it'}`}
          title={locked ? 'Locked: the roll leaves it be' : 'Lock it against the roll'}
          onClick={(event) => {
            event.currentTarget.blur()
            void benchEditor.run({ op: 'lock', id: module, param, on: !locked })
          }}
        />
      )}
      {target && (
        <button
          type="button"
          className="bench-target"
          aria-label={`Connect ${moduleTitle(patch, connecting)} to ${spec.label}`}
          onClick={() => benchEditor.connectTo(module, param)}
        />
      )}
    </div>
  )
}

function PatchBar({ state }: { state: BenchViewState }) {
  const [name, setName] = useState('')
  const typed = name.trim()
  const saveAs = typed || state.name || ''
  return (
    <header className="bench-head">
      <h2>Bench</h2>
      <span className="bench-name" title="The patch as it was last opened or saved">
        {state.name ?? 'Unsaved patch'}
      </span>
      <label className="preset-select bench-open">
        <span className="visually-hidden">Open a saved patch</span>
        <select
          value=""
          aria-label="Open a saved patch"
          disabled={state.patches.length === 0}
          onChange={(event) => {
            const picked = event.currentTarget.value
            event.currentTarget.blur()
            if (picked) void benchEditor.run({ op: 'open', name: picked })
          }}
        >
          <option value="">{state.patches.length === 0 ? 'No saved patches' : 'Open…'}</option>
          {state.patches.map((patch) => (
            <option key={patch} value={patch}>
              {patch}
            </option>
          ))}
        </select>
      </label>
      <input
        className="bench-save-name"
        type="text"
        aria-label="Name to save the patch under"
        placeholder={state.name ?? 'Name'}
        maxLength={64}
        value={name}
        onChange={(event) => setName(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || !saveAs) return
          event.preventDefault()
          event.currentTarget.blur()
          void benchEditor.run({ op: 'save', name: saveAs }).then((ok) => ok && setName(''))
        }}
      />
      <button
        type="button"
        className="button bench-save"
        disabled={!saveAs}
        title={saveAs ? `Save the patch as “${saveAs}”` : 'Type a name to save the patch under'}
        onClick={(event) => {
          event.currentTarget.blur()
          void benchEditor.run({ op: 'save', name: saveAs }).then((ok) => ok && setName(''))
        }}
      >
        Save
      </button>
      <button
        type="button"
        className="button bench-new"
        title="Empty the Bench (saved patches stay)"
        onClick={(event) => {
          event.currentTarget.blur()
          void benchEditor.run({ op: 'load', patch: {} })
        }}
      >
        New
      </button>
      {state.error !== null && (
        <button
          type="button"
          className="bench-error"
          title="Dismiss"
          onClick={() => benchEditor.dismissError()}
        >
          {state.error}
        </button>
      )}
      <div className="bench-level">
        <EditKnob
          edit={{ kind: 'level' }}
          def={LEVEL_DEF}
          value={state.patch.level}
          help="The Bench's level into the mix"
        />
      </div>
    </header>
  )
}

function Chain({ patch, focus }: { patch: BenchPatch; focus: string | null }) {
  return (
    <nav className="bench-chain" aria-label="The chain, in order">
      <span className="bench-chain-end" title="What the engines send in (Inputs, below)">
        In
      </span>
      {patch.processors.map((processor) => (
        <button
          key={processor.id}
          type="button"
          className="bench-chip"
          data-id={processor.id}
          data-type={processor.type}
          data-bypassed={processor.bypass || undefined}
          aria-current={processor.id === focus ? 'true' : undefined}
          title={BENCH_MODULES[processor.type].about}
          onClick={(event) => {
            event.currentTarget.blur()
            benchEditor.focus(processor.id)
          }}
        >
          {moduleTitle(patch, processor.id)}
        </button>
      ))}
      <AddSelect label="Add a processor" types={PROCESSOR_TYPES} className="bench-add-processor" />
      <span className="bench-chain-end" title="Into the mix, before the master section">
        Out
      </span>
    </nav>
  )
}

/** A Levels module's read-out: what passes its point of the chain, about five times a second. */
function LevelsReadout({ id, booted }: { id: string; booted: boolean }) {
  const [text, setText] = useState('')
  useEffect(() => {
    if (!booted) {
      setText('')
      return
    }
    let live = true
    let timer = 0
    // One read at a time, the next 200 ms after the answer; none while the window is hidden.
    const read = () => {
      if (document.hidden) {
        timer = window.setTimeout(read, 500)
        return
      }
      usyn
        .bench({ op: 'levels', id })
        .then(
          (result) => {
            if (!live || !result.levels) return
            const peak = Math.max(...result.levels.peak)
            const rms = Math.max(...result.levels.rms)
            setText(`Peak ${levelText(peak)} · RMS ${levelText(rms)}`)
          },
          () => {},
        )
        .finally(() => {
          if (live) timer = window.setTimeout(read, 200)
        })
    }
    read()
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [id, booted])
  return (
    <p className="bench-levels" aria-live="off">
      {booted ? text || 'Listening…' : 'SuperCollider is off'}
    </p>
  )
}

const MORPHS = [0, 0.5, 2, 8] as const

const RECORD_SECONDS = [1, 2, 4, 8] as const

/** A player's sound, and what feeds it (#242): record the Bench or an engine into it, play it once. */
function PlayerTools({ processor, booted }: { processor: BenchProcessor; booted: boolean }) {
  const [source, setSource] = useState<'bench' | EngineId>('bench')
  const [seconds, setSeconds] = useState<number>(2)
  // The recording is this scsynth's: main keeps no word of it, so the view says only what it saw.
  const [state, setState] = useState<'file' | 'recording' | 'recorded'>('file')
  // A recording goes with its scsynth.
  useEffect(() => {
    if (!booted) setState('file')
  }, [booted])
  const id = processor.id
  const looping = (processor.params.loop ?? 1) > 0.5
  const name = processor.sample
    ? (processor.sample.split('/').pop() ?? '')
    : 'SuperCollider’s bundled sample'
  return (
    <div className="bench-player">
      <p className="bench-levels">
        {state === 'recording' ? 'Recording…' : state === 'recorded' ? 'A recording' : name}
      </p>
      <label className="preset-select bench-record-source">
        <span className="visually-hidden">Record from</span>
        <select
          aria-label="Record from"
          value={source}
          onChange={(event) => {
            setSource(event.currentTarget.value as 'bench' | EngineId)
            event.currentTarget.blur()
          }}
        >
          <option value="bench">What reaches it</option>
          {ENGINES.map((engine) => (
            <option key={engine.id} value={engine.id}>
              {engine.label}
            </option>
          ))}
        </select>
      </label>
      <label className="preset-select bench-record-seconds">
        <span className="visually-hidden">Recording length</span>
        <select
          aria-label="Recording length"
          value={seconds}
          onChange={(event) => {
            setSeconds(Number(event.currentTarget.value))
            event.currentTarget.blur()
          }}
        >
          {RECORD_SECONDS.map((s) => (
            <option key={s} value={s}>
              {s} s
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="button bench-record"
        disabled={!booted || state === 'recording'}
        title={
          booted
            ? 'Record into this player; it plays the recording until SuperCollider restarts'
            : 'SuperCollider is off'
        }
        onClick={(event) => {
          event.currentTarget.blur()
          setState('recording')
          void benchEditor
            .run({ op: 'record', id, seconds, source })
            .then((result) => setState(result ? 'recorded' : 'file'))
        }}
      >
        Record
      </button>
      <button
        type="button"
        className="button bench-once"
        disabled={!booted || looping}
        title={looping ? 'Turn Loop down to play it once on a press' : 'Play it once'}
        onClick={(event) => {
          event.currentTarget.blur()
          void benchEditor.run({ op: 'trigger', id })
        }}
      >
        Play once
      </button>
    </div>
  )
}

function FocusModule({
  patch,
  processor,
  connecting,
  booted,
}: {
  patch: BenchPatch
  processor: BenchProcessor
  connecting: string | null
  booted: boolean
}) {
  const [storing, setStoring] = useState(false)
  const [morph, setMorph] = useState<number>(0)
  const spec = BENCH_MODULES[processor.type]
  const index = patch.processors.findIndex((p) => p.id === processor.id)
  const run = benchEditor.run
  const id = processor.id
  return (
    <section className="module bench-module" aria-label={moduleTitle(patch, id)} data-id={id}>
      <header className="bench-module-head">
        <h3 className="module-title">{moduleTitle(patch, id)}</h3>
        <span className="bench-about">{spec.about}</span>
        <button
          type="button"
          className="button bench-bypass"
          aria-pressed={processor.bypass}
          title="Pass the sound through untouched"
          onClick={(event) => {
            event.currentTarget.blur()
            void run({ op: 'bypass', id, on: !processor.bypass })
          }}
        >
          Bypass
        </button>
        <button
          type="button"
          className="button bench-earlier"
          disabled={index <= 0}
          aria-label="Move earlier in the chain"
          title="Earlier in the chain"
          onClick={(event) => {
            event.currentTarget.blur()
            void run({ op: 'move', id, index: index - 1 })
          }}
        >
          ←
        </button>
        <button
          type="button"
          className="button bench-later"
          disabled={index >= patch.processors.length - 1}
          aria-label="Move later in the chain"
          title="Later in the chain"
          onClick={(event) => {
            event.currentTarget.blur()
            void run({ op: 'move', id, index: index + 1 })
          }}
        >
          →
        </button>
        <button
          type="button"
          className="button bench-remove"
          title="Take this processor out of the chain"
          onClick={(event) => {
            event.currentTarget.blur()
            void run({ op: 'remove', id })
          }}
        >
          Remove
        </button>
      </header>
      <div className="bench-knobs">
        {spec.params.map((param) => (
          <ModuleKnob
            key={param.id}
            patch={patch}
            module={id}
            type={processor.type}
            param={param.id}
            value={processor.params[param.id] ?? param.default}
            connecting={connecting}
            locked={processor.locks.includes(param.id)}
          />
        ))}
        {spec.buffer === 'levels' && <LevelsReadout id={id} booted={booted} />}
        {spec.buffer === 'sample' && <PlayerTools processor={processor} booted={booted} />}
      </div>
      {spec.params.length > 0 && (
        <footer className="bench-snapshots">
          <span className="bench-row-label">Snapshots</span>
          {/* biome-ignore lint/a11y/useSemanticElements: a fieldset can't take the segmented look */}
          <div className="segmented" role="group" aria-label="Snapshots">
            {Array.from({ length: SNAPSHOT_SLOTS }, (_, slot) => {
              const filled = (processor.snapshots[slot] ?? null) !== null
              return (
                <button
                  // biome-ignore lint/suspicious/noArrayIndexKey: the slots are the eight places themselves
                  key={slot}
                  type="button"
                  className="segment bench-slot"
                  data-slot={slot}
                  data-filled={filled}
                  disabled={!storing && !filled}
                  title={
                    storing
                      ? `Store these values in ${slot + 1}`
                      : filled
                        ? `Recall ${slot + 1}`
                        : 'Empty'
                  }
                  onClick={(event) => {
                    event.currentTarget.blur()
                    if (storing) {
                      setStoring(false)
                      void run({ op: 'store', id, slot })
                    } else void run({ op: 'recall', id, slot, morph })
                  }}
                >
                  {slot + 1}
                </button>
              )
            })}
          </div>
          <button
            type="button"
            className="button bench-store"
            aria-pressed={storing}
            title="Then pick the slot to store these values in"
            onClick={(event) => {
              event.currentTarget.blur()
              setStoring(!storing)
            }}
          >
            Store
          </button>
          <label className="preset-select bench-morph">
            <span className="bench-row-label">Morph</span>
            <select
              value={morph}
              aria-label="How long a recall or a roll takes to arrive"
              onChange={(event) => {
                setMorph(Number(event.currentTarget.value))
                event.currentTarget.blur()
              }}
            >
              {MORPHS.map((seconds) => (
                <option key={seconds} value={seconds}>
                  {seconds === 0 ? 'At once' : `${seconds} s`}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="button bench-roll"
            title="Throw the unlocked knobs (levels stay where they are)"
            onClick={(event) => {
              event.currentTarget.blur()
              void run({ op: 'randomize', id, amount: 1, morph })
            }}
          >
            Roll
          </button>
          <button
            type="button"
            className="button bench-nudge"
            title="Nudge the unlocked knobs around where they are"
            onClick={(event) => {
              event.currentTarget.blur()
              void run({ op: 'randomize', id, amount: 0.2, morph })
            }}
          >
            Nudge
          </button>
        </footer>
      )}
    </section>
  )
}

function ConnectionRow({ patch, connection }: { patch: BenchPatch; connection: BenchConnection }) {
  return (
    <li className="bench-connection" data-id={connection.id}>
      <span className="bench-connection-to">{connectionTarget(patch, connection)}</span>
      <EditKnob
        edit={{ kind: 'depth', id: connection.id }}
        def={DEPTH_DEF}
        value={connection.depth}
      />
      <button
        type="button"
        className="button button-icon bench-disconnect"
        aria-label={`Disconnect from ${connectionTarget(patch, connection)}`}
        title="Disconnect"
        onClick={(event) => {
          event.currentTarget.blur()
          void benchEditor.run({ op: 'disconnect', id: connection.id })
        }}
      >
        ×
      </button>
    </li>
  )
}

function ModulatorCard({
  patch,
  modulator,
  connecting,
}: {
  patch: BenchPatch
  modulator: BenchModulator
  connecting: string | null
}) {
  const spec = BENCH_MODULES[modulator.type]
  const waiting = connecting === modulator.id
  const own = patch.connections.filter((connection) => connection.from === modulator.id)
  return (
    <li className="bench-modulator" data-id={modulator.id} data-type={modulator.type}>
      <header className="bench-modulator-head">
        <h3 className="module-title" title={spec.about}>
          {moduleTitle(patch, modulator.id)}
        </h3>
        <button
          type="button"
          className="button bench-connect"
          aria-pressed={waiting}
          title={
            waiting
              ? 'Click the knob it should move (Esc to stop)'
              : 'Connect: then click the knob it should move'
          }
          onClick={(event) => {
            event.currentTarget.blur()
            benchEditor.connecting(waiting ? null : modulator.id)
          }}
        >
          {waiting ? 'Pick a knob…' : 'Connect'}
        </button>
        {modulator.type === 'peak' && (
          <button
            type="button"
            className="button bench-trigger"
            title="Fire it once"
            onClick={(event) => {
              event.currentTarget.blur()
              void benchEditor.run({ op: 'trigger', id: modulator.id })
            }}
          >
            Fire
          </button>
        )}
        <button
          type="button"
          className="button button-icon bench-remove-modulator"
          aria-label={`Remove ${moduleTitle(patch, modulator.id)}`}
          title="Remove it and its connections"
          onClick={(event) => {
            event.currentTarget.blur()
            void benchEditor.run({ op: 'remove', id: modulator.id })
          }}
        >
          ×
        </button>
      </header>
      <div className="bench-knobs">
        {spec.params.map((param) => (
          <ModuleKnob
            key={param.id}
            patch={patch}
            module={modulator.id}
            type={modulator.type}
            param={param.id}
            value={modulator.params[param.id] ?? param.default}
            connecting={connecting}
          />
        ))}
      </div>
      {own.length > 0 && (
        <ul className="bench-connections" aria-label="What it moves">
          {own.map((connection) => (
            <ConnectionRow key={connection.id} patch={patch} connection={connection} />
          ))}
        </ul>
      )}
    </li>
  )
}

/** How much of each engine plays into the chain (#237): the mix's, one amount a strip. */
function Inputs() {
  const mix = useInstrument(selectMix)
  return (
    <section className="bench-inputs" aria-label="What plays into the Bench">
      <span
        className="bench-row-label"
        title="How much of each engine plays through the chain instead of straight into the mix"
      >
        Inputs
      </span>
      {ENGINES.map((engine) => (
        <div key={engine.id} className="bench-input" data-engine={engine.id} title={engine.label}>
          <EngineGlyph engine={engine.id} />
          <EditKnob
            edit={{ kind: 'input', engine: engine.id }}
            def={{ ...INPUT_DEF, label: engine.label }}
            value={mix?.strips[engine.id]?.toBench ?? 0}
          />
        </div>
      ))}
    </section>
  )
}

export function BenchView() {
  useRenderCount('bench')
  const state = useBench(whole)
  const booted = useInstrument(selectApp).booted
  const { patch, focus, connecting } = state
  useDismissLayer(connecting !== null, () => benchEditor.connecting(null))
  // The saved patches' names are read when the view comes up: another hand may have saved one.
  // A Connect left waiting ends with the view.
  useEffect(() => {
    void benchEditor.load()
    return () => benchEditor.connecting(null)
  }, [])
  const processor = patch.processors.find((p) => p.id === focus)
  return (
    <section
      className="bench"
      aria-label="Bench"
      data-connecting={connecting !== null || undefined}
    >
      <PatchBar state={state} />
      <Chain patch={patch} focus={focus} />
      <div className="bench-body">
        {processor ? (
          <FocusModule
            key={processor.id}
            patch={patch}
            processor={processor}
            connecting={connecting}
            booted={booted}
          />
        ) : (
          <section className="module bench-module bench-empty">
            <p>
              The chain is empty. Add a processor: a Generator or a Player makes sound, the others
              shape what comes before them, or send an engine in from Inputs.
            </p>
          </section>
        )}
        <aside className="bench-modulators" aria-label="Bench modulators">
          <header className="bench-modulators-head">
            <h3 className="module-title">Modulators</h3>
            <AddSelect
              label="Add a modulator"
              types={MODULATOR_TYPES}
              className="bench-add-modulator"
            />
          </header>
          <ul className="bench-modulator-list">
            {patch.modulators.map((modulator) => (
              <ModulatorCard
                key={modulator.id}
                patch={patch}
                modulator={modulator}
                connecting={connecting}
              />
            ))}
          </ul>
          {patch.modulators.length === 0 && (
            <p className="bench-hint">
              A modulator moves the knobs it is connected to, each one on its own.
            </p>
          )}
        </aside>
      </div>
      <Inputs />
    </section>
  )
}
