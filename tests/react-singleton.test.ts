import { createRequire } from 'node:module'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The openspot trap: npm-workspaces hoisting once split react 19.2/19.1 and
 * produced "Invalid hook call" errors that every gate passed. This guard fails
 * the suite if more than one react copy resolves, or if the resolved version
 * drifts from the root override.
 */
const rootDir = join(import.meta.dirname, '..')
const rootRequire = createRequire(join(rootDir, 'package.json'))
const appRequire = createRequire(join(rootDir, 'packages/app/package.json'))

describe('react singleton', () => {
  it('resolves react to the exact overridden version', () => {
    const rootPkg = rootRequire('./package.json') as { overrides: Record<string, string> }
    const reactPkg = appRequire('react/package.json') as { version: string }
    expect(reactPkg.version).toBe(rootPkg.overrides.react)
    expect(rootPkg.overrides.react).toMatch(/^\d+\.\d+\.\d+$/) // exact pin, no range
  })

  it('resolves react-dom to the same exact version', () => {
    const rootPkg = rootRequire('./package.json') as { overrides: Record<string, string> }
    const domPkg = appRequire('react-dom/package.json') as { version: string }
    expect(domPkg.version).toBe(rootPkg.overrides['react-dom'])
    expect(domPkg.version).toBe(rootPkg.overrides.react)
  })

  it('hoists exactly one react copy (app and root resolve the same file)', () => {
    expect(appRequire.resolve('react/package.json')).toBe(rootRequire.resolve('react/package.json'))
  })
})
