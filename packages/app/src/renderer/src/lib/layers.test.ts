import { describe, expect, it, vi } from 'vitest'
import { createLayerStack } from './layers.js'

describe('createLayerStack', () => {
  it('dismisses only the topmost open layer per Escape', () => {
    const stack = createLayerStack()
    const drawer = vi.fn()
    const popover = vi.fn()
    stack.push(drawer)
    stack.push(popover)

    expect(stack.dismissTop()).toBe(true)
    expect(popover).toHaveBeenCalledTimes(1)
    expect(drawer).not.toHaveBeenCalled()
  })

  it('leaves the stack to its owners: a layer stays until it pops itself', () => {
    const stack = createLayerStack()
    const drawer = vi.fn()
    const popover = vi.fn()
    stack.push(drawer)
    const popPopover = stack.push(popover)

    stack.dismissTop()
    popPopover() // the popover closed → its owner unregisters it
    stack.dismissTop()
    expect(drawer).toHaveBeenCalledTimes(1)
    expect(popover).toHaveBeenCalledTimes(1)
  })

  it('pops a layer from the middle without disturbing the others', () => {
    const stack = createLayerStack()
    const a = vi.fn()
    const b = vi.fn()
    const c = vi.fn()
    stack.push(a)
    const popB = stack.push(b)
    stack.push(c)
    popB()
    stack.dismissTop()
    expect(c).toHaveBeenCalledTimes(1)
    expect(b).not.toHaveBeenCalled()
    expect(stack.size()).toBe(2)
  })

  it('pops are idempotent, and the same callback can be open twice', () => {
    const stack = createLayerStack()
    const same = vi.fn()
    const first = stack.push(same)
    const second = stack.push(same)
    first()
    first()
    expect(stack.size()).toBe(1)
    second()
    expect(stack.size()).toBe(0)
  })

  it('reports false when nothing is open', () => {
    expect(createLayerStack().dismissTop()).toBe(false)
  })
})
