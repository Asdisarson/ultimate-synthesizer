// @vitest-environment happy-dom
import { defaultInsertParams, type Insert, type InsertType } from '@usyn/sc-core/engines'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { INSERT_SHORT } from '../../lib/mixer-params.js'
import { SlotChip } from './SlotChip.js'

/** One insert slot as a chip (#96), rendered into happy-dom. */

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

function render(insert: Insert | null, { slot = 0, open = false, onToggle = () => {} } = {}) {
  act(() => {
    root.render(createElement(SlotChip, { slot, insert, open, onToggle }))
  })
}

/** An insert at its defaults. */
const newInsert = (type: InsertType): Insert => ({
  type,
  bypass: false,
  params: defaultInsertParams(type),
})

const chip = () => host.querySelector('button') as HTMLButtonElement

describe('SlotChip', () => {
  it('an empty slot reads "+ Slot N" (1-based), flagged empty, with no dot', () => {
    render(null, { slot: 2 })
    expect(chip().textContent).toBe('+Slot 3')
    expect(host.querySelector('.slot-plus')?.textContent).toBe('+')
    expect(host.querySelector('.slot-dot')).toBeNull()
    expect(chip().dataset.empty).toBe('true')
    expect(chip().dataset.slot).toBe('2')
    expect(chip().title).toBe('Slot 3 is empty: add an effect')
  })

  it('a filled slot shows the effect’s short name and a dot, not flagged empty or bypassed', () => {
    render(newInsert('compressor'))
    expect(chip().textContent).toBe(INSERT_SHORT.compressor)
    expect(host.querySelector('.slot-dot')).not.toBeNull()
    expect(host.querySelector('.slot-plus')).toBeNull()
    expect(chip().dataset.empty).toBeUndefined()
    expect(chip().dataset.bypass).toBeUndefined()
    expect(chip().title).toBe('Compressor in slot 1')
  })

  it('a bypassed insert is flagged bypass and says so in its title', () => {
    render({ ...newInsert('chorus'), bypass: true }, { slot: 1 })
    expect(chip().dataset.bypass).toBe('true')
    expect(chip().title).toBe('Chorus (bypassed) in slot 2')
    expect(chip().textContent).toBe(INSERT_SHORT.chorus)
  })

  it('aria-expanded follows `open`', () => {
    render(null, { open: false })
    expect(chip().getAttribute('aria-expanded')).toBe('false')
    render(null, { open: true })
    expect(chip().getAttribute('aria-expanded')).toBe('true')
  })

  it('a click calls onToggle once', () => {
    const onToggle = vi.fn()
    render(newInsert('drive'), { onToggle })
    act(() => chip().click())
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it('is a plain button: type=button, no tabIndex override', () => {
    render(null)
    expect(chip().tagName).toBe('BUTTON')
    expect(chip().type).toBe('button')
    expect(chip().hasAttribute('tabindex')).toBe(false)
  })
})
