/**
 * Whether this page is the control surface (the instrument on a wired iPad,
 * #98) and not the Mac window. `surface.html` says so on its root element, so
 * it is fixed for the page's life: components hide what is the Mac's alone
 * (Boot, Code, Settings, samples, preset Delete, MIDI learn) and the styles
 * key the touch layout off `:root[data-surface]`.
 */
export function isSurface(): boolean {
  return typeof document !== 'undefined' && document.documentElement.hasAttribute('data-surface')
}
