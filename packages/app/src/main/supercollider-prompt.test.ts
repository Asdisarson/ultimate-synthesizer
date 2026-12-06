import { describe, expect, it, vi } from 'vitest'
import {
  askToInstallSuperCollider,
  MISSING_SUPERCOLLIDER_OPTIONS,
  SUPERCOLLIDER_DOWNLOAD_URL,
} from './supercollider-prompt.js'

/** The standalone app's start on a Mac without SuperCollider: it says so, with the link. */

const GET = 0
const NOT_NOW = 1

function deps(found: boolean, response = NOT_NOW) {
  return {
    find: vi.fn(() => {
      if (!found) throw new Error('sclang not found')
      return '/Applications/SuperCollider.app/Contents/MacOS/sclang'
    }),
    show: vi.fn(async () => ({ response })),
    open: vi.fn(async () => {}),
  }
}

describe('askToInstallSuperCollider', () => {
  it('asks nothing when SuperCollider is installed', async () => {
    const d = deps(true)
    expect(await askToInstallSuperCollider(d)).toBe(false)
    expect(d.show).not.toHaveBeenCalled()
    expect(d.open).not.toHaveBeenCalled()
  })

  it('names SuperCollider and offers its download page when it is missing', async () => {
    const d = deps(false, GET)
    expect(await askToInstallSuperCollider(d)).toBe(true)
    expect(d.show).toHaveBeenCalledWith(MISSING_SUPERCOLLIDER_OPTIONS)
    expect(MISSING_SUPERCOLLIDER_OPTIONS).toMatchObject({
      message: 'SuperCollider is not installed',
      buttons: ['Get SuperCollider', 'Not now'],
      defaultId: GET,
      cancelId: NOT_NOW,
    })
    expect(d.open).toHaveBeenCalledWith(SUPERCOLLIDER_DOWNLOAD_URL)
    expect(SUPERCOLLIDER_DOWNLOAD_URL).toBe('https://supercollider.github.io/downloads')
  })

  it('opens nothing on Not now', async () => {
    const d = deps(false, NOT_NOW)
    expect(await askToInstallSuperCollider(d)).toBe(true)
    expect(d.open).not.toHaveBeenCalled()
  })
})
