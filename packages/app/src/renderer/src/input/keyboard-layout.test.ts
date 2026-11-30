import { describe, expect, it } from 'vitest'
import { LAYOUT_CODES, readLayout } from './keyboard-layout.js'

/** A stand-in `navigator.keyboard`: getLayoutMap resolves to a map-like of every code. */
function keyboard(entries: Record<string, string>) {
  return { getLayoutMap: async () => new Map(Object.entries(entries)) }
}

describe('readLayout', () => {
  it('keeps what the layout types for each key musical typing reads, and nothing else', async () => {
    const layout = await readLayout(keyboard({ KeyA: 'q', Semicolon: 'm', KeyZ: 'w', Digit1: '&' }))
    expect(layout).toEqual({ KeyA: 'q', Semicolon: 'm', KeyZ: 'w' })
  })

  it('reads the Hold and tap tempo keys too, so the Hold tag names what the user’s own keys type (#165)', async () => {
    const layout = await readLayout(keyboard({ Backslash: '+', Backquote: '°' }))
    expect(layout).toEqual({ Backslash: '+', Backquote: '°' })
  })

  it('reads the 23 keys some layout plays, Z / X, C / V, backslash and backquote (#166)', () => {
    expect(LAYOUT_CODES).toHaveLength(29)
    expect(new Set(LAYOUT_CODES).size).toBe(29)
    for (const code of ['KeyQ', 'KeyR', 'KeyI', 'Quote', 'BracketLeft', 'BracketRight']) {
      expect(LAYOUT_CODES).toContain(code)
    }
    expect(LAYOUT_CODES).toContain('Backslash')
    expect(LAYOUT_CODES).toContain('Backquote')
    expect(LAYOUT_CODES).toContain('Semicolon')
    expect(LAYOUT_CODES).toContain('KeyZ')
    expect(LAYOUT_CODES).toContain('KeyX')
    expect(LAYOUT_CODES).toContain('KeyC')
    expect(LAYOUT_CODES).toContain('KeyV')
  })

  it('is null without the Keyboard API, or when it refuses (the strip shows US labels)', async () => {
    expect(await readLayout(undefined)).toBeNull()
    expect(await readLayout({})).toBeNull()
    expect(
      await readLayout({
        getLayoutMap: async () => {
          throw new DOMException('not allowed', 'SecurityError')
        },
      }),
    ).toBeNull()
    expect(
      await readLayout({
        getLayoutMap: () => {
          throw new Error('sync throw')
        },
      }),
    ).toBeNull()
  })
})
