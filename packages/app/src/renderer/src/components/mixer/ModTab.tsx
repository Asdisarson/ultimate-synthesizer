/**
 * The Modulation tab (#96): one row per source — the four LFOs, the envelope
 * follower, and one row for the eight macro knobs — with its settings on the
 * left and its assignments beside it, each with its target, a depth knob
 * (signed, from the centre) and a remove button; a pick at the end of the
 * row adds an assignment onto any target the mix has now. The macro knobs
 * themselves sit in the bank under both tabs.
 */
import {
  type Assignment,
  DIVISIONS,
  type Division,
  ENGINES,
  type EngineId,
  LFO_SHAPES,
  type LfoShape,
  type MixState,
  type ModSource,
  type ModTarget,
  type ModulationState,
  sourceKey,
  targetKey,
} from '@usyn/sc-core/engines'
import { useMemo } from 'react'
import {
  DEPTH,
  followerParam,
  LFO_RATE,
  LFO_SHAPE_LABELS,
  LFO_SHAPE_NAMES,
} from '../../lib/mixer-params.js'
import {
  assignmentsOf,
  ownerLabel,
  sourceLabel,
  sourceShort,
  type TargetChoice,
  targetChoices,
  targetLabel,
} from '../../lib/mixer-view.js'
import { isSurface } from '../../lib/surface-mode.js'
import { mixActions, useInstrument } from '../../state/app-stores.js'
import { selectMix, selectModulation } from '../../state/instrument.js'
import { CloseIcon } from '../icons.js'
import { MixerKnob } from './MixerKnob.js'
import { MixerSelect, type SelectOption } from './MixerSelect.js'

/** The targets of one engine, as a group of the assign select (each option carries its target). */
interface TargetGroup {
  readonly label: string
  readonly options: readonly (SelectOption<string> & { readonly target: ModTarget })[]
}

const FREE = 'free' as const
const NONE = '' as const
const SYNC_OPTIONS = [
  { id: FREE, label: 'Free (Hz)' },
  ...DIVISIONS.map((division) => ({ id: division, label: division })),
]
const ENGINE_OPTIONS = ENGINES.map((engine) => ({ id: engine.id, label: engine.label }))
const MACRO_SOURCES: readonly ModSource[] = Array.from({ length: 8 }, (_, index) => ({
  kind: 'macro',
  index,
}))
const NEW_DEPTH = 0.5

export function ModTab() {
  const mod = useInstrument(selectModulation)
  const mix = useInstrument(selectMix)
  const choices = useMemo(() => groupChoices(targetChoices(mix)), [mix])
  return (
    <div className="mod-tab">
      {mod.lfos.map((lfo, index) => (
        <SourceRow
          // biome-ignore lint/suspicious/noArrayIndexKey: the LFOs are fixed positions
          key={index}
          source={{ kind: 'lfo', index }}
          mod={mod}
          mix={mix}
          choices={choices}
        >
          {/* biome-ignore lint/a11y/useSemanticElements: a fieldset can't take the segmented look */}
          <span className="segmented mod-shapes" role="group" aria-label={`LFO ${index + 1} shape`}>
            {LFO_SHAPES.map((shape: LfoShape) => (
              <button
                key={shape}
                type="button"
                className="segment"
                data-selected={shape === lfo.shape}
                aria-pressed={shape === lfo.shape}
                title={LFO_SHAPE_NAMES[shape]}
                onClick={() => {
                  if (shape !== lfo.shape) mixActions.mod({ lfos: [{ index, shape }] })
                }}
              >
                {LFO_SHAPE_LABELS[shape]}
              </button>
            ))}
          </span>
          {lfo.sync === null ? (
            <MixerKnob param={LFO_RATE} value={lfo.rateHz} edit={{ kind: 'lfoRate', index }} />
          ) : (
            <span className="mod-synced" title="Synced to the clock">
              {lfo.sync}
            </span>
          )}
          <MixerSelect<Division | typeof FREE>
            label={`LFO ${index + 1} sync`}
            value={lfo.sync ?? FREE}
            options={SYNC_OPTIONS}
            className="mixer-select-narrow"
            onChange={(pick) =>
              mixActions.mod({ lfos: [{ index, sync: pick === FREE ? null : pick }] })
            }
          />
        </SourceRow>
      ))}
      <SourceRow source={{ kind: 'follower' }} mod={mod} mix={mix} choices={choices}>
        <MixerSelect<EngineId>
          label="The engine the follower listens to"
          value={mod.follower.engine}
          options={ENGINE_OPTIONS}
          className="mixer-select-narrow"
          onChange={(engine) => mixActions.mod({ follower: { engine } })}
        />
        <MixerKnob
          param={followerParam('attackMs')}
          value={mod.follower.attackMs}
          edit={{ kind: 'follower', field: 'attackMs' }}
        />
        <MixerKnob
          param={followerParam('releaseMs')}
          value={mod.follower.releaseMs}
          edit={{ kind: 'follower', field: 'releaseMs' }}
        />
      </SourceRow>
      <MacroSourcesRow mod={mod} mix={mix} choices={choices} />
    </div>
  )
}

function SourceRow({
  source,
  mod,
  mix,
  choices,
  children,
}: {
  source: ModSource
  mod: ModulationState
  mix: MixState
  choices: readonly TargetGroup[]
  children: React.ReactNode
}) {
  const assignments = assignmentsOf(mod, source)
  return (
    <section className="mod-row" data-source={sourceKey(source)} aria-label={sourceLabel(source)}>
      <div className="mod-source">
        <h3 className="mod-source-name">{sourceLabel(source)}</h3>
        {children}
      </div>
      <div className="mod-cords">
        {assignments.map((assignment) => (
          <AssignmentRow key={assignment.id} assignment={assignment} mix={mix} />
        ))}
        <AddAssignment source={source} choices={choices} mod={mod} />
      </div>
    </section>
  )
}

/** The eight macro knobs' assignments, each tagged with its knob, and a pick of knob and target. */
function MacroSourcesRow({
  mod,
  mix,
  choices,
}: {
  mod: ModulationState
  mix: MixState
  choices: readonly TargetGroup[]
}) {
  const assignments = mod.assignments.filter((assignment) => assignment.source.kind === 'macro')
  return (
    <section className="mod-row" data-source="macro" aria-label="Macro knobs">
      <div className="mod-source">
        <h3 className="mod-source-name">Macro knobs</h3>
        <p className="mod-hint">
          {isSurface()
            ? 'M1–M8 in the bank below; MIDI learn is done on the Mac.'
            : 'M1–M8 in the bank below; right-click one to learn a controller.'}
        </p>
      </div>
      <div className="mod-cords">
        {assignments.map((assignment) => (
          <AssignmentRow key={assignment.id} assignment={assignment} mix={mix} tagged />
        ))}
        <AddAssignment sources={MACRO_SOURCES} choices={choices} mod={mod} />
      </div>
    </section>
  )
}

function AssignmentRow({
  assignment,
  mix,
  tagged = false,
}: {
  assignment: Assignment
  mix: MixState
  tagged?: boolean
}) {
  return (
    <div className="mod-assign" data-target={targetKey(assignment.target)}>
      {tagged && (
        <span className="mod-src" title={sourceLabel(assignment.source)}>
          {sourceShort(assignment.source)}
        </span>
      )}
      <span className="mod-target" title={targetLabel(assignment.target, mix)}>
        {targetLabel(assignment.target, mix)}
      </span>
      <MixerKnob
        param={DEPTH}
        value={assignment.depth}
        edit={{ kind: 'depth', source: assignment.source, target: assignment.target }}
      />
      <button
        type="button"
        className="button button-icon mixer-button"
        aria-label={`Remove the assignment onto ${targetLabel(assignment.target, mix)}`}
        onClick={() => mixActions.mod({ unassign: [assignment.id] })}
      >
        <CloseIcon />
      </button>
    </div>
  )
}

/** `Assign to…`: a pick adds the assignment at half depth; with `sources`, a knob pick first. */
function AddAssignment({
  source,
  sources,
  choices,
  mod,
}: {
  source?: ModSource
  sources?: readonly ModSource[]
  choices: readonly TargetGroup[]
  mod: ModulationState
}) {
  const taken = new Set(mod.assignments.map((assignment) => targetKey(assignment.target)))
  const free = choices
    .map((group) => ({
      ...group,
      options: group.options.filter((option) => !taken.has(option.id)),
    }))
    .filter((group) => group.options.length > 0)
  const byKey = new Map(free.flatMap((group) => group.options.map((o) => [o.id, o.target])))
  const assign = (from: ModSource, key: string) => {
    const target = byKey.get(key)
    if (target) mixActions.mod({ assign: [{ source: from, target, depth: NEW_DEPTH }] })
  }
  if (sources) {
    return (
      <div className="mod-add">
        {sources.map((from) => (
          <MixerSelect
            key={sourceKey(from)}
            label={`Assign ${sourceLabel(from)} to`}
            value={NONE}
            groups={free}
            className="mixer-select-narrow"
            onChange={(key) => assign(from, key)}
          >
            <option value={NONE}>{sourceShort(from)} →</option>
          </MixerSelect>
        ))}
      </div>
    )
  }
  return (
    <div className="mod-add">
      <MixerSelect
        label={`Assign ${source ? sourceLabel(source) : ''} to`}
        value={NONE}
        groups={free}
        onChange={(key) => {
          if (source) assign(source, key)
        }}
      >
        <option value={NONE}>Assign to…</option>
      </MixerSelect>
    </div>
  )
}

/** The target choices by chain owner (an engine, a return or the master), as the select's groups (the key is the target's). */
function groupChoices(choices: readonly TargetChoice[]): readonly TargetGroup[] {
  const groups = new Map<string, (SelectOption<string> & { target: ModTarget })[]>()
  for (const choice of choices) {
    const engine = ownerLabel(choice.target.engine)
    const label = choice.label.slice(engine.length + 3)
    const list = groups.get(engine) ?? []
    list.push({ id: choice.key, label, target: choice.target })
    groups.set(engine, list)
  }
  return [...groups].map(([label, options]) => ({ label, options }))
}
