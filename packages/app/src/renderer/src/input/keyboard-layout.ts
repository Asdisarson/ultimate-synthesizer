/**
 * The computer keyboard's layout, for the keyboard strip's labels (#28).
 * Musical typing plays by `KeyboardEvent.code` — physical positions — so on an
 * AZERTY keyboard the key that plays C is the one typing Q. The strip labels
 * each key with what the user's layout types there, read from
 * `navigator.keyboard.getLayoutMap()`. That API can be missing or refuse
 * (it is async and may reject); then the strip shows the US labels.
 */
import { ALL_TYPING_KEYS } from './qwerty.js'

/**
 * The codes the strip labels: every key some typing layout plays (#166), then Z / X
 * (octave), C / V (velocity, #163), and backslash / backquote (Hold and tap tempo, #165:
 * the Hold tag's tooltip).
 */
export const LAYOUT_CODES: readonly string[] = [
  ...ALL_TYPING_KEYS.map(({ code }) => code),
  'KeyZ',
  'KeyX',
  'KeyC',
  'KeyV',
  'Backslash',
  'Backquote',
]

/** What the layout types for each code in LAYOUT_CODES — a plain object, so it shares by value. */
export type KeyboardLayout = Readonly<Record<string, string>>

/** The slice of `navigator.keyboard` read here. */
interface KeyboardLike {
  getLayoutMap?: () => Promise<{ get(code: string): string | undefined }>
}

/** The layout for LAYOUT_CODES, or null when the Keyboard API is missing or refuses. */
export async function readLayout(keyboard: unknown): Promise<KeyboardLayout | null> {
  const api = keyboard as KeyboardLike | undefined
  if (typeof api?.getLayoutMap !== 'function') return null
  try {
    const map = await api.getLayoutMap()
    const layout: Record<string, string> = {}
    for (const code of LAYOUT_CODES) {
      const value = map.get(code)
      if (typeof value === 'string') layout[code] = value
    }
    return layout
  } catch {
    return null
  }
}
