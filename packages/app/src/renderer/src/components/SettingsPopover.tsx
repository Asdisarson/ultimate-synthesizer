import { type Ref, type RefObject, useEffect, useId, useState } from 'react'
import { isTypingLayout, TYPING_LAYOUTS, type TypingLayout } from '../../../shared/ipc-contract.js'
import {
  UI_DENSITIES,
  UI_ENGINE_VIEWS,
  UI_SCALES,
  type UiDensity,
  type UiEngineView,
} from '../../../shared/ui-prefs.js'
import { k2Place } from '../input/k2-controller.js'
import { outputOptions, pickedOutput, selectedOutputValue } from '../lib/audio-output.js'
import { clockOutOptions, clockOutValue, pickedClockOut } from '../lib/midi-clock-out-view.js'
import { softDepthOptions } from '../lib/velocity-curve-view.js'
import {
  inputActions,
  k2Store,
  midiStore,
  surface,
  useInput,
  useInstrument,
  useSurface,
  velocityCurveActions,
} from '../state/app-stores.js'
import { selectMidiClockOut, selectTypingLayout, selectUi, selectXoneK2 } from '../state/input.js'
import { useStore } from '../state/store.js'
import { NO_IPADS, rememberedRows, selectRemembered } from '../state/surface-status.js'
import type { AppSettings, AudioOutputList } from '../usyn-client.js'
import { ChevronIcon } from './icons.js'
import { overlayStore } from './Overlays.js'
import { Switch } from './Switch.js'

/**
 * App settings, anchored under the header's settings button — a disclosure,
 * not a dialog: the button carries aria-expanded / aria-controls, focus stays
 * on it when it opens, and the settings follow it in the Tab order. A click
 * outside closes it; Escape goes through the header's dismiss layer.
 */
export function SettingsPopover({
  ref,
  id,
  settings,
  onAutoBoot,
  onAudioOutput,
  listOutputs,
  onClose,
  anchor,
}: {
  ref?: Ref<HTMLDivElement>
  id: string
  settings: AppSettings | null
  onAutoBoot: (on: boolean) => void
  /** Pin an output (null: System default); main saves it and moves SC onto it (#65). */
  onAudioOutput: (output: string | null) => void
  /** The machine's outputs — listed again each time the popover opens. */
  listOutputs: () => Promise<AudioOutputList>
  onClose: () => void
  anchor: RefObject<HTMLElement | null>
}) {
  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node
      const popover = document.getElementById(id)
      if (popover?.contains(target) || anchor.current?.contains(target)) return
      onClose()
    }
    window.addEventListener('pointerdown', onPointer)
    return () => window.removeEventListener('pointerdown', onPointer)
  }, [id, onClose, anchor])

  // The outputs as they are now: listed on every open (the popover mounts per open).
  const [outputs, setOutputs] = useState<AudioOutputList | null>(null)
  const [listFailed, setListFailed] = useState(false)
  useEffect(() => {
    let live = true
    listOutputs().then(
      (list) => live && setOutputs(list),
      () => live && setListFailed(true),
    )
    return () => {
      live = false
    }
  }, [listOutputs])
  const outputId = useId()
  const saved = settings?.audioOutput ?? null
  const ipads = rememberedRows(useSurface(selectRemembered), Date.now())

  return (
    <div ref={ref} id={id} className="popover settings-popover">
      <h2 className="popover-title">Settings</h2>
      <div className="setting-row">
        <div className="setting-text">
          <span className="setting-name">Boot SuperCollider on launch</span>
          <span className="setting-hint">Starts the audio server as soon as the window opens.</span>
        </div>
        <Switch
          checked={settings?.autoBoot ?? true}
          label="Boot SuperCollider on launch"
          disabled={settings === null}
          onChange={onAutoBoot}
        />
      </div>
      <div className="setting-row setting-row-stacked">
        <div className="setting-text">
          <label className="setting-name" htmlFor={outputId}>
            Output
          </label>
          <span className="setting-hint">
            {listFailed
              ? 'Could not list the audio outputs.'
              : 'A Bluetooth headset plays only while it is the macOS output.'}
          </span>
        </div>
        <div className="setting-select">
          <select
            id={outputId}
            className="output-select"
            value={selectedOutputValue(saved)}
            disabled={settings === null}
            // Lets go of focus after a pick, as the MIDI and preset selects do:
            // the keys typed next play notes, not the select's type-ahead.
            onChange={(event) => {
              const value = event.currentTarget.value
              event.currentTarget.blur()
              onAudioOutput(pickedOutput(value))
            }}
          >
            {outputOptions(outputs, saved).map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <ChevronIcon />
        </div>
      </div>
      <TypingLayoutSetting />
      <WindowSettings />
      <TourSetting />
      <SoftDepthSetting />
      <MidiClockOutSetting />
      <XoneK2Setting />
      <div className="setting-row setting-row-stacked">
        <div className="setting-text">
          <span className="setting-name">iPads</span>
          {ipads.length === 0 && <span className="setting-hint">{NO_IPADS}</span>}
        </div>
        {ipads.length > 0 && (
          <ul className="ipad-list">
            {ipads.map((ipad) => (
              <li key={ipad.id} className="ipad-row" data-ipad={ipad.id}>
                <div className="setting-text">
                  <span className="setting-name">{ipad.name}</span>
                  <span className="setting-hint">Last used {ipad.lastUsed}</span>
                </div>
                <span className="ipad-always">
                  <span className="setting-hint" aria-hidden="true">
                    Always
                  </span>
                  <Switch
                    checked={ipad.always}
                    label={`Always use ${ipad.name}`}
                    onChange={() => surface.send(ipad.setAlways)}
                  />
                </span>
                <button
                  type="button"
                  className="device-notice-button"
                  onClick={(event) => {
                    event.currentTarget.blur()
                    surface.send(ipad.forget)
                  }}
                >
                  Forget
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

/** The typing layouts' names in the pick (#166), in `TYPING_LAYOUTS` order. */
/** The tour (#223): asked for here; a dot on the Settings button says it has not been taken yet. */
function TourSetting() {
  const seen = useInput(selectUi).seenTour
  return (
    <div className="setting-row">
      <div className="setting-text">
        <span className="setting-name">Tour of the window</span>
        <span className="setting-hint">
          {seen
            ? 'Five stops: the rail, the keys, rolls, the Mixer, the Scope.'
            : 'New here? Five short stops.'}
        </span>
      </div>
      <button
        type="button"
        className="button"
        data-action="tour"
        onClick={() => overlayStore.set('tour')}
      >
        {seen ? 'Show again' : 'Take the tour'}
      </button>
    </div>
  )
}

const DENSITY_NAMES: Readonly<Record<UiDensity, string>> = {
  comfortable: 'Comfortable',
  compact: 'Compact',
}

/**
 * The window's size and density (#224): the whole interface drawn larger, and
 * smaller knobs with tighter rows. Buttons, so they take no letters; the
 * choice is saved with the rest of the window's preferences.
 */
function WindowSettings() {
  const ui = useInput(selectUi)
  return (
    <>
      <div className="setting-row setting-row-stacked">
        <div className="setting-text">
          <span className="setting-name">Interface size</span>
          <span className="setting-hint">
            Larger sizes need a larger window: at 1280×800 the panel scrolls.
          </span>
        </div>
        {/* biome-ignore lint/a11y/useSemanticElements: a fieldset can't take the segmented look */}
        <div className="segmented" role="group" aria-label="Interface size">
          {UI_SCALES.map((scale) => (
            <button
              key={scale}
              type="button"
              className="segment"
              data-scale={scale}
              data-selected={ui.scale === scale}
              aria-pressed={ui.scale === scale}
              onClick={() => inputActions.setUi({ scale })}
            >
              {Math.round(scale * 100)}%
            </button>
          ))}
        </div>
      </div>
      <div className="setting-row setting-row-stacked">
        <div className="setting-text">
          <span className="setting-name">Density</span>
          <span className="setting-hint">Compact draws smaller knobs and tighter rows.</span>
        </div>
        {/* biome-ignore lint/a11y/useSemanticElements: a fieldset can't take the segmented look */}
        <div className="segmented" role="group" aria-label="Density">
          {UI_DENSITIES.map((density) => (
            <button
              key={density}
              type="button"
              className="segment"
              data-density={density}
              data-selected={ui.density === density}
              aria-pressed={ui.density === density}
              onClick={() => inputActions.setUi({ density })}
            >
              {DENSITY_NAMES[density]}
            </button>
          ))}
        </div>
      </div>
      <div className="setting-row setting-row-stacked">
        <div className="setting-text">
          <span className="setting-name">Engine view</span>
          <span className="setting-hint">{ENGINE_VIEW_HINTS[ui.engineView]}</span>
        </div>
        {/* biome-ignore lint/a11y/useSemanticElements: a fieldset can't take the segmented look */}
        <div className="segmented" role="group" aria-label="Engine view">
          {UI_ENGINE_VIEWS.map((engineView) => (
            <button
              key={engineView}
              type="button"
              className="segment"
              data-engine-view={engineView}
              data-selected={ui.engineView === engineView}
              aria-pressed={ui.engineView === engineView}
              onClick={() => inputActions.setUi({ engineView })}
            >
              {ENGINE_VIEW_NAMES[engineView]}
            </button>
          ))}
        </div>
      </div>
    </>
  )
}

const ENGINE_VIEW_NAMES: Readonly<Record<UiEngineView, string>> = {
  knobs: 'Knobs',
  sliders: 'Sliders',
  performance: 'Performance',
  k2: 'K2 grid',
}

const ENGINE_VIEW_HINTS: Readonly<Record<UiEngineView, string>> = {
  knobs: 'Every parameter as a knob, in two rows.',
  sliders: 'Every parameter as a slider row, its value always shown.',
  performance: 'The macro knobs and the output display, for playing.',
  k2: 'Knobs four wide, each where its Xone:K2 control is.',
}

const TYPING_LAYOUT_NAMES: Readonly<Record<TypingLayout, string>> = {
  piano: 'Piano',
  wicki: 'Wicki-Hayden',
  fourths: 'Fourths',
}

/**
 * Which key plays which note (#166): the app settings' typing layout, shown at once
 * and saved by main. Disabled until the settings load, as the octave ignores a step then.
 */
function TypingLayoutSetting() {
  const settingsLoaded = useInput((state) => state.settings !== null)
  const typingLayout = useInput(selectTypingLayout)
  const id = useId()
  return (
    <div className="setting-row setting-row-stacked">
      <div className="setting-text">
        <label className="setting-name" htmlFor={id}>
          Typing layout
        </label>
        <span className="setting-hint">The grids play on the A and Q rows.</span>
      </div>
      <div className="setting-select">
        <select
          id={id}
          className="typing-layout-select"
          value={typingLayout}
          disabled={!settingsLoaded}
          // Lets go of focus after a pick, as the Output select does: the next keys play.
          onChange={(event) => {
            const value = event.currentTarget.value
            event.currentTarget.blur()
            if (isTypingLayout(value)) inputActions.setTypingLayout(value)
          }}
        >
          {TYPING_LAYOUTS.map((layout) => (
            <option key={layout} value={layout}>
              {TYPING_LAYOUT_NAMES[layout]}
            </option>
          ))}
        </select>
        <ChevronIcon />
      </div>
    </div>
  )
}

/**
 * The soft pedal's depth (#169): main's, in the rack's velocity setting (the
 * hardware setup's, beside the curve), sent through the window-only
 * `velocityCurve` op.
 */
function SoftDepthSetting() {
  const depth = useInstrument((state) => state.rack?.velocityCurve.softDepth)
  const id = useId()
  return (
    <div className="setting-row setting-row-stacked">
      <div className="setting-text">
        <label className="setting-name" htmlFor={id}>
          Soft pedal
        </label>
        <span className="setting-hint">
          A MIDI note played with the soft pedal down plays at this share of its velocity.
        </span>
      </div>
      <div className="setting-select">
        <select
          id={id}
          className="soft-depth-select"
          value={depth === undefined ? '' : String(depth)}
          disabled={depth === undefined}
          // Lets go of focus after a pick, as the Output select does.
          onChange={(event) => {
            const softDepth = Number(event.currentTarget.value)
            event.currentTarget.blur()
            void velocityCurveActions.set({ softDepth })
          }}
        >
          {depth === undefined && <option value="" />}
          {depth !== undefined &&
            softDepthOptions(depth).map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
        </select>
        <ChevronIcon />
      </div>
    </div>
  )
}

/**
 * The Xone:K2 layout: on (the default), a connected K2 is the window's controller and its
 * switches are never notes; off, it is a plain MIDI input again, for MIDI learn. The
 * hardware setup's, saved in the app settings.
 */
function XoneK2Setting() {
  const setting = useInput(selectXoneK2)
  const k2 = useStore(k2Store, (state) => state)
  const hint = !setting?.on
    ? 'Off: a K2 plays as any MIDI input, and its pots and faders can be MIDI-learned.'
    : k2.active
      ? `Connected on channel ${setting.channel}, ${k2Place(k2)}.`
      : "A connected Xone:K2 drives the engine's knobs, the mixer and the sequencer, and its buttons light."
  return (
    <div className="setting-row">
      <div className="setting-text">
        <span className="setting-name">Xone:K2 layout</span>
        <span className="setting-hint xone-k2-hint">{hint}</span>
      </div>
      <Switch
        checked={setting?.on ?? true}
        label="Xone:K2 layout"
        disabled={setting === undefined}
        onChange={(on) => inputActions.setXoneK2({ on })}
      />
    </div>
  )
}

/**
 * MIDI clock out (#134): the output the internal clock's 24 pulses a quarter, Start and Stop
 * go to; Off (the default) sends nothing. The hardware setup's, saved in the app settings
 * beside the MIDI input, never in a preset. Sent only while the clock source is internal.
 */
function MidiClockOutSetting() {
  const outputs = useStore(midiStore, (state) => state.outputs)
  const saved = useInput(selectMidiClockOut)
  const id = useId()
  return (
    <div className="setting-row setting-row-stacked">
      <div className="setting-text">
        <label className="setting-name" htmlFor={id}>
          MIDI clock out
        </label>
        <span className="setting-hint">
          Sends the internal clock, with Start and Stop, to one MIDI output. Only while the clock
          source is Internal.
        </span>
      </div>
      <div className="setting-select">
        <select
          id={id}
          className="midi-clock-out-select"
          value={clockOutValue(saved ?? null)}
          disabled={saved === undefined}
          // Lets go of focus after a pick, as the Output select does: the next keys play.
          onChange={(event) => {
            const value = event.currentTarget.value
            event.currentTarget.blur()
            inputActions.setMidiClockOut(pickedClockOut(value))
          }}
        >
          {clockOutOptions(outputs, saved ?? null).map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <ChevronIcon />
      </div>
    </div>
  )
}
