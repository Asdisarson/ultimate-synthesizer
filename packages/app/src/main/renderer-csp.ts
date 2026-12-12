import { basename } from 'node:path'
import type { Plugin } from 'vite'

/**
 * The Content-Security-Policy of the Mac window's page (`renderer/index.html`), written into
 * the BUILT page only (`rendererCspPlugin`, used by `electron.vite.config.ts`). The iPad's
 * page has its own, from `surface/surface-server.ts`, and `surface.html` gets none here.
 *
 * What the built window loads, read off the code and `out/renderer`: one module script and
 * its chunks, two stylesheets (`<link>`), one classic Worker from an asset URL (the MIDI clock
 * out's tick, `new Worker(new URL(...))`, no blob URL), and nothing else. It reaches main
 * through the preload's IPC, never a socket or `fetch` (those are the surface page's, in
 * `renderer/src/surface/`). The page comes from `file://`; Chromium lets `'self'` match its
 * own `file:` assets, so no scheme is listed.
 *
 * `frame-ancestors` is left out: a `<meta>` policy ignores it, and the window is no page in a frame.
 */
const DIRECTIVES: readonly (readonly [string, readonly string[]])[] = [
  ['default-src', ["'self'"]],
  // No inline script and no 'unsafe-eval': Vite's built page needs neither. The one eval the
  // bundle holds is zod's `new Function('')` support probe, wrapped in try/catch: under this
  // policy Chromium refuses it (one console violation report), the probe reads false and zod
  // takes its non-JIT path, so nothing breaks. The policy stays as it is.
  ['script-src', ["'self'"]],
  // 'unsafe-inline' is for the style attributes React's `style` props leave on elements
  // (knob angles, meters, the playhead); the stylesheets themselves are `<link>`s.
  ['style-src', ["'self'", "'unsafe-inline'"]],
  // data: is the scope's saved pictures (`canvas.toDataURL`, sent to main as pixels) and
  // anything Vite inlines under its asset size limit. No blob: URL is made anywhere.
  ['img-src', ["'self'", 'data:']],
  ['font-src', ["'self'", 'data:']],
  // The tick Worker's script is an asset of the page.
  ['worker-src', ["'self'"]],
  // The window talks to main over IPC: no fetch, WebSocket or EventSource in its chunks.
  ['connect-src', ["'none'"]],
  ['object-src', ["'none'"]],
  ['base-uri', ["'none'"]],
  ['form-action', ["'none'"]],
  ['frame-src', ["'none'"]],
]

export const RENDERER_CSP = DIRECTIVES.map(([name, values]) => `${name} ${values.join(' ')}`).join(
  '; ',
)

/** The page that gets the policy: the Mac window's, not the control surface's. */
export function isWindowPage(file: string): boolean {
  return basename(file) === 'index.html'
}

/**
 * Adds the policy as a `<meta>` at the head's start, to `index.html` only, and only in a build:
 * the dev server's hot reload needs inline scripts and a socket this policy refuses.
 */
export function rendererCspPlugin(): Plugin {
  return {
    name: 'usyn-renderer-csp',
    apply: 'build',
    transformIndexHtml(_html, ctx) {
      if (!isWindowPage(ctx.filename)) return undefined
      return [
        {
          tag: 'meta',
          attrs: { 'http-equiv': 'Content-Security-Policy', content: RENDERER_CSP },
          injectTo: 'head-prepend',
        },
      ]
    },
  }
}
