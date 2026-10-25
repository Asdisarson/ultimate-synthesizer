import { describe, expect, it } from 'vitest'
import { type HardenableContents, hardenWebContents } from './window-hardening.js'

const APP_PAGE = 'file:///Applications/ultimate-synthesizer.app/out/renderer/index.html'

type NavigateListener = Parameters<HardenableContents['on']>[1]
type OpenHandler = Parameters<HardenableContents['setWindowOpenHandler']>[0]

/** Stands in for Electron's WebContents: dispatches will-navigate like Electron does. */
class FakeContents implements HardenableContents {
  #navigateListeners: NavigateListener[] = []
  openHandler: OpenHandler | null = null

  constructor(readonly url: string) {}

  getURL(): string {
    return this.url
  }

  on(event: 'will-navigate', listener: NavigateListener): this {
    if (event === 'will-navigate') this.#navigateListeners.push(listener)
    return this
  }

  setWindowOpenHandler(handler: OpenHandler): void {
    this.openHandler = handler
  }

  /** Returns whether the navigation went ahead. */
  navigate(url: string): boolean {
    let prevented = false
    const details = {
      url,
      preventDefault: () => {
        prevented = true
      },
    }
    for (const listener of this.#navigateListeners) listener(details)
    return !prevented
  }
}

describe('hardenWebContents', () => {
  it.each([
    ['a remote page', 'https://example.com/'],
    ['a dropped file', 'file:///Users/me/Desktop/sample.wav'],
    ['another local page', 'file:///etc/hosts'],
  ])('cancels a navigation to %s', (_label, url) => {
    const contents = new FakeContents(APP_PAGE)
    hardenWebContents(contents)

    expect(contents.navigate(url)).toBe(false)
  })

  it('lets the page reload itself (a dev-server full reload)', () => {
    const contents = new FakeContents('http://localhost:5173/')
    hardenWebContents(contents)

    expect(contents.navigate('http://localhost:5173/')).toBe(true)
  })

  it('denies every window.open', () => {
    const contents = new FakeContents(APP_PAGE)
    hardenWebContents(contents)

    expect(contents.openHandler?.({ url: 'https://example.com/' })).toEqual({ action: 'deny' })
    expect(contents.openHandler?.({ url: APP_PAGE })).toEqual({ action: 'deny' })
  })
})
