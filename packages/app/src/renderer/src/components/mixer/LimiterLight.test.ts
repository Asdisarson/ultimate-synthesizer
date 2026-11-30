// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mirror } from '../../state/app-stores.js'
import { LIMITER_TITLE, LimiterLight, LOUDEST_TITLE, LoudestMark } from './LimiterLight.js'

/** The limiter light and the clip finder (#183): read-only, from the meter frames. */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  mirror.meter.set(null)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() =>
    root.render(
      createElement('div', null, [
        createElement(LimiterLight, { key: 'light' }),
        createElement(LoudestMark, { key: 'fm', index: 1 }),
        createElement(LoudestMark, { key: 'wavetable', index: 2 }),
      ]),
    ),
  )
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  mirror.meter.set(null)
})

const light = () => host.querySelector('.limiter-light') as HTMLElement
const marks = () => [...host.querySelectorAll<HTMLElement>('.loudest-mark')]
const strip = (peak: number) => ({ peaks: [peak, peak], rms: [0, 0] })

describe('LimiterLight and LoudestMark (#183)', () => {
  it('with no frame (SC off) the light is off and no strip is marked; both say what they are', () => {
    expect(light().dataset.on).toBe('false')
    expect(light().getAttribute('aria-label')).toBe('Limiter idle')
    expect(light().title).toBe(LIMITER_TITLE)
    expect(light().title).toMatch(/approximate/)
    expect(marks().map((mark) => mark.dataset.on)).toEqual(['false', 'false'])
  })

  it('a quiet mix lights nothing', () => {
    act(() =>
      mirror.meter.set({
        peaks: [0.3, 0.3],
        rms: [0.1, 0.1],
        prePeaks: [0.3, 0.3],
        strips: [strip(0), strip(0.3), strip(0.1)],
      }),
    )
    expect(light().dataset.on).toBe('false')
    expect(marks().map((mark) => mark.dataset.on)).toEqual(['false', 'false'])
  })

  it('a peak over the ceiling before the limiter lights it and marks the loudest strip, saying it is approximate; it goes out with the next quiet frame', () => {
    act(() =>
      mirror.meter.set({
        peaks: [0.99, 0.99],
        rms: [0.5, 0.5],
        prePeaks: [1.8, 1.7],
        strips: [strip(0), strip(1.6), strip(0.2)],
      }),
    )
    expect(light().dataset.on).toBe('true')
    expect(light().getAttribute('aria-label')).toBe('Limiter working')
    const [fm, wavetable] = marks()
    expect(fm?.dataset.on).toBe('true')
    expect(fm?.title).toBe(LOUDEST_TITLE)
    expect(fm?.title).toMatch(/approximate/)
    expect(wavetable?.dataset.on).toBe('false')
    expect(wavetable?.title).toBe('')
    act(() => mirror.meter.set({ peaks: [0.2, 0.2], rms: [0.1, 0.1], prePeaks: [0.2, 0.2] }))
    expect(light().dataset.on).toBe('false')
    expect(marks().map((mark) => mark.dataset.on)).toEqual(['false', 'false'])
  })
})
