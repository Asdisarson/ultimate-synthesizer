import { describe, expect, it } from 'vitest'
import { FOCUSABLE_SELECTOR, moveFocus, nextInOrder, tabOrder } from './focus-order.js'

/**
 * Node has no DOM: an element is a duck-typed stand-in with the fields the
 * helper reads (tabIndex, disabled, visibility, an inert or disabled ancestor).
 */
interface Stub {
  readonly name: string
  readonly tabIndex: number
  readonly disabled?: boolean
  checkVisibility(): boolean
  closest(selector: string): unknown
  focus(): void
}

function stub(
  name: string,
  opts: {
    tabIndex?: number
    disabled?: boolean
    hidden?: boolean
    inert?: boolean
    inDisabledFieldset?: boolean
  } = {},
  focused: string[] = [],
): Stub {
  return {
    name,
    tabIndex: opts.tabIndex ?? 0,
    disabled: opts.disabled,
    checkVisibility: () => !opts.hidden,
    closest: (selector) => {
      if (selector === '[inert]' && opts.inert) return {}
      if (selector === 'fieldset:disabled' && opts.inDisabledFieldset) return {}
      return null
    },
    focus: () => focused.push(name),
  }
}

const names = (items: readonly Stub[]) => items.map((item) => item.name)

describe('tabOrder: the elements Tab used to visit, in its order', () => {
  it('keeps document order for tabindex 0', () => {
    const order = tabOrder([stub('a'), stub('b'), stub('c')])
    expect(names(order)).toStrictEqual(['a', 'b', 'c'])
  })

  it('puts positive tabindex first, ascending, ties in document order', () => {
    const order = tabOrder([
      stub('zero'),
      stub('two', { tabIndex: 2 }),
      stub('one-a', { tabIndex: 1 }),
      stub('one-b', { tabIndex: 1 }),
    ])
    expect(names(order)).toStrictEqual(['one-a', 'one-b', 'two', 'zero'])
  })

  it.each([
    ['tabindex -1', { tabIndex: -1 }],
    ['disabled', { disabled: true }],
    ['hidden (no box, display none or visibility hidden)', { hidden: true }],
    ['inside an inert subtree (the closed Code drawer)', { inert: true }],
    ['inside a disabled fieldset', { inDisabledFieldset: true }],
  ])('skips an element that is %s', (_name, opts) => {
    expect(names(tabOrder([stub('a'), stub('skip', opts), stub('b')]))).toStrictEqual(['a', 'b'])
  })

  it('falls back to the client rects when checkVisibility is missing', () => {
    const boxless = { tabIndex: 0, getClientRects: () => ({ length: 0 }) }
    const boxed = { tabIndex: 0, getClientRects: () => ({ length: 1 }) }
    expect(tabOrder([boxless, boxed])).toStrictEqual([boxed])
  })
})

describe('nextInOrder: one step, wrapping at either end', () => {
  const order = ['a', 'b', 'c'] as const

  it('steps forward and back', () => {
    expect(nextInOrder(order, 'a', false)).toBe('b')
    expect(nextInOrder(order, 'b', true)).toBe('a')
  })

  it('wraps past the last forward and past the first backward', () => {
    expect(nextInOrder(order, 'c', false)).toBe('a')
    expect(nextInOrder(order, 'a', true)).toBe('c')
  })

  it('from outside the order (the page itself) goes to the first, or backward the last', () => {
    expect(nextInOrder(order, null, false)).toBe('a')
    expect(nextInOrder(order, 'body', true)).toBe('c')
  })

  it('an empty order has nowhere to go', () => {
    expect(nextInOrder([], 'a', false)).toBeNull()
  })

  it('a single element stays put', () => {
    expect(nextInOrder(['a'], 'a', false)).toBe('a')
    expect(nextInOrder(['a'], 'a', true)).toBe('a')
  })
})

/**
 * A node at a place in the document: `compareDocumentPosition` answers by
 * index, as the DOM's FOLLOWING (4) and PRECEDING (2) bits do.
 */
interface Placed {
  readonly name: string
  readonly at: number
  isConnected: boolean
  compareDocumentPosition(other: unknown): number
}

function placed(name: string, at: number): Placed {
  return {
    name,
    at,
    isConnected: true,
    compareDocumentPosition(other) {
      const there = (other as Placed).at
      if (there > at) return 4
      if (there < at) return 2
      return 0
    },
  }
}

describe('nextInOrder from a starting point: focus is outside the order', () => {
  // a(0) b(2) c(4); the starting point sits between them.
  const a = placed('a', 0)
  const b = placed('b', 2)
  const c = placed('c', 4)
  const order = [a, b, c]

  it('forward goes to the first stop after the starting point in document order', () => {
    // A select between a and b blurred itself on change: focus dropped to the page.
    expect(nextInOrder(order, 'body', false, placed('select', 1))).toBe(b)
    expect(nextInOrder(order, 'body', false, placed('gap', 3))).toBe(c)
  })

  it('backward goes to the last stop before the starting point', () => {
    expect(nextInOrder(order, 'body', true, placed('select', 1))).toBe(a)
    expect(nextInOrder(order, 'body', true, placed('gap', 3))).toBe(b)
  })

  it('a starting point that is itself a stop steps past it, as from that stop', () => {
    expect(nextInOrder(order, 'body', false, b)).toBe(c)
    expect(nextInOrder(order, 'body', true, b)).toBe(a)
  })

  it('past the last stop forward wraps to the first, before the first backward to the last', () => {
    expect(nextInOrder(order, 'body', false, placed('end', 9))).toBe(a)
    expect(nextInOrder(order, 'body', true, placed('start', -1))).toBe(c)
  })

  it('a starting point no longer in the document falls back to the first, or backward the last', () => {
    const gone = placed('gone', 1)
    gone.isConnected = false
    expect(nextInOrder(order, 'body', false, gone)).toBe(a)
    expect(nextInOrder(order, 'body', true, gone)).toBe(c)
  })

  it('a starting point that is not a node falls back too', () => {
    expect(nextInOrder(order, 'body', false, {})).toBe(a)
    expect(nextInOrder(order, 'body', true, null)).toBe(c)
  })

  it('focus on a stop ignores the starting point', () => {
    expect(nextInOrder(order, a, false, placed('gap', 3))).toBe(b)
  })
})

describe('moveFocus: focuses the next control of a root', () => {
  function root(stubs: Stub[], activeName: string | null) {
    const selectors: string[] = []
    return {
      selectors,
      activeElement: stubs.find((item) => item.name === activeName) ?? null,
      querySelectorAll(selector: string) {
        selectors.push(selector)
        return stubs
      },
    }
  }

  it('queries the focusable selector and focuses the next one, skipping a disabled control', () => {
    const focused: string[] = []
    const stubs = [
      stub('a', {}, focused),
      stub('b', { disabled: true }, focused),
      stub('c', {}, focused),
    ]
    const doc = root(stubs, 'a')
    const moved = moveFocus(doc, false)
    expect(doc.selectors).toStrictEqual([FOCUSABLE_SELECTOR])
    expect(focused).toStrictEqual(['c'])
    expect(moved).toBe(stubs[2])
  })

  it('Option+Shift+Tab from the first wraps to the last', () => {
    const focused: string[] = []
    const stubs = [stub('a', {}, focused), stub('b', {}, focused)]
    moveFocus(root(stubs, 'a'), true)
    expect(focused).toStrictEqual(['b'])
  })

  it('with focus on the page, goes on from the starting point it is given', () => {
    const focused: string[] = []
    const stubs = ['a', 'b', 'c'].map((name, at) => ({
      ...stub(name, {}, focused),
      ...placed(name, at * 2),
    }))
    moveFocus(root(stubs, null), false, placed('select', 3))
    expect(focused).toStrictEqual(['c'])
  })

  it('focus still on a control that went disabled: goes on from it, not from an older starting point', () => {
    const focused: string[] = []
    const [a, gone, c] = [
      { ...stub('a', {}, focused), ...placed('a', 0) },
      { ...stub('gone', { disabled: true }, focused), ...placed('gone', 2) },
      { ...stub('c', {}, focused), ...placed('c', 4) },
    ]
    const doc = { ...root([a, gone, c], 'gone'), body: {} }
    moveFocus(doc, false, placed('older', -1))
    moveFocus(doc, true, placed('older', 9))
    expect(focused).toStrictEqual(['c', 'a'])
  })

  it('focus on the page body: the starting point given wins', () => {
    const focused: string[] = []
    const stubs = ['a', 'b', 'c'].map((name, at) => ({
      ...stub(name, {}, focused),
      ...placed(name, at * 2),
    }))
    const body = placed('body', -1)
    const doc = { ...root(stubs, null), activeElement: body, body }
    moveFocus(doc, false, placed('select', 3))
    expect(focused).toStrictEqual(['c'])
  })

  it('does nothing with no control to go to', () => {
    expect(moveFocus(root([], null), false)).toBeNull()
  })
})
