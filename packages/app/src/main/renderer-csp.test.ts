import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isWindowPage, RENDERER_CSP, rendererCspPlugin } from './renderer-csp.js'

function directives(policy: string): Map<string, string[]> {
  return new Map(
    policy.split(';').map((part) => {
      const [name = '', ...values] = part.trim().split(/\s+/)
      return [name, values]
    }),
  )
}

describe('the Mac window policy', () => {
  const policy = directives(RENDERER_CSP)

  it('lets no script run but the page own files', () => {
    expect(policy.get('script-src')).toEqual(["'self'"])
    expect(RENDERER_CSP).not.toMatch(/unsafe-eval|\*|https?:|wss?:/)
  })

  it('refuses plugins, a base, forms, frames and any network connection', () => {
    for (const name of ['object-src', 'base-uri', 'form-action', 'frame-src', 'connect-src']) {
      expect(policy.get(name), name).toEqual(["'none'"])
    }
  })

  it('falls back to the page itself and names the loosened directives', () => {
    expect(policy.get('default-src')).toEqual(["'self'"])
    expect(policy.get('worker-src')).toEqual(["'self'"])
    // inline style attributes (React style props) and data: pictures, nothing more
    expect(policy.get('style-src')).toEqual(["'self'", "'unsafe-inline'"])
    expect(policy.get('img-src')).toEqual(["'self'", 'data:'])
  })

  it('has no directive a <meta> policy ignores', () => {
    expect(policy.has('frame-ancestors')).toBe(false)
    expect(policy.has('report-uri')).toBe(false)
    expect(policy.has('sandbox')).toBe(false)
  })
})

describe('rendererCspPlugin', () => {
  type Hook = (html: string, ctx: { filename: string }) => unknown
  const plugin = rendererCspPlugin()
  const hook = plugin.transformIndexHtml as Hook

  it('runs in a build only, never under the dev server', () => {
    expect(plugin.apply).toBe('build')
  })

  it('puts the policy in the Mac window page, ahead of its script', () => {
    expect(hook('', { filename: '/repo/packages/app/src/renderer/index.html' })).toEqual([
      {
        tag: 'meta',
        attrs: { 'http-equiv': 'Content-Security-Policy', content: RENDERER_CSP },
        injectTo: 'head-prepend',
      },
    ])
  })

  it('leaves the control surface page to its own server policy', () => {
    expect(isWindowPage('/repo/packages/app/src/renderer/surface.html')).toBe(false)
    expect(hook('', { filename: '/repo/packages/app/src/renderer/surface.html' })).toBeUndefined()
  })
})

/** The policy is only as tight as the page is plain: the loads it refuses must stay out of the window's code. */
describe('what the window loads', () => {
  const rendererSrc = join(import.meta.dirname, '../renderer/src')
  const sources: { file: string; text: string }[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
        sources.push({ file: relative(rendererSrc, path), text: readFileSync(path, 'utf8') })
      }
    }
  }
  walk(rendererSrc)
  // The surface page's own code (renderer/src/surface/) talks to main's socket, under its own policy.
  const windowSources = sources.filter(
    ({ file }) => !file.startsWith(`surface${sep}`) && !file.startsWith('surface-main'),
  )

  it('finds the window code to scan', () => {
    expect(windowSources.length).toBeGreaterThan(50)
  })

  it.each([
    ['network call', /\bfetch\(|new WebSocket\(|new EventSource\(|XMLHttpRequest|sendBeacon/],
    ['blob: URL', /createObjectURL|blob:/],
    ['eval', /(?<![.\w])eval\(|new Function\(/],
    ['frame or plugin', /<iframe|<embed|<object|<webview/],
  ])('has no %s (the policy refuses it)', (_what, pattern) => {
    const hits = windowSources.filter(({ text }) => pattern.test(text)).map(({ file }) => file)
    expect(hits).toEqual([])
  })

  it('makes its one Worker from a file URL, never a blob', () => {
    const workers = windowSources.filter(({ text }) => /new Worker\(/.test(text))
    expect(workers.map(({ file }) => file)).toEqual([`input${sep}midi-clock-out.ts`])
    expect(workers[0]?.text).toContain('new Worker(new URL(')
  })
})
