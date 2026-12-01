/**
 * The live display's canvases, driven outside React (#38): frames from the
 * scope store are drawn on animation frames, paced by the draw pacer, so a
 * frame re-renders no component — not even the slot. One view draws one screen
 * (the slot under the engine panel, its mode switched) or several from the
 * same frame (the Scope view: the waveform and the spectrum together). It
 * watches (main taps and polls) only while it is shown, the window is visible
 * and it is not frozen.
 */
import {
  frameRms,
  frameSpectrum,
  peakFrequency,
  type ScopeFrame,
  SPECTRUM_FLOOR_DB,
} from '@usyn/sc-core/dsp'
import {
  createDrawPacer,
  findTrigger,
  SCOPE_SPAN,
  SPECTRUM_BOTTOM_DB,
  SPECTRUM_MAX_HZ,
  SPECTRUM_MIN_HZ,
  SPECTRUM_TOP_DB,
  scopeGain,
  scopeLabel,
  scopePeak,
  smoothColumns,
  spectrumColumns,
} from '../lib/scope-view.js'
import type { Store } from '../state/store.js'

export type ScopeMode = 'spectrum' | 'scope'

/** The slot shows (and watches) only from this height: below it there is no room for a display. */
export const SLOT_MIN_HEIGHT_PX = 112

/** What the app driver reads (`window.__usynScope`): the slot's live state and its cost. */
export interface ScopeDebug {
  shown: boolean
  watching: boolean
  /** The first screen's mode (the slot has one screen). */
  mode: ScopeMode
  /** How many screens the view draws: 1 for the slot, 2 for the Scope view. */
  screens: number
  /** Held on the last frame drawn: no new frame is taken and nothing is watched. */
  frozen: boolean
  /** Frames the store delivered, and frames drawn. */
  frames: number
  draws: number
  /** Per draw (analysis + canvas), in ms: a moving average and the worst. */
  drawAvgMs: number
  drawMaxMs: number
  /** The last frame drawn: its loudest component and RMS (null: no frame, SC off). */
  peakHz: number | null
  peakDb: number | null
  rms: number | null
}

declare global {
  interface Window {
    __usynScope?: ScopeDebug
  }
}

interface Palette {
  readonly line: string
  readonly fill: string
  readonly grid: string
  readonly label: string
  readonly font: string
}

const GRID_HZ = [100, 1000, 10_000]
const GRID_LABELS = ['100', '1k', '10k']
const GRID_DB = [-24, -48, -72]

export interface ScopeViewDeps {
  readonly frames: Pick<Store<ScopeFrame | null>, 'getState' | 'subscribe'>
  readonly watch: (on: boolean) => Promise<void>
}

/** One canvas of a view and what it shows. */
export interface ScopeScreen {
  readonly canvas: HTMLCanvasElement
  readonly mode: ScopeMode
}

export interface ScopeView {
  /** Switch the first screen's mode (the slot's Spectrum / Scope switch). */
  setMode(mode: ScopeMode): void
  /** Hold the picture on the frame last drawn, or let it run again. */
  setFrozen(frozen: boolean): void
  dispose(): void
}

interface Screen {
  readonly canvas: HTMLCanvasElement
  readonly context: CanvasRenderingContext2D | null
  mode: ScopeMode
  width: number
  height: number
  columns: Float32Array | null
  smoothed: Float32Array | null
}

export function createScopeView(
  slot: HTMLElement,
  screenSpecs: readonly ScopeScreen[],
  deps: ScopeViewDeps,
): ScopeView {
  const screens: Screen[] = screenSpecs.map(({ canvas, mode }) => ({
    canvas,
    context: canvas.getContext('2d'),
    mode,
    width: 0,
    height: 0,
    columns: null,
    smoothed: null,
  }))
  const pacer = createDrawPacer()
  const reducedQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
  const debug: ScopeDebug = {
    shown: false,
    watching: false,
    mode: screens[0]?.mode ?? 'spectrum',
    screens: screens.length,
    frozen: false,
    frames: 0,
    draws: 0,
    drawAvgMs: 0,
    drawMaxMs: 0,
    peakHz: null,
    peakDb: null,
    rms: null,
  }
  window.__usynScope = debug

  let palette = readPalette(slot)
  let ratio = 1
  let smoothedAt = 0
  /** The frame last drawn, and the one a frozen view keeps drawing. */
  let drawn: ScopeFrame | null = null
  let held: ScopeFrame | null = null
  let fresh = true
  let raf: number | null = null
  let timer: number | null = null
  let disposed = false
  let resizeFrame: number | null = null

  const setWatching = (on: boolean) => {
    if (on === debug.watching) return
    debug.watching = on
    deps.watch(on).catch((err: unknown) => {
      console.error(`[usyn] could not ${on ? 'start' : 'stop'} the scope: ${errorText(err)}`)
    })
  }
  const updateWatch = () => {
    setWatching(!disposed && debug.shown && !debug.frozen && document.visibilityState === 'visible')
  }

  const draw = (now: number) => {
    const started = performance.now()
    const frame = debug.frozen ? held : deps.frames.getState()
    drawn = frame
    // One analysis per frame, whatever the screens show: the debug hook reads its peak.
    const spectrum = frame ? frameSpectrum(frame.samples, frame.sampleRate) : null
    for (const screen of screens) {
      const { context, width, height } = screen
      if (!context || width === 0 || height === 0) continue
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
      context.clearRect(0, 0, width, height)
      if (screen.mode === 'spectrum') drawSpectrumGrid(context, palette, width, height)
      else drawScopeGrid(context, palette, width, height)
      if (!frame || !spectrum) {
        screen.smoothed = null
      } else if (screen.mode === 'spectrum') {
        const count = Math.max(2, Math.floor(width / 2))
        screen.columns = spectrumColumns(spectrum, count, screen.columns ?? undefined)
        // A frozen picture never falls: a redraw of the held frame keeps the columns it showed.
        if (!debug.frozen || !screen.smoothed) {
          screen.smoothed = reducedQuery.matches
            ? screen.columns.slice()
            : smoothColumns(screen.smoothed, screen.columns, now - smoothedAt)
        }
        drawSpectrum(context, palette, screen.smoothed, width, height)
      } else {
        drawScope(context, palette, frame.samples, width, height)
      }
    }
    smoothedAt = now
    const peak = spectrum ? peakFrequency(spectrum) : null
    debug.peakHz = peak?.hz ?? null
    debug.peakDb = peak?.db ?? null
    debug.rms = frame ? frameRms(frame.samples) : null
    slot.dataset.live = String(frame !== null)
    const cost = performance.now() - started
    debug.draws += 1
    debug.drawAvgMs = debug.draws === 1 ? cost : debug.drawAvgMs * 0.9 + cost * 0.1
    debug.drawMaxMs = Math.max(debug.drawMaxMs, cost)
  }

  const requestDraw = () => {
    if (disposed || raf !== null || timer !== null) return
    raf = requestAnimationFrame((now) => {
      raf = null
      if (!fresh || !debug.shown) return
      const reduced = reducedQuery.matches
      if (!pacer.due(now, reduced)) {
        timer = window.setTimeout(
          () => {
            timer = null
            requestDraw()
          },
          pacer.wait(now, reduced),
        )
        return
      }
      fresh = false
      pacer.drew(now)
      draw(now)
    })
  }
  const redraw = () => {
    fresh = true
    requestDraw()
  }

  const resize = () => {
    const box = slot.getBoundingClientRect()
    debug.shown = box.height >= SLOT_MIN_HEIGHT_PX && box.width > 0
    slot.dataset.shown = String(debug.shown)
    ratio = window.devicePixelRatio || 1
    for (const screen of screens) {
      const rect = screen.canvas.getBoundingClientRect()
      screen.width = Math.round(rect.width)
      screen.height = Math.round(rect.height)
      screen.canvas.width = Math.round(screen.width * ratio)
      screen.canvas.height = Math.round(screen.height * ratio)
      screen.columns = null
      screen.smoothed = null
    }
    palette = readPalette(slot)
    updateWatch()
    redraw()
  }

  // The slot alone: the canvases follow its size (the module sits in it absolutely).
  // Measured on the next frame, not in the callback: showing the module and
  // sizing the canvas change layout, and doing that inside the callback makes
  // Chromium report "ResizeObserver loop completed with undelivered notifications".
  const observer = new ResizeObserver(() => {
    if (resizeFrame !== null || disposed) return
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = null
      if (!disposed) resize()
    })
  })
  observer.observe(slot)
  const unsubscribe = deps.frames.subscribe(() => {
    // A frozen view takes no frame: the last of a watch just stopped must not move the picture.
    if (debug.frozen) return
    debug.frames += 1
    redraw()
  })
  const onVisibility = () => updateWatch()
  document.addEventListener('visibilitychange', onVisibility)
  reducedQuery.addEventListener('change', redraw)
  resize()

  return {
    setMode(mode) {
      const first = screens[0]
      if (!first || mode === first.mode) return
      first.mode = mode
      first.smoothed = null
      debug.mode = mode
      redraw()
    },
    setFrozen(frozen) {
      if (frozen === debug.frozen) return
      held = frozen ? (drawn ?? deps.frames.getState()) : null
      debug.frozen = frozen
      slot.dataset.frozen = String(frozen)
      updateWatch()
      redraw()
    },
    dispose() {
      disposed = true
      observer.disconnect()
      if (resizeFrame !== null) cancelAnimationFrame(resizeFrame)
      unsubscribe()
      document.removeEventListener('visibilitychange', onVisibility)
      reducedQuery.removeEventListener('change', redraw)
      if (raf !== null) cancelAnimationFrame(raf)
      if (timer !== null) window.clearTimeout(timer)
      setWatching(false)
    },
  }
}

function readPalette(element: HTMLElement): Palette {
  const style = getComputedStyle(element)
  const token = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback
  return {
    line: token('--accent', '#5b9dff'),
    fill: token('--accent-soft', 'rgb(91 157 255 / 0.16)'),
    grid: token('--border-subtle', '#2a2c31'),
    label: token('--text-tertiary', '#8d919a'),
    font: `10px ${token('--font-ui', 'system-ui')}`,
  }
}

const dbToY = (db: number, height: number) => {
  const share = (db - SPECTRUM_BOTTOM_DB) / (SPECTRUM_TOP_DB - SPECTRUM_BOTTOM_DB)
  return height - Math.min(1, Math.max(0, share)) * height
}

/** Where `hz` sits on the log axis — the axis `spectrumColumns` lays its columns on. */
const hzToX = (hz: number, width: number) =>
  (Math.log(hz / SPECTRUM_MIN_HZ) / Math.log(SPECTRUM_MAX_HZ / SPECTRUM_MIN_HZ)) * width

function drawSpectrumGrid(c: CanvasRenderingContext2D, p: Palette, w: number, h: number): void {
  c.strokeStyle = p.grid
  c.lineWidth = 1
  c.beginPath()
  for (const hz of GRID_HZ) {
    const x = Math.round(hzToX(hz, w)) + 0.5
    c.moveTo(x, 0)
    c.lineTo(x, h)
  }
  for (const db of GRID_DB) {
    const y = Math.round(dbToY(db, h)) + 0.5
    c.moveTo(0, y)
    c.lineTo(w, y)
  }
  c.stroke()
  c.fillStyle = p.label
  c.font = p.font
  c.textBaseline = 'bottom'
  GRID_HZ.forEach((hz, i) => {
    c.fillText(GRID_LABELS[i] as string, Math.round(hzToX(hz, w)) + 4, h - 3)
  })
}

function drawScopeGrid(c: CanvasRenderingContext2D, p: Palette, w: number, h: number): void {
  c.strokeStyle = p.grid
  c.lineWidth = 1
  c.beginPath()
  const mid = Math.round(h / 2) + 0.5
  c.moveTo(0, mid)
  c.lineTo(w, mid)
  c.stroke()
}

function drawSpectrum(
  c: CanvasRenderingContext2D,
  p: Palette,
  levels: Float32Array,
  w: number,
  h: number,
): void {
  const count = levels.length
  c.beginPath()
  c.moveTo(0, h)
  for (let i = 0; i < count; i++) {
    const level = levels[i] as number
    const x = (i / (count - 1)) * w
    c.lineTo(x, level <= SPECTRUM_FLOOR_DB ? h : dbToY(level, h))
  }
  c.lineTo(w, h)
  c.closePath()
  c.fillStyle = p.fill
  c.fill()
  c.beginPath()
  for (let i = 0; i < count; i++) {
    const level = levels[i] as number
    const x = (i / (count - 1)) * w
    const y = level <= SPECTRUM_FLOOR_DB ? h : dbToY(level, h)
    if (i === 0) c.moveTo(x, y)
    else c.lineTo(x, y)
  }
  c.strokeStyle = p.line
  c.lineWidth = 1.5
  c.lineJoin = 'round'
  c.stroke()
}

/** The triggered trace: SCOPE_SPAN samples from the trigger (or the newest, free-running). */
function drawScope(
  c: CanvasRenderingContext2D,
  p: Palette,
  samples: Float32Array,
  w: number,
  h: number,
): void {
  const trigger = findTrigger(samples, SCOPE_SPAN)
  const start = trigger >= 0 ? trigger : samples.length - SCOPE_SPAN
  const mid = h / 2
  // Auto-gain: the trace fills the screen from −60 dBFS up (quieter stays small); the label says its peak.
  const gain = scopeGain(samples, start, SCOPE_SPAN)
  const scale = (h / 2) * 0.92 * gain
  const perPixel = SCOPE_SPAN / w
  c.beginPath()
  if (perPixel <= 1) {
    for (let i = 0; i < SCOPE_SPAN; i++) {
      const x = (i / (SCOPE_SPAN - 1)) * w
      const y = mid - Math.max(-1 / gain, Math.min(1 / gain, samples[start + i] as number)) * scale
      if (i === 0) c.moveTo(x, y)
      else c.lineTo(x, y)
    }
  } else {
    // More samples than pixels: each column draws its min…max, so no peak is lost.
    for (let x = 0; x < w; x++) {
      const from = start + Math.floor(x * perPixel)
      const to = Math.min(start + SCOPE_SPAN, start + Math.floor((x + 1) * perPixel))
      let lo = 1
      let hi = -1
      for (let i = from; i < to; i++) {
        const v = samples[i] as number
        if (v < lo) lo = v
        if (v > hi) hi = v
      }
      const yHi = mid - Math.max(-1 / gain, Math.min(1 / gain, hi)) * scale
      const yLo = mid - Math.max(-1 / gain, Math.min(1 / gain, lo)) * scale
      if (x === 0) c.moveTo(x, yHi)
      else c.lineTo(x, yHi)
      c.lineTo(x, yLo)
    }
  }
  c.strokeStyle = p.line
  c.lineWidth = 1.5
  c.lineJoin = 'round'
  c.stroke()
  c.fillStyle = p.label
  c.font = p.font
  c.textBaseline = 'top'
  // The true peak, not 1 / gain: the gain stops at −60 dBFS, the label doesn't (#33).
  c.fillText(scopeLabel(scopePeak(samples, start, SCOPE_SPAN)), 6, 4)
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
