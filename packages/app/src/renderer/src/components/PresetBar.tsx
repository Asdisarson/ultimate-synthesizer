/**
 * Preset bar (#30): a native select with Init, the engine's Factory presets
 * and the user's own, a dirty dot when the knobs have moved off the current
 * one, and Save / Save as… / Delete. Everything it shows is main's (the
 * current preset and the user preset names come in the rack state), and
 * every action is a `presets` command to main's store (lib/preset-choice.ts).
 *
 * - Save overwrites the current user preset — the one main names, never a
 *   stale one. On a factory preset or Init there is nothing of the user's to
 *   overwrite, so Save becomes Save as….
 * - Save as… opens an inline name field (Electron has no `window.prompt`).
 *   Enter saves, Esc cancels. A user preset's name asks to replace it first;
 *   a factory name or a bad one is refused inline.
 * - Delete asks once more, inline, before it deletes.
 * - On the control surface (#110) there is no Delete (the Mac's), and Save on
 *   a user preset asks first too, with the same inline confirm Save as… uses
 *   for a taken name: an iPad is easy to tap by mistake.
 * - Esc cancels the replace and delete confirms too, as the topmost Escape
 *   layer (use-dismiss-layer.ts), so it never closes the Code drawer behind.
 *
 * Keys: the select lets go of focus after a pick (takePick), and musical
 * typing swallows its type-ahead keys while it has focus. The name field is a
 * text field, so musical typing leaves its keys alone — letters type there and
 * never play — and Esc there cancels the field without reaching the Code
 * drawer's Esc. Once the field closes, focus falls back to the page, and
 * typing plays again.
 */
import {
  type EngineDef,
  type EngineId,
  MAX_PRESET_NAME,
  type PresetStatus,
} from '@usyn/sc-core/engines'
import { type FormEvent, type KeyboardEvent, useLayoutEffect, useRef, useState } from 'react'
import { withRecent } from '../../../shared/ui-prefs.js'
import {
  checkPresetName,
  commandError,
  INIT_OPTION,
  isPresetDirty,
  modeAfterRefusal,
  optionValue,
  type PresetBarMode,
  saveTarget,
  shownPreset,
  takePick,
} from '../lib/preset-choice.js'
import { isSurface } from '../lib/surface-mode.js'
import { inputActions, inputStore } from '../state/app-stores.js'
import { selectUi } from '../state/input.js'
import { ChevronIcon, ListIcon } from './icons.js'
import { PresetBrowser } from './PresetBrowser.js'
import { useDismissLayer } from './use-dismiss-layer.js'

export interface PresetActions {
  /** Load `name`, or Init (null). */
  readonly pick: (name: string | null) => Promise<unknown>
  /** Load `name` on another engine, selecting it first: a recent picked in the browser (#218). */
  readonly pickOn?: (engine: EngineId, name: string) => Promise<unknown>
  readonly save: (name: string) => Promise<unknown>
  readonly remove: (name: string) => Promise<unknown>
}

type Mode = PresetBarMode

const IDLE: Mode = { kind: 'idle' }

export function PresetBar({
  engine,
  status,
  params,
  userNames,
  actions,
}: {
  engine: EngineDef
  status: PresetStatus | undefined
  params: Readonly<Record<string, number>> | undefined
  userNames: readonly string[]
  actions: PresetActions
}) {
  const [mode, setMode] = useState<Mode>(IDLE)
  const surface = isSurface()
  const nameField = useRef<HTMLInputElement>(null)
  const naming = mode.kind === 'naming'
  // The field takes focus when it opens (it opens on a click that asked for it).
  useLayoutEffect(() => {
    if (naming) nameField.current?.focus({ preventScroll: true })
  }, [naming])
  // A replace or delete confirm is an Escape layer (#41): no control in it has
  // focus once the button that opened it is gone, so Esc reaches the window —
  // where the topmost layer, this one, takes it before the Code drawer.
  const confirming = mode.kind === 'replace' || mode.kind === 'delete'
  useDismissLayer(confirming, () => setMode(IDLE))
  const [busy, setBusy] = useState(false)
  // The browser (#218): a list to search beside the select, the Mac's.
  const [browsing, setBrowsing] = useState(false)
  const browseButtonBlur = () => (document.activeElement as HTMLElement | null)?.blur?.()
  /** Main refused the last action: why, until the next one. */
  const [failure, setFailure] = useState<string | null>(null)

  const shown = shownPreset(status)
  const dirty = isPresetDirty(engine, status, params)
  const target = saveTarget(status)

  const run = (action: () => Promise<unknown>) => {
    const before = mode
    setBusy(true)
    setFailure(null)
    action()
      .then(
        () => setMode(IDLE),
        (err: unknown) => {
          const reason = commandError(err)
          const next = modeAfterRefusal(before, reason)
          // A refused save-as keeps its field and the typed name; others say why inline.
          if (next.kind !== 'naming') setFailure(reason)
          setMode(next)
        },
      )
      .finally(() => setBusy(false))
  }

  // The recents as they are when the load lands, not as they were when it was asked for.
  const recentsNow = () => selectUi(inputStore.getState()).recents
  // A preset that loaded joins the recents (#218); Init and a refused load don't.
  const picked = (on: EngineId, name: string | null, loading: Promise<unknown>) =>
    loading.then((result) => {
      if (name !== null && !surface) {
        inputActions.setUi({ recents: withRecent(recentsNow(), { engine: on, name }) })
      }
      return result
    })

  const openNaming = () => setMode({ kind: 'naming', draft: '', problem: null })

  const submitName = (event: FormEvent) => {
    event.preventDefault()
    if (mode.kind !== 'naming') return
    const check = checkPresetName(engine, mode.draft, userNames)
    if (check.kind === 'invalid') setMode({ ...mode, problem: check.message })
    else if (check.kind === 'replace') setMode({ kind: 'replace', existing: check.existing })
    else run(() => actions.save(check.name))
  }

  const onNameKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Escape') return
    // Ours: the Code drawer's Esc listener skips a key already handled.
    event.preventDefault()
    setMode(IDLE)
  }

  return (
    <div className="preset-bar" data-mode={mode.kind}>
      <label className="preset-select">
        <span className="visually-hidden">Preset</span>
        <select
          value={optionValue(shown)}
          disabled={busy}
          // Lets go of focus too: the keys typed next play, not pick (see takePick).
          onChange={(event) => {
            const name = takePick(event.currentTarget)
            run(() => picked(engine.id, name, actions.pick(name)))
          }}
        >
          <option value={INIT_OPTION}>Init</option>
          <optgroup label="Factory">
            {engine.presets.map((preset) => (
              <option key={preset.name} value={optionValue(preset.name)}>
                {preset.name}
              </option>
            ))}
          </optgroup>
          <optgroup label="User">
            {userNames.length === 0 ? (
              <option disabled value="">
                No saved presets yet
              </option>
            ) : (
              userNames.map((name) => (
                <option key={name} value={optionValue(name)}>
                  {name}
                </option>
              ))
            )}
          </optgroup>
        </select>
        <ChevronIcon />
      </label>
      {!surface && (
        <div className="popover-anchor">
          <button
            type="button"
            className="button button-icon preset-browse"
            aria-label="Browse presets"
            aria-expanded={browsing}
            title="Browse: search, favourites and the presets you loaded last"
            disabled={busy}
            onClick={() => setBrowsing((open) => !open)}
          >
            <ListIcon />
          </button>
          {browsing && (
            <PresetBrowser
              engine={engine}
              current={shown}
              userNames={userNames}
              onPick={(pickedEngine, name) => {
                setBrowsing(false)
                browseButtonBlur()
                run(() =>
                  picked(
                    pickedEngine,
                    name,
                    pickedEngine === engine.id
                      ? actions.pick(name)
                      : (actions.pickOn?.(pickedEngine, name) ?? Promise.resolve()),
                  ),
                )
              }}
              onClose={() => setBrowsing(false)}
            />
          )}
        </div>
      )}
      <span
        className="preset-dirty"
        data-dirty={dirty}
        role="img"
        aria-label={dirty ? 'Edited since loaded' : undefined}
        aria-hidden={!dirty}
        title={dirty ? 'Edited since loaded' : undefined}
      />

      {mode.kind === 'idle' && (
        <>
          <button
            type="button"
            className="button"
            disabled={busy}
            title={
              target
                ? `Overwrite “${target}” with the knobs as they are`
                : 'Factory presets and Init can’t be overwritten — saves a new preset'
            }
            onClick={() => {
              if (!target) openNaming()
              else if (surface) setMode({ kind: 'replace', existing: target })
              else run(() => actions.save(target))
            }}
          >
            Save
          </button>
          <button type="button" className="button" disabled={busy} onClick={openNaming}>
            Save as…
          </button>
          {!surface && (
            <button
              type="button"
              className="button button-danger"
              disabled={busy || target === null}
              title={target ? undefined : 'Only your own presets can be deleted'}
              onClick={() => target && setMode({ kind: 'delete', name: target })}
            >
              Delete
            </button>
          )}
          {failure && (
            <span className="preset-message" role="alert" title={failure}>
              {failure}
            </span>
          )}
        </>
      )}

      {mode.kind === 'naming' && (
        <form className="preset-naming" onSubmit={submitName}>
          <label>
            <span className="visually-hidden">New preset name</span>
            <input
              className="preset-name"
              type="text"
              data-typing-zone
              ref={nameField}
              spellCheck={false}
              maxLength={MAX_PRESET_NAME * 2}
              placeholder="Preset name"
              value={mode.draft}
              aria-invalid={mode.problem !== null}
              onChange={(event) => setMode({ ...mode, draft: event.target.value, problem: null })}
              onKeyDown={onNameKey}
            />
          </label>
          <button type="submit" className="button button-primary">
            Save
          </button>
          <button type="button" className="button" onClick={() => setMode(IDLE)}>
            Cancel
          </button>
          {mode.problem && (
            <span className="preset-message" role="alert" title={mode.problem}>
              {mode.problem}
            </span>
          )}
        </form>
      )}

      {mode.kind === 'replace' && (
        <div className="preset-confirm">
          <span className="preset-message">Replace “{mode.existing}”?</span>
          <button
            type="button"
            className="button button-primary"
            onClick={() => run(() => actions.save(mode.existing))}
          >
            Replace
          </button>
          <button type="button" className="button" onClick={() => setMode(IDLE)}>
            Cancel
          </button>
        </div>
      )}

      {mode.kind === 'delete' && (
        <div className="preset-confirm">
          <span className="preset-message">Delete “{mode.name}”?</span>
          <button
            type="button"
            className="button button-danger"
            onClick={() => run(() => actions.remove(mode.name))}
          >
            Delete
          </button>
          <button type="button" className="button" onClick={() => setMode(IDLE)}>
            Cancel
          </button>
        </div>
      )}
    </div>
  )
}
