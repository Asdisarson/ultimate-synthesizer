// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyEvent,
  editParam,
  INITIAL_INSTRUMENT_STATE,
  ownOrigin,
  paramKey,
  paramsSent,
} from './instrument.js'

/**
 * The page's own origin follows the document (#110): `surface.html` marks its
 * root `data-surface`, the Mac window's page does not.
 */
afterEach(() => document.documentElement.removeAttribute('data-surface'))

function sentOnce() {
  let state = { ...INITIAL_INSTRUMENT_STATE, seq: 10 }
  state = editParam(state, 'subtractive', 'cutoff', 900, false)
  return paramsSent(state, [paramKey('subtractive', 'cutoff')])
}

const echo = (origin: 'ui' | 'surface') => ({
  kind: 'params' as const,
  engine: 'subtractive' as const,
  params: { cutoff: 900 },
  origin,
  seq: 11,
})

describe('ownOrigin', () => {
  it('is `ui` on the Mac window’s page and `surface` on the control surface’s', () => {
    expect(ownOrigin()).toBe('ui')
    document.documentElement.setAttribute('data-surface', '')
    expect(ownOrigin()).toBe('surface')
  })

  it('settles a send by its page’s own echo when applyEvent is not told which', () => {
    expect(applyEvent(sentOnce(), echo('ui')).local).toEqual({})
    expect(applyEvent(sentOnce(), echo('surface')).local['subtractive.cutoff']?.inFlight).toBe(1)

    document.documentElement.setAttribute('data-surface', '')
    expect(applyEvent(sentOnce(), echo('surface')).local).toEqual({})
    expect(applyEvent(sentOnce(), echo('ui')).local['subtractive.cutoff']?.inFlight).toBe(1)
  })
})
