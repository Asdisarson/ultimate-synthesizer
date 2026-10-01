/**
 * A file dropped anywhere outside a drop zone must not reach Chromium's
 * default, which navigates the window to the file and unloads the app (main's
 * will-navigate block is the second line of defence). Drop zones handle their
 * own events first; these window-level listeners only catch what bubbles up.
 */
export function installDropGuard(target: EventTarget): void {
  const cancel = (event: Event) => event.preventDefault()
  target.addEventListener('dragover', cancel)
  target.addEventListener('drop', cancel)
}
