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
  findLockedStart,
  findPeriod,
  findTrigger,
  holdSpectrumPeaks,
  hzLabel,
  LOCK_CYCLES,
  lockLabel,
  SCOPE_MIN_PEAK,
  SCOPE_SPAN,
  SPECTRUM_BOTTOM_DB,
  SPECTRUM_MAX_HZ,
  SPECTRUM_MIN_HZ,
  SPECTRUM_TOP_DB,
  type SpectrumPeaks,
  sampleBetween,
  scopeGain,
  scopeLabel,
  scopePeak,
  smoothColumns,
  spectrumColumns,
  spectrumHzAt,
  tunerLabel,
} from '../lib/scope-view.js'
import type { Store } from '../state/store.js'

/**
 * What a screen draws: the spectrum or the waveform, the two sides against each
 * other (a stereo frame's left and right, #212), or the spectrum scrolling over time.
 */
export type ScopeMode = 'spectrum' | 'scope' | 'stereo' | 'spectrogram'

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
  /** The pitch the last locked trace was drawn at (null: not locked, or no steady pitch). */
  lockHz: number | null
}

declare global {
  interface Window {
    __usynScope?: ScopeDebug
    /** The header's mini scope, beside whichever of the slot and the Scope view is up. */
    __usynMiniScope?: ScopeDebug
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

/** How long a bare view keeps a measured period before it measures again. */
export const BARE_PERIOD_HOLD_MS = 200

export interface ScopeViewDeps {
  readonly frames: Pick<Store<ScopeFrame | null>, 'getState' | 'subscribe'>
  readonly watch: (on: boolean) => Promise<void>
}

/** One canvas of a view and what it shows. */
export interface ScopeScreen {
  readonly canvas: HTMLCanvasElement
  readonly mode: ScopeMode
  /** A scope trace that shows LOCK_CYCLES of the note when it has a steady pitch (the Scope view). */
  readonly lock?: boolean
  /**
   * A spectrum that keeps a line at each column's highest level for a while,
   * and reads out the frequency, level and note under the pointer (the Scope view).
   */
  readonly study?: boolean
}

/** How one view differs from the slot under the engine panel (every field optional). */
export interface ScopeViewOptions {
  /** Shown (and watching) from this size: the slot's SLOT_MIN_HEIGHT_PX, any width, by default. */
  readonly minHeight?: number
  readonly minWidth?: number
  /**
   * A scope trace with no level text, for a screen too small to carry it — and,
   * with no spectrum screen, no spectrum analysis either (the debug state's
   * peak stays null): such a view is on all the time, and must cost little.
   */
  readonly bare?: boolean
  /** The shortest time between two draws; DRAW_INTERVAL_MS by default. */
  readonly drawIntervalMs?: number
  /** Where the app driver reads this view's state; `window.__usynScope` by default. */
  readonly debug?: (state: ScopeDebug) => void
}

export interface ScopeView {
  /** Switch the first screen's mode (the slot's Spectrum / Scope switch). */
  setMode(mode: ScopeMode): void
  /** Switch what screen `index` draws (the Scope view's two switches). */
  setScreenMode(index: number, mode: ScopeMode): void
  /** Read the colours again (the view's engine changed) and draw. */
  repaint(): void
  /** Hold the picture on the frame last drawn, or let it run again. */
  setFrozen(frozen: boolean): void
  dispose(): void
}

interface Screen {
  readonly canvas: HTMLCanvasElement
  readonly context: CanvasRenderingContext2D | null
  mode: ScopeMode
  readonly lock: boolean
  readonly study: boolean
  peaks: SpectrumPeaks | null
  /** Where the pointer is over this screen, in its own pixels; null when it is elsewhere. */
  pointerX: number | null
  /** A spectrogram's picture so far, in device pixels, and the frame its last column came from. */
  history: HTMLCanvasElement | null
  historyFrame: ScopeFrame | null
  width: number
  height: number
  columns: Float32Array | null
  smoothed: Float32Array | null
}

export function createScopeView(
  slot: HTMLElement,
  screenSpecs: readonly ScopeScreen[],
  deps: ScopeViewDeps,
  options: ScopeViewOptions = {},
): ScopeView {
  const minHeight = options.minHeight ?? SLOT_MIN_HEIGHT_PX
  const minWidth = options.minWidth ?? 1
  const bare = options.bare ?? false
  const screens: Screen[] = screenSpecs.map(({ canvas, mode, lock = false, study = false }) => ({
    canvas,
    context: canvas.getContext('2d'),
    mode,
    lock,
    study,
    peaks: null,
    pointerX: null,
    history: null,
    historyFrame: null,
    width: 0,
    height: 0,
    columns: null,
    smoothed: null,
  }))
  const pacer = createDrawPacer(options.drawIntervalMs)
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
    lockHz: null,
  }
  if (options.debug) options.debug(debug)
  else window.__usynScope = debug

  let palette = readPalette(slot)
  let ratio = 1
  let smoothedAt = 0
  /** The frame last drawn, and the one a frozen view keeps drawing. */
  let drawn: ScopeFrame | null = null
  let held: ScopeFrame | null = null
  let heldPeriod: { readonly at: number; readonly period: number | null } | null = null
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
    const analysed =
      !bare || screens.some((screen) => screen.mode === 'spectrum' || screen.mode === 'spectrogram')
    const spectrum = frame && analysed ? frameSpectrum(frame.samples, frame.sampleRate) : null
    // One period per frame too, and only where a locked trace is drawn.
    const locking = frame !== null && screens.some((s) => s.lock && s.mode === 'scope')
    // A bare view is on all the time: it measures the pitch a few times a second
    // and keeps it in between (the start of the trace is still found every frame).
    if (!locking) heldPeriod = null
    else if (!bare || heldPeriod === null || now - heldPeriod.at >= BARE_PERIOD_HOLD_MS) {
      heldPeriod = { at: now, period: frame ? findPeriod(frame.samples) : null }
    }
    const period = heldPeriod?.period ?? null
    debug.lockHz = frame && period ? frame.sampleRate / period : null
    for (const screen of screens) {
      const { context, width, height } = screen
      if (!context || width === 0 || height === 0) continue
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
      context.clearRect(0, 0, width, height)
      if (screen.mode === 'spectrum') drawSpectrumGrid(context, palette, width, height)
      else if (screen.mode === 'stereo') drawStereoGrid(context, palette, width, height)
      else if (screen.mode === 'scope') drawScopeGrid(context, palette, width, height)
      if (screen.mode === 'spectrogram') {
        // A new frame adds a column; a redraw (a resize, a frozen picture) shows what is there.
        if (frame && spectrum && frame !== screen.historyFrame && !debug.frozen) {
          screen.history = addSpectrogramColumn(screen, spectrum, palette, ratio)
          screen.historyFrame = frame
        }
        if (screen.history) context.drawImage(screen.history, 0, 0, width, height)
        drawSpectrogramAxis(context, palette, height)
      } else if (!frame) {
        screen.smoothed = null
      } else if (screen.mode === 'stereo') {
        drawStereo(context, palette, frame, width, height)
      } else if (screen.mode === 'spectrum') {
        if (!spectrum) continue
        const count = Math.max(2, Math.floor(width / 2))
        screen.columns = spectrumColumns(spectrum, count, screen.columns ?? undefined)
        // A frozen picture never falls: a redraw of the held frame keeps the columns it showed.
        if (!debug.frozen || !screen.smoothed) {
          screen.smoothed = reducedQuery.matches
            ? screen.columns.slice()
            : smoothColumns(screen.smoothed, screen.columns, now - smoothedAt)
        }
        drawSpectrum(context, palette, screen.smoothed, width, height)
        if (screen.study) {
          // A frozen picture keeps the peaks it had.
          if (!debug.frozen || !screen.peaks) {
            screen.peaks = holdSpectrumPeaks(screen.peaks, screen.smoothed, now, now - smoothedAt)
          }
          drawPeakLine(context, palette, screen.peaks.levels, width, height)
          if (screen.pointerX !== null) {
            drawReadout(context, palette, screen.smoothed, screen.pointerX, width, height)
          }
        }
      } else {
        drawScope(
          context,
          palette,
          frame.samples,
          width,
          height,
          screen.lock && period ? { period, hz: frame.sampleRate / period } : null,
          bare,
        )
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
    debug.shown = box.height >= minHeight && box.width >= minWidth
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
      screen.peaks = null
      screen.history = null
      screen.historyFrame = null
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
  // The pointer over a study screen: its readout follows it, on a frozen picture too.
  const pointerOff: (() => void)[] = []
  for (const screen of screens) {
    if (!screen.study) continue
    const onMove = (event: PointerEvent) => {
      screen.pointerX = event.clientX - screen.canvas.getBoundingClientRect().left
      redraw()
    }
    const onLeave = () => {
      screen.pointerX = null
      redraw()
    }
    screen.canvas.addEventListener('pointermove', onMove)
    screen.canvas.addEventListener('pointerleave', onLeave)
    pointerOff.push(() => {
      screen.canvas.removeEventListener('pointermove', onMove)
      screen.canvas.removeEventListener('pointerleave', onLeave)
    })
  }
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
      first.peaks = null
      first.history = null
      first.historyFrame = null
      debug.mode = mode
      redraw()
    },
    setScreenMode(index, mode) {
      const screen = screens[index]
      if (!screen || screen.mode === mode) return
      screen.mode = mode
      screen.smoothed = null
      screen.peaks = null
      screen.history = null
      screen.historyFrame = null
      if (index === 0) debug.mode = mode
      redraw()
    },
    repaint() {
      palette = readPalette(slot)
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
      for (const off of pointerOff) off()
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
    // An engine's own colour where the view shows one engine (#225), the accent otherwise.
    line: token('--engine-color', '') || token('--accent', '#5b9dff'),
    fill: token('--engine-soft', '') || token('--accent-soft', 'rgb(91 157 255 / 0.16)'),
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

/** How far a spectrogram moves per frame, in CSS pixels: about 12 s across a 720 px screen at 30 frames a second. */
const SPECTROGRAM_STEP_PX = 2

/**
 * The spectrogram's picture with one more column at its right edge: what was
 * there moved left by a step, and the new spectrum painted top (20 kHz) to
 * bottom (20 Hz) on the same log axis as the spectrum, each row as bright as
 * its level, in the trace's one colour.
 */
function addSpectrogramColumn(
  screen: Screen,
  spectrum: Parameters<typeof spectrumColumns>[0],
  p: Palette,
  ratio: number,
): HTMLCanvasElement | null {
  const w = screen.canvas.width
  const h = screen.canvas.height
  if (w === 0 || h === 0) return screen.history
  let history = screen.history
  if (!history || history.width !== w || history.height !== h) {
    history = document.createElement('canvas')
    history.width = w
    history.height = h
  }
  const c = history.getContext('2d')
  if (!c) return null
  const step = Math.max(1, Math.round(SPECTROGRAM_STEP_PX * ratio))
  c.globalCompositeOperation = 'copy'
  c.drawImage(history, -step, 0)
  c.globalCompositeOperation = 'source-over'
  c.clearRect(w - step, 0, step, h)
  const rows = Math.max(2, Math.floor(h / Math.max(1, Math.round(ratio))))
  const levels = spectrumColumns(spectrum, rows)
  const rowHeight = h / rows
  c.fillStyle = p.line
  for (let row = 0; row < rows; row++) {
    const level = levels[row] as number
    const share = (level - SPECTRUM_BOTTOM_DB) / (SPECTRUM_TOP_DB - SPECTRUM_BOTTOM_DB)
    if (!(share > 0)) continue
    // Squared: the quiet floor stays dark, a strong partial stands out.
    c.globalAlpha = Math.min(1, share * share * 1.4)
    c.fillRect(w - step, h - (row + 1) * rowHeight, step, Math.ceil(rowHeight))
  }
  c.globalAlpha = 1
  return history
}

/** The spectrogram's frequency marks, at the left edge. */
function drawSpectrogramAxis(c: CanvasRenderingContext2D, p: Palette, h: number): void {
  c.fillStyle = p.label
  c.font = p.font
  c.textBaseline = 'middle'
  GRID_HZ.forEach((hz, i) => {
    const share = Math.log(hz / SPECTRUM_MIN_HZ) / Math.log(SPECTRUM_MAX_HZ / SPECTRUM_MIN_HZ)
    c.fillText(GRID_LABELS[i] as string, 4, h - share * h)
  })
}

/** The stereo picture's frame: the middle line (mono) and the two sides' diagonals. */
function drawStereoGrid(c: CanvasRenderingContext2D, p: Palette, w: number, h: number): void {
  const cx = Math.round(w / 2) + 0.5
  const cy = h / 2
  const reach = Math.min(w, h) / 2 - 4
  c.strokeStyle = p.grid
  c.lineWidth = 1
  c.beginPath()
  c.moveTo(cx, cy - reach)
  c.lineTo(cx, cy + reach)
  c.moveTo(cx - reach, cy - reach)
  c.lineTo(cx + reach, cy + reach)
  c.moveTo(cx + reach, cy - reach)
  c.lineTo(cx - reach, cy + reach)
  c.stroke()
  c.fillStyle = p.label
  c.font = p.font
  c.textBaseline = 'top'
  c.fillText('L', cx - reach, cy - reach)
  c.fillText('R', cx + reach - 8, cy - reach)
}

/** How alike the two sides are: +1 the same (mono), 0 unrelated, −1 opposite. Null in silence. */
export function stereoCorrelation(
  left: ArrayLike<number>,
  right: ArrayLike<number>,
): number | null {
  let lr = 0
  let ll = 0
  let rr = 0
  for (let i = 0; i < left.length; i++) {
    const l = left[i] as number
    const r = right[i] as number
    lr += l * r
    ll += l * l
    rr += r * r
  }
  const energy = Math.sqrt(ll * rr)
  return energy > 1e-12 ? lr / energy : null
}

/**
 * The two sides against each other (#212): each sample a point, up for what
 * the sides share and sideways for what they don't. A mono signal is the
 * vertical line; width opens it; one side alone lies on that side's diagonal.
 * Scaled to its own peak, like the waveform.
 */
function drawStereo(
  c: CanvasRenderingContext2D,
  p: Palette,
  frame: ScopeFrame,
  w: number,
  h: number,
): void {
  const { left, right } = frame
  c.fillStyle = p.label
  c.font = p.font
  c.textBaseline = 'top'
  if (!left || !right) {
    c.fillText('waiting for the two sides', 6, 4)
    return
  }
  let peak = 0
  for (let i = 0; i < left.length; i++) {
    peak = Math.max(peak, Math.abs(left[i] as number), Math.abs(right[i] as number))
  }
  const cx = w / 2
  const cy = h / 2
  const reach = Math.min(w, h) / 2 - 4
  const scale = (reach / Math.SQRT2 / Math.max(peak, SCOPE_MIN_PEAK)) * 0.92
  c.beginPath()
  for (let i = 0; i < left.length; i++) {
    const l = left[i] as number
    const r = right[i] as number
    const x = cx + (r - l) * scale
    const y = cy - (l + r) * scale
    if (i === 0) c.moveTo(x, y)
    else c.lineTo(x, y)
  }
  c.strokeStyle = p.line
  c.lineWidth = 1
  c.globalAlpha = 0.7
  c.stroke()
  c.globalAlpha = 1
  const correlation = stereoCorrelation(left, right)
  const alike =
    correlation === null
      ? 'silent'
      : `${scopeLabel(peak)} · correlation ${correlation >= 0 ? '+' : '−'}${Math.abs(correlation).toFixed(2)}`
  c.fillStyle = p.label
  c.fillText(alike, 6, 4)
}

/** The peak line over the spectrum: each column's highest level of the last moments. */
function drawPeakLine(
  c: CanvasRenderingContext2D,
  p: Palette,
  levels: Float32Array,
  w: number,
  h: number,
): void {
  const count = levels.length
  c.beginPath()
  for (let i = 0; i < count; i++) {
    const level = levels[i] as number
    const x = (i / (count - 1)) * w
    const y = level <= SPECTRUM_FLOOR_DB ? h : dbToY(level, h)
    if (i === 0) c.moveTo(x, y)
    else c.lineTo(x, y)
  }
  c.strokeStyle = p.label
  c.lineWidth = 1
  c.stroke()
}

/** What is under the pointer on the spectrum: a hairline, and its frequency, level and note. */
function drawReadout(
  c: CanvasRenderingContext2D,
  p: Palette,
  levels: Float32Array,
  pointerX: number,
  w: number,
  h: number,
): void {
  const x = Math.min(w, Math.max(0, pointerX))
  const hz = spectrumHzAt(x, w)
  const level = levels[Math.round((x / w) * (levels.length - 1))] ?? SPECTRUM_BOTTOM_DB
  c.strokeStyle = p.label
  c.lineWidth = 1
  c.beginPath()
  c.moveTo(Math.round(x) + 0.5, 0)
  c.lineTo(Math.round(x) + 0.5, h)
  c.stroke()
  const db = level <= SPECTRUM_BOTTOM_DB ? 'below −96 dB' : `−${Math.round(-level)} dB`
  const text = `${hzLabel(hz)} · ${db} · ${tunerLabel(hz)}`
  c.font = p.font
  c.textBaseline = 'top'
  c.fillStyle = p.label
  const textWidth = c.measureText(text).width
  c.fillText(text, x + 8 + textWidth > w ? x - 8 - textWidth : x + 8, 4)
}

/**
 * The trace: SCOPE_SPAN samples from the trigger (or the newest, free-running),
 * or — locked to a note — LOCK_CYCLES of its period from the same point of
 * the cycle every frame.
 */
function drawScope(
  c: CanvasRenderingContext2D,
  p: Palette,
  samples: Float32Array,
  w: number,
  h: number,
  lock: { readonly period: number; readonly hz: number } | null,
  bare: boolean,
): void {
  // A locked span falls between samples: the last pixel is the cycle's end, not a sample's.
  const span = lock ? lock.period * LOCK_CYCLES : SCOPE_SPAN
  const whole = Math.min(samples.length, Math.ceil(span))
  let start: number
  if (lock) {
    start = findLockedStart(samples, lock.period, span)
  } else {
    const trigger = findTrigger(samples, SCOPE_SPAN)
    start = trigger >= 0 ? trigger : samples.length - SCOPE_SPAN
  }
  const mid = h / 2
  // Auto-gain: the trace fills the screen from −60 dBFS up (quieter stays small); the label says its peak.
  const gain = scopeGain(samples, start, whole)
  const scale = (h / 2) * 0.92 * gain
  const y = (v: number) => mid - Math.max(-1 / gain, Math.min(1 / gain, v)) * scale
  const perPixel = span / w
  c.beginPath()
  if (perPixel < 0.5) {
    // Fewer than a sample every two pixels: the curve between the samples, not straight segments.
    for (let x = 0; x <= w; x += 2) {
      const value = sampleBetween(samples, start + (x / w) * span)
      if (x === 0) c.moveTo(x, y(value))
      else c.lineTo(x, y(value))
    }
  } else if (perPixel <= 1) {
    const last = Math.min(samples.length - 1 - start, Math.floor(span))
    for (let i = 0; i <= last; i++) {
      const x = (i / span) * w
      if (i === 0) c.moveTo(x, y(samples[start + i] as number))
      else c.lineTo(x, y(samples[start + i] as number))
    }
  } else {
    // More samples than pixels: each column draws its min…max, so no peak is lost.
    for (let x = 0; x < w; x++) {
      const from = start + Math.floor(x * perPixel)
      const to = Math.min(start + whole, start + Math.floor((x + 1) * perPixel))
      let lo = 1
      let hi = -1
      for (let i = from; i < to; i++) {
        const v = samples[i] as number
        if (v < lo) lo = v
        if (v > hi) hi = v
      }
      if (x === 0) c.moveTo(x, y(hi))
      else c.lineTo(x, y(hi))
      c.lineTo(x, y(lo))
    }
  }
  c.strokeStyle = p.line
  c.lineWidth = 1.5
  c.lineJoin = 'round'
  c.stroke()
  if (bare) return
  c.fillStyle = p.label
  c.font = p.font
  c.textBaseline = 'top'
  // The true peak, not 1 / gain: the gain stops at −60 dBFS, the label doesn't (#33).
  const level = scopeLabel(scopePeak(samples, start, whole))
  c.fillText(lock ? `${level} · ${lockLabel(lock.hz)}` : level, 6, 4)
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
