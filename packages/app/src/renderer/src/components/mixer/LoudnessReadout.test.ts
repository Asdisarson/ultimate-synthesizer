// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mirror } from '../../state/app-stores.js'
import { LOUDNESS_TITLE, LoudnessReadout } from './LoudnessReadout.js'

/** The loudness readout (#184): two figures from the meter frames, re-rendering nothing around it. */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let parentRenders = 0

function Parent() {
  parentRenders++
  return createElement('div', null, createElement(LoudnessReadout))
}

const frame = (momentary: number, shortTerm: number) => ({
  peaks: [0.1, 0.1],
  rms: [0.05, 0.05],
  loudness: { momentary, shortTerm },
})
const figure = (name: string) => host.querySelector(`[data-figure="${name}"]`)?.textContent ?? null
const renders = () =>
  (window as unknown as { __usynRenders?: Record<string, number> }).__usynRenders?.loudness ?? 0

beforeEach(() => {
  mirror.meter.set(null)
  parentRenders = 0
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => root.render(createElement(Parent)))
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  mirror.meter.set(null)
})

describe('LoudnessReadout (#184)', () => {
  it('with no frame (SC off) both figures are a dash, and the unit and what M and S mean are said', () => {
    expect(figure('momentary')).toBe('M–')
    expect(figure('short-term')).toBe('S–')
    expect(host.querySelector('.loudness-unit')?.textContent).toBe('LUFS')
    expect(host.querySelector('.loudness')?.getAttribute('title')).toBe(LOUDNESS_TITLE)
    expect(LOUDNESS_TITLE).toMatch(/400 ms/)
    expect(LOUDNESS_TITLE).toMatch(/3 s/)
    // Each figure has a spoken name; a dash is said as none.
    expect(host.querySelector('[data-figure="momentary"]')?.getAttribute('aria-label')).toBe(
      'Momentary none',
    )
  })

  it("shows the frame's figures, one decimal each; silence is a dash", () => {
    act(() => mirror.meter.set(frame(-9.28, -14.04)))
    expect(figure('momentary')).toBe('M−9.3')
    expect(figure('short-term')).toBe('S−14.0')
    expect(host.querySelector('[data-figure="short-term"]')?.getAttribute('aria-label')).toBe(
      'Short-term −14.0 LUFS',
    )
    act(() => mirror.meter.set(frame(-100.691, -100.691)))
    expect(figure('momentary')).toBe('M–')
  })

  it('a frame re-renders the readout only when a shown decimal changed, and never its parent', () => {
    act(() => mirror.meter.set(frame(-9.28, -14.04)))
    const before = renders()
    expect(parentRenders).toBe(1)
    // The same to one decimal: nothing renders.
    act(() => mirror.meter.set(frame(-9.31, -14.01)))
    expect(renders()).toBe(before)
    act(() => mirror.meter.set(frame(-12, -14.01)))
    expect(renders()).toBe(before + 1)
    expect(parentRenders).toBe(1)
  })
})
