// @vitest-environment happy-dom
import { SCOPE_FRAMES, type ScopeFrame } from '@usyn/sc-core/dsp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from '../state/store.js'
import {
  BARE_PERIOD_HOLD_MS,
  createScopeView,
  type ScopeDebug,
  SLOT_MIN_HEIGHT_PX,
  stereoCorrelation,
} from './scope-canvas.js'

/**
 * The display slot's canvas outside React (#38, #33): happy-dom has no layout,
 * no canvas and no ResizeObserver, so the slot's size, a recording 2D context,
 * the observer and animation frames are stand-ins the test drives by hand.
 */

const SR = 48_000

function sine(amp: number, hz = 440): Float32Array {
  const out = new Float32Array(SCOPE_FRAMES)
  for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin((2 * Math.PI * hz * i) / SR)
  return out
}

/** A 2D context that records the text it is asked to draw; every other call is a no-op. */
function recordingContext() {
  const texts: string[] = []
  const context = new Proxy(
    {
      fillText: (text: string) => {
        texts.push(text)
      },
    } as Record<string | symbol, unknown>,
    {
      get(target, key) {
        if (key in target) return target[key]
        return () => {}
      },
      set(target, key, value) {
        target[key] = value
        return true
      },
    },
  )
  return { context, texts }
}

let frames: Array<FrameRequestCallback | null>
let observers: Array<() => void>
let slotHeight: number
let visibility: DocumentVisibilityState

/** Run the animation frames queued so far (each may queue more for the next call). */
function runFrames(now = 10_000): void {
  const due = frames
  frames = []
  for (const callback of due) callback?.(now)
}

beforeEach(() => {
  frames = []
  observers = []
  slotHeight = 200
  visibility = 'visible'
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.push(callback)
    return frames.length
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    frames[id - 1] = null
  })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        observers.push(callback)
      }
      observe() {}
      disconnect() {}
    },
  )
  vi.spyOn(window, 'matchMedia').mockImplementation(
    () =>
      ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  )
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

function setup(...modes: Array<'scope' | 'spectrum' | 'locked'>) {
  const slot = document.createElement('div')
  document.body.append(slot)
  const rect = () => ({ width: 400, height: slotHeight }) as DOMRect
  slot.getBoundingClientRect = rect
  const texts: string[][] = []
  const screens = (modes.length > 0 ? modes : (['scope'] as const)).map((mode) => {
    const canvas = document.createElement('canvas')
    slot.append(canvas)
    canvas.getBoundingClientRect = rect
    const recording = recordingContext()
    canvas.getContext = (() => recording.context) as never
    texts.push(recording.texts)
    return mode === 'locked' ? { canvas, mode: 'scope' as const, lock: true } : { canvas, mode }
  })
  const store = createStore<ScopeFrame | null>(null)
  const watch = vi.fn(async (_on: boolean) => {})
  const view = createScopeView(slot, screens, { frames: store, watch })
  return { slot, store, watch, view, texts: texts[0] as string[], allTexts: texts }
}

describe('createScopeView', () => {
  it('watches while shown in a visible window, and stops when hidden or too short', () => {
    const { slot, watch } = setup()
    expect(slot.dataset.shown).toBe('true')
    expect(watch.mock.calls).toEqual([[true]])

    visibility = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    expect(watch.mock.calls.at(-1)).toEqual([false])
    visibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    expect(watch.mock.calls.at(-1)).toEqual([true])

    // Below its minimum height the slot hides and watches nothing.
    slotHeight = SLOT_MIN_HEIGHT_PX - 1
    for (const observer of observers) observer()
    runFrames()
    expect(slot.dataset.shown).toBe('false')
    expect(watch.mock.calls.at(-1)).toEqual([false])
  })

  it('draws a frame on the next animation frame: live, with its peak in the debug hook', () => {
    const { slot, store } = setup('spectrum')
    store.set({ samples: sine(0.5), sampleRate: SR })
    runFrames()
    expect(slot.dataset.live).toBe('true')
    expect(window.__usynScope?.draws).toBeGreaterThan(0)
    expect(window.__usynScope?.peakHz).toBeGreaterThan(415)
    expect(window.__usynScope?.peakHz).toBeLessThan(466)
  })

  it('labels a −70 dBFS trace by its level, not "silent" (#33)', () => {
    const { store, texts } = setup('scope')
    store.set({ samples: sine(10 ** (-70 / 20)), sampleRate: SR })
    runFrames()
    expect(texts.at(-1)).toBe('peak −70 dBFS')
  })

  it('labels true silence "silent"', () => {
    const { store, texts } = setup('scope')
    store.set({ samples: new Float32Array(SCOPE_FRAMES), sampleRate: SR })
    runFrames()
    expect(texts.at(-1)).toBe('silent')
  })

  it('dispose stops watching and stops listening to the store', () => {
    const { store, watch, view } = setup()
    view.dispose()
    expect(watch.mock.calls.at(-1)).toEqual([false])
    const drawsBefore = window.__usynScope?.frames
    store.set({ samples: sine(0.5), sampleRate: SR })
    expect(window.__usynScope?.frames).toBe(drawsBefore)
  })

  it('draws every screen from one frame: the waveform and the spectrum together', () => {
    const { store, allTexts } = setup('scope', 'spectrum')
    expect(window.__usynScope?.screens).toBe(2)
    store.set({ samples: sine(0.5), sampleRate: SR })
    runFrames()
    expect(window.__usynScope?.draws).toBeGreaterThan(0)
    // The waveform's peak label on the first screen, the spectrum's axis on the second.
    expect(allTexts[0]?.at(-1)).toBe('peak −6 dBFS')
    expect(allTexts[1]).toContain('1k')
    expect(window.__usynScope?.peakHz).toBeGreaterThan(415)
  })

  it('freeze holds the frame last drawn and stops watching; unfreeze runs again', () => {
    const { slot, store, watch, view, texts } = setup('scope')
    store.set({ samples: sine(0.5), sampleRate: SR })
    runFrames()
    view.setFrozen(true)
    runFrames(10_100)
    expect(window.__usynScope?.frozen).toBe(true)
    expect(slot.dataset.frozen).toBe('true')
    expect(watch.mock.calls.at(-1)).toEqual([false])
    expect(texts.at(-1)).toBe('peak −6 dBFS')

    // A new frame, and the store emptied by the stopped watch: the picture stays.
    const frames = window.__usynScope?.frames
    store.set({ samples: sine(0.05), sampleRate: SR })
    store.set(null)
    runFrames(10_200)
    expect(window.__usynScope?.frames).toBe(frames)
    expect(slot.dataset.live).toBe('true')
    expect(texts.at(-1)).toBe('peak −6 dBFS')

    view.setFrozen(false)
    expect(watch.mock.calls.at(-1)).toEqual([true])
    store.set({ samples: sine(0.05), sampleRate: SR })
    runFrames(10_300)
    expect(texts.at(-1)).toBe('peak −26 dBFS')
  })

  it('a frozen view stays unwatched when the window comes back, and dispose unwatches once', () => {
    const { watch, view } = setup('scope', 'spectrum')
    view.setFrozen(true)
    visibility = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    visibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    expect(watch.mock.calls).toEqual([[true], [false]])
    view.dispose()
    expect(watch.mock.calls).toEqual([[true], [false]])
  })

  it('a locked trace says its cycles and pitch; a tone with no pitch, and the slot, keep the plain label', () => {
    const locked = setup('locked')
    locked.store.set({ samples: sine(0.5, 220), sampleRate: SR })
    runFrames()
    expect(locked.texts.at(-1)).toBe('peak −6 dBFS · 2 cycles · 220 Hz · A3 ±0 ct')
    expect(window.__usynScope?.lockHz).toBeCloseTo(220, 0)

    // Too low for two cycles: the fixed span, and no pitch claimed.
    locked.store.set({ samples: sine(0.5, 50), sampleRate: SR })
    runFrames(10_100)
    expect(locked.texts.at(-1)).toBe('peak −6 dBFS')
    expect(window.__usynScope?.lockHz).toBeNull()

    const slot = setup('scope')
    slot.store.set({ samples: sine(0.5, 220), sampleRate: SR })
    runFrames(10_200)
    expect(slot.texts.at(-1)).toBe('peak −6 dBFS')
    expect(window.__usynScope?.lockHz).toBeNull()
  })

  it('a small bare view: shown from its own size, no text, and its state away from the slot’s hook', () => {
    slotHeight = 28
    const slot = document.createElement('div')
    const canvas = document.createElement('canvas')
    slot.append(canvas)
    document.body.append(slot)
    let width = 160
    const rect = () => ({ width, height: slotHeight }) as DOMRect
    slot.getBoundingClientRect = rect
    canvas.getBoundingClientRect = rect
    const recording = recordingContext()
    canvas.getContext = (() => recording.context) as never
    const store = createStore<ScopeFrame | null>(null)
    const watch = vi.fn(async (_on: boolean) => {})
    const before = window.__usynScope
    let state: ScopeDebug | null = null
    createScopeView(
      slot,
      [{ canvas, mode: 'scope', lock: true }],
      { frames: store, watch },
      { minHeight: 20, minWidth: 72, bare: true, debug: (debug) => (state = debug) },
    )
    expect(window.__usynScope).toBe(before)
    expect(slot.dataset.shown).toBe('true')
    expect(watch.mock.calls).toEqual([[true]])
    store.set({ samples: sine(0.5, 220), sampleRate: SR })
    runFrames()
    expect((state as ScopeDebug | null)?.lockHz).toBeCloseTo(220, 0)
    expect(recording.texts).toEqual([])

    // A new pitch within the hold is drawn at the pitch measured before; after it, measured again.
    store.set({ samples: sine(0.5, 440), sampleRate: SR })
    runFrames(10_100)
    expect((state as ScopeDebug | null)?.lockHz).toBeCloseTo(220, 0)
    store.set({ samples: sine(0.5, 440), sampleRate: SR })
    runFrames(10_100 + BARE_PERIOD_HOLD_MS)
    expect((state as ScopeDebug | null)?.lockHz).toBeCloseTo(440, 0)

    // The header ran out of room: hidden, and nothing watched.
    width = 40
    for (const observer of observers) observer()
    runFrames(11_000)
    expect(slot.dataset.shown).toBe('false')
    expect(watch.mock.calls.at(-1)).toEqual([false])
  })

  it('the stereo picture says how alike the two sides are, and waits for them on a mono frame (#212)', () => {
    const slot = document.createElement('div')
    const canvas = document.createElement('canvas')
    slot.append(canvas)
    document.body.append(slot)
    const rect = () => ({ width: 400, height: slotHeight }) as DOMRect
    slot.getBoundingClientRect = rect
    canvas.getBoundingClientRect = rect
    const recording = recordingContext()
    canvas.getContext = (() => recording.context) as never
    const store = createStore<ScopeFrame | null>(null)
    const view = createScopeView(slot, [{ canvas, mode: 'scope' }], {
      frames: store,
      watch: async () => {},
    })
    view.setScreenMode(0, 'stereo')
    expect(window.__usynScope?.mode).toBe('stereo')
    const tone = sine(0.5).subarray(0, SCOPE_FRAMES / 2)
    store.set({ samples: tone, sampleRate: SR })
    runFrames()
    expect(recording.texts).toContain('waiting for the two sides')

    store.set({ samples: tone, left: tone, right: tone, sampleRate: SR })
    runFrames(10_100)
    expect(recording.texts.at(-1)).toBe('peak −6 dBFS · correlation +1.00')
    const flipped = tone.map((v) => -v)
    store.set({ samples: tone, left: tone, right: flipped, sampleRate: SR })
    runFrames(10_200)
    expect(recording.texts.at(-1)).toBe('peak −6 dBFS · correlation −1.00')
  })

  it('stereoCorrelation is +1 for one signal on both sides, about 0 for unrelated ones, null in silence', () => {
    const a = sine(0.5, 440)
    expect(stereoCorrelation(a, a)).toBeCloseTo(1, 6)
    expect(Math.abs(stereoCorrelation(a, sine(0.5, 997)) as number)).toBeLessThan(0.1)
    expect(stereoCorrelation(new Float32Array(64), new Float32Array(64))).toBeNull()
  })
})
