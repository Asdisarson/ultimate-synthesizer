import { join, resolve } from 'node:path'
import { defaultAppSupportDir } from '@usyn/sc-core'
import { describe, expect, it } from 'vitest'
import { resolveMcpPaths } from './paths.js'

describe('resolveMcpPaths', () => {
  it("uses the user's support dir by default", () => {
    const root = defaultAppSupportDir()
    expect(resolveMcpPaths({})).toEqual({
      supportDir: root,
      appRunDir: join(root, 'run'),
      headlessRunDir: join(root, 'run-mcp'),
      audioDir: join(root, 'audio'),
      stateDir: root,
    })
  })

  it('moves every dir under USYN_APP_SUPPORT_DIR, like the app', () => {
    const paths = resolveMcpPaths({ USYN_APP_SUPPORT_DIR: '/tmp/usyn-hermetic' })
    for (const dir of Object.values(paths)) expect(dir.startsWith('/tmp/usyn-hermetic')).toBe(true)
    expect(paths.appRunDir).toBe('/tmp/usyn-hermetic/run')
    expect(paths.stateDir).toBe('/tmp/usyn-hermetic')
  })

  it('resolves a relative override and treats an empty one as unset', () => {
    expect(resolveMcpPaths({ USYN_APP_SUPPORT_DIR: 'rel' }).supportDir).toBe(resolve('rel'))
    expect(resolveMcpPaths({ USYN_APP_SUPPORT_DIR: '' }).supportDir).toBe(defaultAppSupportDir())
  })
})
