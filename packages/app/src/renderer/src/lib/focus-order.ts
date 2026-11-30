/**
 * Option+Tab focus traversal (#162). Plain Tab is the typing sustain pedal
 * outside a text field, so focus walks the controls on Option+Tab and
 * Option+Shift+Tab instead, in the order Tab used to take: positive tabindex
 * first, ascending, then tabindex 0 in document order, wrapping at either end.
 * Duck-typed, so it runs on DOM elements and on test stand-ins alike.
 */

/** Everything that can take focus from the keyboard; `tabOrder` drops what can't right now. */
export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button',
  'input',
  'select',
  'textarea',
  'iframe',
  'summary',
  'audio[controls]',
  'video[controls]',
  '[tabindex]',
  '[contenteditable]:not([contenteditable="false"])',
].join(', ')

/** The element fields the order reads. */
export interface FocusableLike {
  readonly tabIndex: number
  readonly disabled?: boolean
  closest?(selector: string): unknown
  checkVisibility?(options?: { readonly visibilityProperty?: boolean }): boolean
  getClientRects?(): { readonly length: number }
  focus?(): void
}

function isVisible(element: FocusableLike): boolean {
  // visibility: hidden counts too: Tab skipped those.
  if (typeof element.checkVisibility === 'function') {
    return element.checkVisibility({ visibilityProperty: true })
  }
  // No box at all: display none, or never laid out.
  return (element.getClientRects?.().length ?? 0) > 0
}

/** Whether Tab would stop on `element` now. */
function isTabStop(element: FocusableLike): boolean {
  if (!(element.tabIndex >= 0)) return false
  if (element.disabled === true) return false
  // The closed Code drawer and the panel under the open drawer are inert.
  if (element.closest?.('[inert]')) return false
  if (element.closest?.('fieldset:disabled')) return false
  return isVisible(element)
}

/** The tab stops among `elements` (in document order), in the order Tab visits them. */
export function tabOrder<T extends FocusableLike>(elements: Iterable<T>): T[] {
  const stops = [...elements].filter(isTabStop)
  const positive = stops.filter((element) => element.tabIndex > 0)
  // Array sort is stable: equal tabindexes keep document order.
  positive.sort((a, b) => a.tabIndex - b.tabIndex)
  return [...positive, ...stops.filter((element) => element.tabIndex === 0)]
}

/** The part of a DOM node a starting point needs: where it sits, and whether it still does. */
interface PlacedLike {
  readonly isConnected?: boolean
  compareDocumentPosition(other: unknown): number
}

/** `Node.DOCUMENT_POSITION_PRECEDING` / `_FOLLOWING`, spelled out: Node has no DOM. */
const PRECEDING = 2
const FOLLOWING = 4

function isPlaced(from: unknown): from is PlacedLike {
  if (typeof from !== 'object' || from === null) return false
  const node = from as Partial<PlacedLike>
  return typeof node.compareDocumentPosition === 'function' && node.isConnected !== false
}

/**
 * The stop after `current` (before it when `backward`), wrapping. From outside
 * the order (the page itself, a tabindex -1 element) it goes on from `from`,
 * where focus last was — the element that last lost focus or was last pressed
 * (a select that let go of focus on change, a button that went disabled):
 * the first stop after it in document order, or backward the last before it,
 * as Chromium's own Tab did. With no `from` still in the document it starts at
 * the first, or backward the last.
 */
export function nextInOrder<T>(
  order: readonly T[],
  current: unknown,
  backward: boolean,
  from?: unknown,
): T | null {
  if (order.length === 0) return null
  const at = order.indexOf(current as T)
  if (at === -1) {
    if (isPlaced(from)) {
      const side = backward ? PRECEDING : FOLLOWING
      const beside = order.filter((stop) => (from.compareDocumentPosition(stop) & side) !== 0)
      const found = backward ? beside.at(-1) : beside[0]
      if (found !== undefined) return found
    }
    return (backward ? order.at(-1) : order[0]) ?? null
  }
  const step = backward ? -1 : 1
  return order[(at + step + order.length) % order.length] ?? null
}

/** The part of a Document `moveFocus` uses. */
export interface FocusRoot {
  readonly activeElement: unknown
  readonly body?: unknown
  querySelectorAll(selector: string): Iterable<FocusableLike>
}

/**
 * Focus the next control of `root` (the previous when `backward`); returns it,
 * or null for none. `from` is where to go on from when focus is on no control
 * (see `nextInOrder`). Focus still on an element that is no stop (a button
 * that went disabled, a tabindex -1 element) goes on from that element
 * instead; focus on the page body (or nowhere) goes on from `from`.
 */
export function moveFocus(
  root: FocusRoot,
  backward: boolean,
  from?: unknown,
): FocusableLike | null {
  const active = root.activeElement
  const onPage = active === null || active === undefined || active === root.body
  const start = !onPage && isPlaced(active) ? active : from
  const next = nextInOrder(
    tabOrder(root.querySelectorAll(FOCUSABLE_SELECTOR)),
    active,
    backward,
    start,
  )
  next?.focus?.()
  return next
}
