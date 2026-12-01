/**
 * The Scope view: the live waveform and spectrum of what the instrument plays
 * (post-master), in place of the engine panel, at any window size and on every
 * engine. The rail's Scope item brings it and takes it away; the rail's engine
 * still plays. Its list picks what is shown: the output, or one engine's voices
 * before its inserts (main moves the tap; leaving the view puts it back on the
 * output, which is what the slot under the panel shows). The waveform locks to
 * the note: two cycles of it whenever the sound has a steady pitch. Freeze
 * holds the picture on the frame last drawn, and a frozen view watches nothing.
 * The spectrum keeps a line at its recent peaks and reads out what is under
 * the pointer; Save picture hands both screens to main as one PNG (#211).
 *
 * The same canvas driver as the slot under the engine panel (#38,
 * scope-canvas.ts), given two screens: frames are drawn outside React, and
 * main taps and polls scsynth only while this view is up, visible and running.
 * Memoized with no props; it renders again only when Freeze changes.
 */
import type { ScopeSource } from '@usyn/sc-core'
import { ENGINES } from '@usyn/sc-core/engines'
import { memo, useEffect, useRef, useState } from 'react'
import { mirror, scopeWatch, useView, viewActions } from '../state/app-stores.js'
import { selectScopeSource } from '../state/view.js'
import { useRenderCount } from '../use-render-count.js'
import { usyn } from '../usyn-client.js'
import { ChevronIcon } from './icons.js'
import { MacroBank } from './mixer/MacroBank.js'
import { createScopeView, type ScopeView as ScopeCanvasView } from './scope-canvas.js'

/** Both screens as one PNG, on the view's own background: what Save picture hands to main. */
function pictureOf(root: HTMLElement, canvases: readonly HTMLCanvasElement[]): string | null {
  const gap = 12
  const width = Math.max(...canvases.map((canvas) => canvas.width))
  const height = canvases.reduce((sum, canvas) => sum + canvas.height, gap * (canvases.length - 1))
  if (!(width > 0 && height > 0)) return null
  const sheet = document.createElement('canvas')
  sheet.width = width
  sheet.height = height
  const context = sheet.getContext('2d')
  if (!context) return null
  const screen = root.querySelector('.scope-screen')
  context.fillStyle = (screen && getComputedStyle(screen).backgroundColor) || '#111'
  context.fillRect(0, 0, width, height)
  let y = 0
  for (const canvas of canvases) {
    context.drawImage(canvas, 0, y)
    y += canvas.height + gap
  }
  return sheet.toDataURL('image/png')
}

type Saved =
  | { readonly kind: 'none' }
  | { readonly kind: 'saved'; readonly file: string }
  | { readonly kind: 'failed' }

type UpperMode = 'scope' | 'stereo'
type LowerMode = 'spectrum' | 'spectrogram'
const UPPER: readonly (readonly [UpperMode, string])[] = [
  ['scope', 'Waveform'],
  ['stereo', 'Stereo'],
]
const LOWER: readonly (readonly [LowerMode, string])[] = [
  ['spectrum', 'Spectrum'],
  ['spectrogram', 'Over time'],
]

/** One screen's pick: two words on the line its title had, the one shown underlined. */
function ScreenPick({
  label,
  options,
  value,
  onPick,
}: {
  label: string
  options: readonly (readonly [string, string])[]
  value: string
  onPick: (mode: string) => void
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset can't take the tab look
    <div className="scope-pick" role="group" aria-label={label}>
      {options.map(([mode, name]) => (
        <button
          key={mode}
          type="button"
          className="scope-pick-option"
          data-mode={mode}
          data-selected={mode === value}
          aria-pressed={mode === value}
          onClick={() => onPick(mode)}
        >
          {name}
        </button>
      ))}
    </div>
  )
}

const sendStereo = (on: boolean) => {
  usyn.scopeStereo(on).catch((err: unknown) => {
    console.error(
      `[usyn] could not switch the scope's stereo capture: ${err instanceof Error ? err.message : String(err)}`,
    )
  })
}

const sendSource = (source: ScopeSource) => {
  usyn.scopeSource(source).catch((err: unknown) => {
    console.error(
      `[usyn] could not point the scope at ${source}: ${err instanceof Error ? err.message : String(err)}`,
    )
  })
}

export const ScopeView = memo(function ScopeView() {
  useRenderCount('scope-view')
  const [frozen, setFrozen] = useState(false)
  const [saved, setSaved] = useState<Saved>({ kind: 'none' })
  const savePicture = () => {
    const png =
      root.current && waveform.current && spectrum.current
        ? pictureOf(root.current, [waveform.current, spectrum.current])
        : null
    if (!png) return
    usyn.saveScopePicture(png).then(
      (file) => setSaved({ kind: 'saved', file }),
      (err: unknown) => {
        console.error(
          `[usyn] could not save the scope's picture: ${err instanceof Error ? err.message : String(err)}`,
        )
        setSaved({ kind: 'failed' })
      },
    )
  }
  const source = useView(selectScopeSource)
  const root = useRef<HTMLDivElement>(null)
  const waveform = useRef<HTMLCanvasElement>(null)
  const spectrum = useRef<HTMLCanvasElement>(null)
  const view = useRef<ScopeCanvasView | null>(null)

  useEffect(() => {
    if (!root.current || !waveform.current || !spectrum.current) return
    const created = createScopeView(
      root.current,
      [
        { canvas: waveform.current, mode: 'scope', lock: true },
        { canvas: spectrum.current, mode: 'spectrum', study: true },
      ],
      { frames: mirror.scope, watch: scopeWatch.watcher() },
    )
    view.current = created
    return () => {
      created.dispose()
      view.current = null
    }
  }, [])

  useEffect(() => {
    view.current?.setFrozen(frozen)
  }, [frozen])

  // What each screen draws (#212). The stereo picture needs the two sides apart: main's tap
  // reads them so while it is picked, and mixes them again when it is not or the view goes.
  const [upper, setUpper] = useState<UpperMode>('scope')
  const [lower, setLower] = useState<LowerMode>('spectrum')
  useEffect(() => {
    view.current?.setScreenMode(0, upper)
    sendStereo(upper === 'stereo')
  }, [upper])
  useEffect(() => {
    view.current?.setScreenMode(1, lower)
  }, [lower])
  useEffect(() => () => sendStereo(false), [])

  // Main's tap follows the pick while the view is up, and goes back to the output with it.
  useEffect(() => {
    sendSource(source)
    // The trace takes the engine's colour (#225), read once its attribute is on the page.
    view.current?.repaint()
  }, [source])
  useEffect(() => () => sendSource('output'), [])

  return (
    <div
      className="scope-view"
      ref={root}
      data-shown="false"
      data-live="false"
      data-engine={source === 'output' ? undefined : source}
    >
      <section className="module scope-view-module" aria-label="Scope">
        <header className="scope-head">
          <label className="scope-source">
            <span className="visually-hidden">Scope source</span>
            <select
              value={source}
              aria-label="Scope source"
              onChange={(event) => {
                const next = event.currentTarget.value as ScopeSource
                // Let go of focus: the keys are musical typing's.
                event.currentTarget.blur()
                // A held picture is the old source's: a new source runs.
                setFrozen(false)
                viewActions.setScopeSource(next)
              }}
            >
              <option value="output">Output</option>
              {ENGINES.map((engine) => (
                <option key={engine.id} value={engine.id}>
                  {engine.label}
                </option>
              ))}
            </select>
            <ChevronIcon />
          </label>
          <span className="scope-saved" role="status">
            {saved.kind === 'saved' && (
              <>
                Saved {saved.file}
                <button
                  type="button"
                  className="scope-reveal"
                  onClick={() => void usyn.revealPicture()}
                >
                  Show in Finder
                </button>
              </>
            )}
            {saved.kind === 'failed' && 'The picture could not be saved'}
          </span>
          <button
            type="button"
            className="segment scope-save"
            title="Save both screens as a PNG picture"
            onClick={savePicture}
          >
            Save picture
          </button>
          <button
            type="button"
            className="segment scope-freeze"
            data-selected={frozen}
            aria-pressed={frozen}
            title={frozen ? 'Let the picture run again' : 'Hold the picture still'}
            onClick={() => setFrozen((on) => !on)}
          >
            Freeze
          </button>
        </header>
        {/* Each screen shows one of two things (#212), picked on its own line. */}
        <ScreenPick
          label="Upper screen"
          options={UPPER}
          value={upper}
          onPick={(mode) => setUpper(mode as UpperMode)}
        />
        <div className="scope-screen">
          <canvas
            ref={waveform}
            role="img"
            aria-label={
              upper === 'scope' ? 'Live waveform' : 'The two sides against each other, live'
            }
          />
          <span className="scope-idle">No signal — SuperCollider is off</span>
        </div>
        <ScreenPick
          label="Lower screen"
          options={LOWER}
          value={lower}
          onPick={(mode) => setLower(mode as LowerMode)}
        />
        <div className="scope-screen">
          <canvas
            ref={spectrum}
            role="img"
            aria-label={
              lower === 'spectrum'
                ? 'Live spectrum, 20 Hz to 20 kHz'
                : 'The spectrum over time, 20 Hz to 20 kHz'
            }
          />
        </div>
        <MacroBank />
      </section>
    </div>
  )
})
