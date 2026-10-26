// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DeviceAction } from '../lib/audio-output.js'
import type { DeviceNotice as Notice } from '../usyn-client.js'
import { DeviceNotice } from './DeviceNotice.js'

/** The header's audio-output notice (#65), rendered into happy-dom. */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let onAction: ReturnType<typeof vi.fn<(action: DeviceAction) => void>>

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  onAction = vi.fn<(action: DeviceAction) => void>()
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function render(notice: Notice | null): HTMLElement | null {
  act(() => root.render(createElement(DeviceNotice, { notice, onAction })))
  return host.querySelector('.device-notice')
}

const buttons = () => [...host.querySelectorAll('button')]
const labels = () => buttons().map((button) => button.textContent)

const MISSING: Notice = {
  kind: 'missingAtBoot',
  device: 'Studio Display Speakers',
  reason: 'missing',
  fallback: 'MacBook Pro Speakers',
}

describe('DeviceNotice', () => {
  it('shows nothing while the output is fine', () => {
    expect(render(null)).toBeNull()
    expect(host.innerHTML).toBe('')
  })

  it('a pinned output missing at boot: its text, Use <default> this time and Change device…', () => {
    const notice = render(MISSING)
    expect(notice?.getAttribute('role')).toBe('status')
    expect(notice?.dataset.kind).toBe('missingAtBoot')
    expect(notice?.textContent).toContain("Studio Display Speakers isn't connected")
    expect(labels()).toEqual(['Use MacBook Pro Speakers this time', 'Change device…'])
  })

  it.each([
    [{ kind: 'disconnected', device: 'BlackHole 16ch' }, 'BlackHole 16ch disconnected', ['Reboot']],
    [{ kind: 'startFailed', device: null }, "Couldn't start the audio output", ['Reboot']],
    [{ kind: 'degraded', detail: 'mic' }, 'Audio input may use the microphone', ['Dismiss']],
  ] as const)('%o reads "%s" with %o', (notice, text, expected) => {
    expect(render(notice)?.textContent).toContain(text)
    expect(labels()).toEqual(expected)
  })

  it('each button runs its action and lets go of focus: the next keys play notes', () => {
    render(MISSING)
    const [useDefault, change] = buttons() as [HTMLButtonElement, HTMLButtonElement]
    useDefault.focus()
    act(() => useDefault.click())
    expect(onAction).toHaveBeenLastCalledWith('useDefault')
    expect(document.activeElement).not.toBe(useDefault)
    act(() => change.click())
    expect(onAction).toHaveBeenLastCalledWith('changeDevice')
  })

  it('never takes focus on its own: no autofocus, and appearing leaves focus where it was', () => {
    const outside = document.createElement('button')
    document.body.append(outside)
    outside.focus()
    render({ kind: 'disconnected', device: 'X' })
    expect(document.activeElement).toBe(outside)
    expect(host.querySelector('[autofocus]')).toBeNull()
    for (const button of buttons()) expect(button.type).toBe('button')
    outside.remove()
  })
})
