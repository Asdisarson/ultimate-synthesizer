/** The slice of Electron's WebContents the hardening touches — tests drive a fake through it. */
export interface HardenableContents {
  getURL(): string
  on(
    event: 'will-navigate',
    listener: (details: { readonly url: string; preventDefault(): void }) => void,
  ): unknown
  setWindowOpenHandler(handler: (details: { readonly url: string }) => { action: 'deny' }): void
}

/**
 * Keep every web contents on the app's own page. The renderer can reach
 * `sc:eval` — i.e. run arbitrary SuperCollider code — so it must never become
 * some other page: a stray file drop (Chromium navigates to the dropped file),
 * a link, or a `location` change is cancelled, and `window.open` is denied.
 * Reloading the current page stays allowed (the dev server's full reload).
 */
export function hardenWebContents(contents: HardenableContents): void {
  contents.on('will-navigate', (details) => {
    if (details.url !== contents.getURL()) details.preventDefault()
  })
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
}
