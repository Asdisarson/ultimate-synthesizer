import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The blank-window trap: electron-vite 5 nested its own vite 7 under
 * packages/app while @vitejs/plugin-react 6 (peer vite ^8) bound to the root
 * vite 8. The plugin's serve-only refresh wrapper then threw "Missing field
 * `moduleType`" on every module, so `npm run dev` rendered nothing — while
 * `npm run build` and every gate passed. This guard fails the suite if the dev
 * server, the react plugin and vitest stop sharing one vite copy.
 */
const VITE_VERSION = '8.2.2'

const rootDir = join(import.meta.dirname, '..')
const rootRequire = createRequire(join(rootDir, 'package.json'))
const appRequire = createRequire(join(rootDir, 'packages/app/package.json'))

/** A require rooted in an installed package's own directory (it may not export package.json). */
function requireFrom(pkg: string): NodeRequire {
  const pkgDir = join('node_modules', pkg)
  for (let dir = dirname(appRequire.resolve(pkg)); dir !== dirname(dir); dir = dirname(dir)) {
    if (dir.endsWith(pkgDir)) return createRequire(join(dir, 'package.json'))
  }
  throw new Error(`${pkg} is not installed under a node_modules directory`)
}

/**
 * Every vite each consumer would load, keyed by consumer. Each resolves from its
 * own package folder, so a vite nested under that consumer can't hide behind the
 * root copy that the first test uses as its baseline.
 */
const consumers = {
  vitest: requireFrom('vitest'),
  'electron-vite': requireFrom('electron-vite'),
  '@vitejs/plugin-react': requireFrom('@vitejs/plugin-react'),
}

describe('single vite', () => {
  it('resolves the same vite file from the dev server, the react plugin and vitest', () => {
    const resolved = Object.entries(consumers).map(([name, req]) => [
      name,
      req.resolve('vite/package.json'),
    ])
    const rootVite = rootRequire.resolve('vite/package.json')
    expect(Object.fromEntries(resolved)).toEqual(
      Object.fromEntries(resolved.map(([name]) => [name, rootVite])),
    )
  })

  it(`resolves vite to exactly ${VITE_VERSION}`, () => {
    for (const req of Object.values(consumers)) {
      expect((req('vite/package.json') as { version: string }).version).toBe(VITE_VERSION)
    }
  })

  it('locks exactly one vite copy in package-lock.json', () => {
    const lock = JSON.parse(readFileSync(join(rootDir, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { version?: string }>
    }
    const copies = Object.entries(lock.packages)
      .filter(([path]) => /(^|\/)node_modules\/vite$/.test(path))
      .map(([path, entry]) => `${path}@${entry.version}`)
    expect(copies).toEqual([`node_modules/vite@${VITE_VERSION}`])
  })
})
