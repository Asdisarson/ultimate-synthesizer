import { describe, expect, it, vi } from 'vitest'
import {
  type DebugScope,
  installDebugHooks,
  MAX_DEBUG_ERRORS,
  recordRender,
} from './debug-hooks.js'

function setup() {
  const scope = new EventTarget() as EventTarget & DebugScope
  const original = vi.fn()
  const con = { error: original }
  installDebugHooks(scope, con)
  return { scope, con, original }
}

function errorEvent(message: string, error?: unknown): Event {
  return Object.assign(new Event('error'), { message, error })
}

function rejectionEvent(reason: unknown): Event {
  return Object.assign(new Event('unhandledrejection'), { reason })
}

describe('installDebugHooks', () => {
  it('starts with an empty list (the app driver treats a missing list as "hooks absent")', () => {
    expect(setup().scope.__usynErrors).toEqual([])
  })

  it('records uncaught errors with their message', () => {
    const { scope } = setup()
    scope.dispatchEvent(errorEvent('boom', new TypeError('boom')))
    expect(scope.__usynErrors).toMatchObject([{ kind: 'error', message: 'boom' }])
  })

  it('records unhandled rejections, Error or not', () => {
    const { scope } = setup()
    scope.dispatchEvent(rejectionEvent(new Error('ipc failed')))
    scope.dispatchEvent(rejectionEvent('plain reason'))
    expect(scope.__usynErrors).toMatchObject([
      { kind: 'unhandledrejection', message: 'ipc failed' },
      { kind: 'unhandledrejection', message: 'plain reason' },
    ])
  })

  it('records console.error and still forwards it to the real console', () => {
    const { scope, con, original } = setup()
    con.error('render failed:', { code: 7 })
    expect(original).toHaveBeenCalledWith('render failed:', { code: 7 })
    expect(scope.__usynErrors).toMatchObject([
      { kind: 'console.error', message: 'render failed: {"code":7}' },
    ])
  })

  it('stamps each entry with an ISO time', () => {
    const { scope, con } = setup()
    con.error('x')
    expect(scope.__usynErrors?.[0]?.time).toMatch(/^\d{4}-\d\d-\d\dT/)
  })

  it('keeps only the newest entries so a crash loop cannot grow it without bound', () => {
    const { scope, con } = setup()
    for (let i = 0; i < MAX_DEBUG_ERRORS + 5; i++) con.error(`e${i}`)
    expect(scope.__usynErrors).toHaveLength(MAX_DEBUG_ERRORS)
    expect(scope.__usynErrors?.[0]?.message).toBe('e5')
  })

  it('is idempotent — a second install (HMR) does not double-record', () => {
    const { scope, con } = setup()
    installDebugHooks(scope, con)
    con.error('once')
    scope.dispatchEvent(errorEvent('also once'))
    expect(scope.__usynErrors).toHaveLength(2)
  })
})

describe('recordRender', () => {
  it('counts each committed render per component name, from the first', () => {
    const scope: { __usynRenders?: Record<string, number> } = {}
    recordRender(scope, 'panel')
    recordRender(scope, 'meters')
    recordRender(scope, 'meters')
    expect(scope.__usynRenders).toEqual({ panel: 1, meters: 2 })
  })
})
