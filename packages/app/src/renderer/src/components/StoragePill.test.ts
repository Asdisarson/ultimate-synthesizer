// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { StorageNotice } from '../usyn-client.js'
import { StoragePill } from './StoragePill.js'

/** The header's storage notice (#41), rendered into happy-dom. */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function render(storage: StorageNotice | null): HTMLElement | null {
  act(() => root.render(createElement(StoragePill, { storage })))
  return host.querySelector('.storage-pill')
}

describe('StoragePill', () => {
  it('shows nothing while saving works', () => {
    expect(render(null)).toBeNull()
    expect(host.innerHTML).toBe('')
  })

  it.each([
    ['memory', 'Not saving'],
    ['readOnly', 'Read-only'],
    ['setAside', 'File set aside'],
    ['unsaved', 'Not saved'],
  ] as const)(
    'a %s store reads "%s", with the reason in its tooltip and for screen readers',
    (kind, label) => {
      const detail = 'In /x, the presets file could not be read (EACCES)'
      const pill = render({ kind, detail })
      expect(pill?.getAttribute('role')).toBe('status')
      expect(pill?.dataset.kind).toBe(kind)
      expect(pill?.getAttribute('title')).toBe(detail)
      expect(pill?.textContent).toBe(`${label}: ${detail}`)
    },
  )

  it('never takes focus: no control inside, no tabindex — musical typing keeps the keys', () => {
    const pill = render({ kind: 'memory', detail: 'why' }) as HTMLElement
    expect(pill.querySelector('button, input, select, a, [tabindex]')).toBeNull()
    expect(pill.hasAttribute('tabindex')).toBe(false)
    expect(pill.tagName).toBe('SPAN')
  })
})
