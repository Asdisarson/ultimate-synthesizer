/**
 * The active engine's panel: header with the preset bar, the loaded sample for
 * engines that play one, the parameter groups in two fixed rows — the sound
 * over its shape (see lib/panel-layout.ts) — and one last line shared by the
 * mod-wheel macro row and the effects row (#96). Its sizes come from the
 * height the panel has (controls.css, .engine-panel).
 *
 * That is the knobs view. The window's Settings pick three more (`view`,
 * ui-prefs.ts `engineView`): the sliders view draws every parameter as a row
 * in its group (lib/panel-layout.ts `sliderLayout`), with no envelope drawing
 * and no pictures; the performance view keeps the head and the last line and
 * puts the eight macro knobs, large, where the groups were — the room under
 * it is the output display's (ScopeSlot); the K2 grid draws the params four
 * wide, sixteen a page, each knob where the Xone:K2's control for it is
 * (K2Grid, `k2GridPages`), the page the K2's while one holds this engine's
 * params, else the pager's. The control surface draws knobs.
 *
 * Live: every value is the instrument store's — main's, with the window's own
 * edits over it (state/instrument.ts) — so a change from anywhere (Claude over
 * the MCP, a preset, MIDI) moves the knobs. Edits go to main through the param
 * editor, which works while SC is off: main's rack keeps them and plays them
 * from the next boot. A knob drag holds its param over main's echoes until the
 * knob reports the drag ended.
 */
import {
  defaultParams,
  type EngineCommandInput,
  type EngineDef,
  getEngine,
  type ModSource,
  type ParamDef,
  type ParamGroup,
  type RollLocks,
} from '@usyn/sc-core/engines'
import { type CSSProperties, memo, type ReactNode, useMemo, useState } from 'react'
import { type UiEngineView, withoutPreset } from '../../../shared/ui-prefs.js'
import { k2TargetKey } from '../input/k2-layout.js'
import { knobLearn, paramTarget } from '../lib/midi-learn-view.js'
import { assignmentOn, KNOB_ASSIGN_DEPTH, modRing } from '../lib/mixer-view.js'
import { k2GridPages, panelLayout, sliderLayout } from '../lib/panel-layout.js'
import { formatParamValue } from '../lib/param-display.js'
import { paramHelp } from '../lib/param-help.js'
import {
  choosePreset,
  deletePreset,
  type PresetChoiceDeps,
  presetBaseline,
  savePreset,
} from '../lib/preset-choice.js'
import { isRollLocked, roll, toggleRollLock } from '../lib/roll.js'
import { isSurface } from '../lib/surface-mode.js'
import {
  inputActions,
  inputStore,
  k2Store,
  mixActions,
  paramEditor,
  useInput,
  useInstrument,
} from '../state/app-stores.js'
import { selectRollLocks, selectUi } from '../state/input.js'
import { engineParamsSelector, selectMod, selectModulation } from '../state/instrument.js'
import { useStore } from '../state/store.js'
import { useRenderCount } from '../use-render-count.js'
import { usyn } from '../usyn-client.js'
import { AbToggle, GroupClipboard } from './CompareControls.js'
import { DrumDecays, Fm4Diagram } from './EnginePictures.js'
import { type EnvelopeEdit, EnvelopeView } from './EnvelopeView.js'
import { ENGINE_DESCRIPTIONS, macroReach } from './engine-copy.js'
import { LockIcon } from './icons.js'
import { K2Grid } from './K2Grid.js'
import type { KnobMenuActions } from './KnobMenu.js'
import { MacroRow } from './MacroRow.js'
import { EffectsRow } from './mixer/EffectsRow.js'
import { MacroBank } from './mixer/MacroBank.js'
import { ParamControl } from './ParamControl.js'
import { type PresetActions, PresetBar } from './PresetBar.js'
import { type RollActions, RollBar } from './RollBar.js'
import { SampleDropZone } from './SampleDropZone.js'
import type { WaveMarker } from './SampleWave.js'
import { UndoButtons } from './UndoButtons.js'
import { useDismissLayer } from './use-dismiss-layer.js'

/** A module's horizontal chrome (padding + border) and the widest gap — for the width cap. */
const MODULE_CHROME_PX = 34
const NO_K2_PARAMS: readonly string[] = []
const NO_PRESETS: readonly string[] = []
const MAX_GAP_PX = 24

/** A MIDI learn command (#93): fire-and-forget, a refusal is logged. */
function sendLearn(cmd: EngineCommandInput): void {
  usyn.engine(cmd).catch((err: unknown) => {
    const reason = err instanceof Error ? err.message : String(err)
    console.error(`[usyn] MIDI learn: ${cmd.op} failed: ${reason}`)
  })
}

/** The params the sample overview marks, in order across it. */
const NO_LOCKS: RollLocks = {}
const SAMPLER_MARKERS = ['start', 'end'] as const
const GRANULAR_MARKERS = ['position'] as const

/** A group's roll lock (#142): pressed, Mutate and Randomize leave the group's knobs alone. */
function GroupLock({
  label,
  locked,
  disabled,
  onToggle,
}: {
  label: string
  locked: boolean
  disabled: boolean
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      className="group-lock"
      aria-pressed={locked}
      aria-label={`Keep ${label} out of rolls`}
      title={
        locked
          ? `${label} stays put when you Mutate or Randomize`
          : `${label} rolls with Mutate and Randomize`
      }
      disabled={disabled}
      onClick={onToggle}
    >
      <LockIcon open={!locked} />
    </button>
  )
}

/** Memoized: the app re-rendering (a volume change, a settings read) leaves the panel be. */
export const EnginePanel = memo(function EnginePanel({
  engine,
  view = 'knobs',
}: {
  engine: EngineDef
  /** How the engine is drawn (the window's Settings); the surface passes none. */
  view?: UiEngineView
}) {
  useRenderCount('panel')
  // One selector for the panel's life (it is keyed on the engine): a fresh one
  // per render would hand back a new merge each time, and the store would loop.
  const [selectParams] = useState(() => engineParamsSelector(engine.id))
  const params = useInstrument(selectParams)
  const presetStatus = useInstrument((state) => state.rack?.presets[engine.id])
  const userPresets = useInstrument((state) => state.rack?.userPresets[engine.id]) ?? NO_PRESETS
  const mod = useInstrument(selectMod)
  const modulation = useInstrument(selectModulation)
  const midiLearn = useInstrument((state) => state.rack?.midiLearn)
  const k2Params = useStore(k2Store, (k2) =>
    k2.active && k2.mode === 'engine' ? k2.params : NO_K2_PARAMS,
  )
  // The K2 grid's page: the K2's own while it holds this engine's params (Engine mode), else the
  // pager's. A primitive, so the panel re-renders for a page and not for every status. The K2's
  // page can lag an engine switch by one status, so it is held to the pages this engine has.
  const k2Page = useStore(k2Store, (k2) =>
    k2.active && k2.mode === 'engine' ? k2.paramPage : null,
  )
  const [pagerPage, setPagerPage] = useState(0)
  const k2Pages = useMemo(() => k2GridPages(engine).length, [engine])
  const gridPage = Math.min(k2Pages - 1, Math.max(0, k2Page ?? pagerPage))
  // Escape, with no layer over it, stops a knob of this engine waiting for a controller (#93).
  const waiting = midiLearn?.learning
  const waitingHere = waiting?.kind === 'param' && waiting.engine === engine.id
  // MIDI learn is the Mac's (#110): the surface never sends the command.
  useDismissLayer(waitingHere && !isSurface(), () => sendLearn({ op: 'learn', target: null }))
  // Before main's snapshot lands, the catalog's defaults.
  const values = params ?? defaultParams(engine)
  const paramValue = (param: ParamDef) => values[param.id] ?? param.default
  // Stable for the panel's life: the bar re-renders for its own data only.
  const presetActions = useMemo<PresetActions>(() => {
    const deps: PresetChoiceDeps = { editor: paramEditor, send: (cmd) => usyn.engine(cmd) }
    return {
      pick: (name) => choosePreset(engine, name, deps),
      // Another engine's preset: select it, then load on it (the panel follows the selection).
      pickOn: async (other, name) => {
        await usyn.engine({ op: 'select', engine: other })
        return choosePreset(getEngine(other), name, deps)
      },
      save: (name) => savePreset(engine, name, deps),
      // Its star, tags and place in the recents go with it: a later preset of that name starts clean.
      remove: (name) =>
        deletePreset(engine, name, deps).then((result) => {
          if (!isSurface()) {
            inputActions.setUi(withoutPreset(selectUi(inputStore.getState()), engine.id, name))
          }
          return result
        }),
    }
  }, [engine])
  const rollActions = useMemo<RollActions>(
    () => ({
      roll: (mode, spread) =>
        roll(engine, mode, { editor: paramEditor, send: (cmd) => usyn.engine(cmd) }, spread),
    }),
    [engine],
  )
  const canGoBack = useInstrument((state) => state.rack?.rollBack?.includes(engine.id) ?? false)
  const storedLocks = useInput(selectRollLocks)
  const locksLoaded = storedLocks !== undefined
  const rollLocks = storedLocks ?? NO_LOCKS
  const editParam = (id: string, value: number, held: boolean) =>
    held ? paramEditor.drag(engine.id, id, value) : paramEditor.set(engine.id, id, value)
  const layout = panelLayout(engine)
  const sliders = useMemo(() => sliderLayout(engine), [engine])
  // The envelope's dots drag the same four params as its knobs, held the same way (#114).
  const envelopeEdit = useMemo<EnvelopeEdit | undefined>(() => {
    const byId = (id: string) => engine.params.find((param) => param.id === id)
    const [attack, decay, sustain, release] = ['attack', 'decay', 'sustain', 'release'].map(byId)
    if (!attack || !decay || !sustain || !release) return undefined
    return {
      params: { attack, decay, sustain, release },
      onDrag: (id, value) => paramEditor.drag(engine.id, id, value),
      onRelease: (id) => paramEditor.release(engine.id, id),
    }
  }, [engine])

  // The sample overview's markers drag their params, held like the knobs (#114): the
  // sampler's Start and End, the granular Position.
  const markerIds = engine.id === 'granular' ? GRANULAR_MARKERS : SAMPLER_MARKERS
  const markerParams = useMemo(
    () =>
      markerIds.flatMap((id) => {
        const param = engine.params.find((candidate) => candidate.id === id)
        return param
          ? [
              {
                param,
                onDrag: (value: number) => paramEditor.drag(engine.id, id, value),
                onRelease: () => paramEditor.release(engine.id, id),
              },
            ]
          : []
      }),
    [engine, markerIds],
  )

  // The ring around a modulated knob (#214): the mod wheel's reach on its target,
  // and on any knob an LFO, a macro or the follower is assigned to, that
  // assignment's — as the mixer's knobs show theirs. On the wheel's own target
  // the assignment shows while the wheel is down.
  const macroTarget = engine.macro.target
  const modFor = (param: ParamDef) => {
    const assignment = assignmentOn(modulation, {
      kind: 'param',
      engine: engine.id,
      param: param.id,
    })
    if (param.id === macroTarget && (mod > 0 || !assignment)) {
      return { reach: macroReach(engine, paramValue(param)), amount: mod }
    }
    return assignment ? modRing(param, paramValue(param), assignment, modulation) : undefined
  }
  // A continuous knob as a modulation target (#215): the source on it, and its menu's picks.
  const modulationFor = (param: ParamDef) => {
    if (param.kind !== 'continuous') return undefined
    const target = { kind: 'param', engine: engine.id, param: param.id } as const
    return {
      source: assignmentOn(modulation, target)?.source ?? null,
      assign: (source: ModSource) =>
        mixActions.mod({ assign: [{ source, target, depth: KNOB_ASSIGN_DEPTH }] }),
      remove: () => mixActions.mod({ unassign: [target] }),
    }
  }
  // What the loaded preset holds, where the window knows it: a knob off it wears a dot (#213).
  const baseline = useMemo(() => presetBaseline(engine, presetStatus), [engine, presetStatus])
  // The control under the pointer, for the status line (#223).
  const [hovered, setHovered] = useState<string | null>(null)
  const hoveredParam = hovered ? engine.params.find((param) => param.id === hovered) : undefined
  const status = hoveredParam
    ? `${hoveredParam.label} ${formatParamValue(hoveredParam, paramValue(hoveredParam))}: ${paramHelp(engine.id, hoveredParam)}`
    : null
  // Stable for the panel's life: one set of menu actions per param.
  const learnActions = useMemo(() => {
    const actions = new Map<string, KnobMenuActions>()
    for (const param of engine.params) {
      const target = paramTarget(engine.id, param.id)
      actions.set(param.id, {
        learn: () => sendLearn({ op: 'learn', target }),
        unlearn: () => sendLearn({ op: 'unlearn', target }),
        cancel: () => sendLearn({ op: 'learn', target: null }),
      })
    }
    return actions
  }, [engine])

  // A group's head and one param's control: the same in the knobs and the sliders view.
  const groupHead = (group: { id: ParamGroup; label: string; params: readonly ParamDef[] }) => (
    <div className="module-head">
      <h3 className="module-title">{group.label}</h3>
      {
        // The locks are the Mac's (settings.json): the surface rolls under them, and shows none.
        !isSurface() && (
          <GroupLock
            label={group.label}
            locked={isRollLocked(rollLocks, engine.id, group.id)}
            disabled={!locksLoaded}
            onToggle={() =>
              inputActions.setRollLocks(toggleRollLock(rollLocks, engine.id, group.id))
            }
          />
        )
      }
      {/* A one-knob group (Amp) has no room on its head, and little to copy. */}
      {!isSurface() && group.params.length > 1 && (
        <GroupClipboard
          engine={engine}
          group={group.id}
          label={group.label}
          ids={group.params.map((param) => param.id)}
          values={values}
        />
      )}
    </div>
  )
  const k2Slot = (param: ParamDef): number | undefined => {
    const slot = k2Params.indexOf(param.id)
    return slot < 0 ? undefined : slot + 1
  }
  const paramControl = (param: ParamDef): ReactNode => (
    <ParamControl
      key={param.id}
      param={param}
      value={paramValue(param)}
      onChange={(value, held) => editParam(param.id, value, held)}
      onRelease={() => paramEditor.release(engine.id, param.id)}
      mod={modFor(param)}
      learn={knobLearn(midiLearn, paramTarget(engine.id, param.id))}
      learnActions={learnActions.get(param.id)}
      help={paramHelp(engine.id, param)}
      presetValue={baseline?.[param.id]}
      modulation={modulationFor(param)}
      face={view === 'sliders' ? 'slider' : 'knob'}
      k2={k2Slot(param)}
      k2Key={k2TargetKey({ kind: 'param', engine: engine.id, id: param.id })}
    />
  )

  const rowFixed = layout.rowModules * MODULE_CHROME_PX + (layout.rowModules - 1) * MAX_GAP_PX
  return (
    <section
      className="engine-panel"
      data-engine={engine.id}
      aria-labelledby="engine-title"
      onPointerOver={(event) => {
        const id = (event.target as Element).closest?.('[data-param]')?.getAttribute('data-param')
        setHovered(id ?? null)
      }}
      onPointerLeave={() => setHovered(null)}
      data-sample={layout.hasSample}
      data-view={view}
      style={
        {
          '--row-cells': layout.rowCells,
          '--row-fixed': `${rowFixed}px`,
          '--sound-cells': layout.soundCells,
          '--sound-modules': layout.soundModules,
          '--slider-rows': sliders.rows,
        } as CSSProperties
      }
    >
      <header className="engine-head">
        <div className="engine-heading">
          <div className="engine-title-row">
            <h2 id="engine-title">{engine.label}</h2>
            {!isSurface() && <UndoButtons engine={engine.id} />}
            {!isSurface() && <AbToggle engine={engine.id} values={values} />}
          </div>
          {/* The status line (#223): the control under the pointer, its exact value and what it
              does, in the description's own line; the description again once the pointer leaves. */}
          <p
            className={status ? 'engine-status' : undefined}
            title={status ?? ENGINE_DESCRIPTIONS[engine.id]}
          >
            {status ?? ENGINE_DESCRIPTIONS[engine.id]}
          </p>
        </div>
        <RollBar engine={engine} canGoBack={canGoBack} actions={rollActions} />
        <PresetBar
          engine={engine}
          status={presetStatus}
          params={params}
          userNames={userPresets}
          actions={presetActions}
        />
      </header>

      {layout.hasSample && view !== 'performance' && (
        <SampleDropZone
          engine={engine}
          markers={markerParams.map(
            (marker): WaveMarker => ({ ...marker, value: paramValue(marker.param) }),
          )}
          loop={engine.id === 'sampler' ? (values.loop ?? 0) >= 0.5 : undefined}
        />
      )}

      {view === 'performance' && (
        // The playing view: the eight macro knobs, large; the display under the panel has the rest.
        <div className="perform-macros">
          <MacroBank />
        </div>
      )}

      {view === 'sliders' && (
        <div className="slider-groups">
          {sliders.groups.map((group) => (
            <section
              key={group.id}
              className="module slider-group"
              data-group={group.id}
              style={{ '--group-columns': group.columns.length } as CSSProperties}
              aria-label={group.label}
            >
              {groupHead(group)}
              <div className="slider-columns">
                {group.columns.map((column) => (
                  <div className="slider-column" key={column[0]?.id}>
                    {column.map((param) => paramControl(param))}
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}

      {view === 'k2' && (
        <K2Grid
          engine={engine}
          page={gridPage}
          pages={k2Pages}
          byK2={k2Page !== null}
          onPage={setPagerPage}
          control={paramControl}
        />
      )}

      {view === 'knobs' &&
        layout.rows.map((row) => (
          <div className="group-row" key={row.groups.map((group) => group.id).join()}>
            {row.groups.map((group) => (
              <section
                key={group.id}
                className="module group"
                data-group={group.id}
                style={
                  {
                    '--group-cells': group.cells,
                    '--envelope-cells': group.envelopeCells,
                    '--picture-cells': group.picture?.cells ?? 0,
                  } as CSSProperties
                }
                aria-label={group.label}
              >
                {groupHead(group)}
                <div className="group-body">
                  {group.envelopeCells > 0 && (
                    <EnvelopeView
                      env={{
                        attack: values.attack ?? 0,
                        decay: values.decay ?? 0,
                        sustain: values.sustain ?? 0,
                        release: values.release ?? 0,
                      }}
                      edit={envelopeEdit}
                      live={engine.id}
                    />
                  )}
                  {group.picture?.kind === 'drumDecays' && <DrumDecays values={values} />}
                  {group.params.map((param) => paramControl(param))}
                  {group.picture?.kind === 'fm4Algorithm' && (
                    <Fm4Diagram algorithm={values.algorithm ?? 0} />
                  )}
                </div>
              </section>
            ))}
          </div>
        ))}

      {/* One line: the mod wheel's row and the effects row (#96) share its height. */}
      <div className="macro-line">
        <MacroRow engine={engine} amount={mod} />
        <EffectsRow engine={engine.id} />
      </div>
    </section>
  )
})
