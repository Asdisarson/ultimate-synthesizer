// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SurfaceNotice as Notice, SurfaceRequest } from '../../../shared/ipc-contract.js'
import { surfaceNoticePlace } from '../state/surface-status.js'
import { SurfaceNotice } from './SurfaceNotice.js'

/** The header's iPad notice (#111), rendered into happy-dom. */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let onRequest: ReturnType<typeof vi.fn<(request: SurfaceRequest) => void>>

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  onRequest = vi.fn<(request: SurfaceRequest) => void>()
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

/** Rendered in the place the notice belongs to, as the app does (`place` to try the other). */
function render(notice: Notice | null, place?: 'header' | 'rail'): HTMLElement | null {
  const at = place ?? (notice ? surfaceNoticePlace(notice) : 'header')
  act(() => root.render(createElement(SurfaceNotice, { notice, place: at, onRequest })))
  return host.querySelector('.surface-notice')
}

const buttons = () => [...host.querySelectorAll('button')]
const labels = () => buttons().map((button) => button.textContent)
const button = (label: string) => buttons().find((b) => b.textContent === label) as HTMLElement
const checkbox = () => host.querySelector('input[type="checkbox"]') as HTMLInputElement | null

describe('SurfaceNotice', () => {
  it('a notice that waits for an answer shows under the header only', () => {
    for (const notice of [
      { kind: 'ask', ipad: 'X' },
      { kind: 'pairing', code: '1234' },
      { kind: 'failed', reason: 'x' },
    ] as Notice[]) {
      expect(render(notice, 'header')?.dataset.place).toBe('header')
      expect(render(notice, 'rail')).toBeNull()
    }
  })

  it('a notice that only says how things stand shows in the rail only, covering no control', () => {
    for (const notice of [
      { kind: 'linking', ipad: 'X' },
      { kind: 'ready', ipad: 'X', url: null },
      { kind: 'connected', ipad: 'X' },
    ] as Notice[]) {
      expect(render(notice, 'rail')?.dataset.place).toBe('rail')
      expect(render(notice, 'header')).toBeNull()
    }
  })

  it('shows nothing with no iPad', () => {
    expect(render(null)).toBeNull()
    expect(host.innerHTML).toBe('')
  })

  it('ask: the sentence, an unchecked Always box, Yes and Not now; announced politely', () => {
    const notice = render({ kind: 'ask', ipad: 'Test iPad' })
    expect(notice?.getAttribute('role')).toBe('status')
    expect(notice?.getAttribute('aria-live')).toBe('polite')
    expect(notice?.textContent).toContain('iPad connected. Use it to control the instrument?')
    expect(checkbox()?.checked).toBe(false)
    expect(notice?.textContent).toContain('Always for this iPad')
    expect(labels()).toEqual(['Yes', 'Not now'])
  })

  it('Yes sends the checkbox as it stands; Not now sends no', () => {
    render({ kind: 'ask', ipad: 'X' })
    act(() => button('Yes').click())
    expect(onRequest).toHaveBeenLastCalledWith({ action: 'yes', always: false })
    act(() => checkbox()?.click())
    expect(checkbox()?.checked).toBe(true)
    act(() => button('Yes').click())
    expect(onRequest).toHaveBeenLastCalledWith({ action: 'yes', always: true })
    act(() => button('Not now').click())
    expect(onRequest).toHaveBeenLastCalledWith({ action: 'no' })
  })

  it('the checkbox is unchecked again when the question comes back', () => {
    render({ kind: 'ask', ipad: 'X' })
    act(() => checkbox()?.click())
    render({ kind: 'linking', ipad: 'X' })
    expect(checkbox()).toBeNull()
    render({ kind: 'ask', ipad: 'X' })
    expect(checkbox()?.checked).toBe(false)
  })

  it('linking: the wait and no buttons', () => {
    const notice = render({ kind: 'linking', ipad: 'X' })
    expect(notice?.textContent).toBe('Getting the link ready…')
    expect(buttons()).toEqual([])
  })

  it('ready: the address as selectable text, and Stop', () => {
    const notice = render({ kind: 'ready', ipad: 'X', url: 'http://127.0.0.1:50123/' })
    expect(notice?.textContent).toContain('Ready. Open the bookmark on the iPad.')
    expect(notice?.textContent).toContain(
      'First time: open http://127.0.0.1:50123/ in Safari on the iPad and bookmark it.',
    )
    expect(host.querySelector('.surface-notice-url')?.textContent).toBe('http://127.0.0.1:50123/')
    expect(labels()).toEqual(['Stop'])
    act(() => button('Stop').click())
    expect(onRequest).toHaveBeenLastCalledWith({ action: 'off' })
  })

  it('pairing: the code large, the warning, and the two answers', () => {
    const notice = render({ kind: 'pairing', ipad: 'X', code: '4821' })
    expect(notice?.textContent).toContain('The iPad shows a code. Is it 4821?')
    expect(host.querySelector('.surface-notice-code')?.textContent).toBe('4821')
    expect(notice?.textContent).toContain(
      "Only click They match if the iPad's screen shows this code.",
    )
    act(() => button('They match').click())
    expect(onRequest).toHaveBeenLastCalledWith({ action: 'approve', code: '4821' })
    act(() => button("They don't").click())
    expect(onRequest).toHaveBeenLastCalledWith({ action: 'deny', code: '4821' })
  })

  it('connected and failed', () => {
    expect(render({ kind: 'connected', ipad: 'X' })?.textContent).toContain('iPad in use')
    expect(labels()).toEqual(['Stop'])
    const failed = render({ kind: 'failed', ipad: 'X', reason: 'port taken' })
    expect(failed?.textContent).toContain('The iPad link could not start: port taken')
    act(() => button('Try again').click())
    expect(onRequest).toHaveBeenLastCalledWith({ action: 'yes', always: false })
    act(() => button('Dismiss').click())
    expect(onRequest).toHaveBeenLastCalledWith({ action: 'no' })
  })

  it('never takes focus: not on appearing, and a used control lets go', () => {
    const outside = document.createElement('button')
    document.body.append(outside)
    outside.focus()
    render({ kind: 'ask', ipad: 'X' })
    expect(document.activeElement).toBe(outside)
    expect(host.querySelector('[autofocus]')).toBeNull()
    for (const b of buttons()) expect(b.type).toBe('button')
    const box = checkbox() as HTMLInputElement
    box.focus()
    act(() => box.click())
    expect(document.activeElement).not.toBe(box)
    const yes = button('Yes')
    yes.focus()
    act(() => yes.click())
    expect(document.activeElement).not.toBe(yes)
    outside.remove()
  })
})
