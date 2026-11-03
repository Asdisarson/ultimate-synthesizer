import { describe, expect, it } from 'vitest'
import { openSettings } from '../scripts/app-smoke-audio.mjs'

/**
 * A driver whose Settings popover opens after `opensOnClick` clicks (0: never).
 * `eval` answers the smoke's page expressions by what they ask.
 */
function fakeApp(opensOnClick: number) {
  let clicks = 0
  let open = false
  const app = {
    clicks: () => clicks,
    async eval(expression: string) {
      if (expression.includes('elementFromPoint')) return { atCenter: 'div.overlay' }
      if (expression.includes('getBoundingClientRect')) return { x: 10, y: 10 }
      if (expression.includes("getElementById('settings-popover') !== null")) return open
      return null
    },
    async mouse(event: { type: string }) {
      if (event.type !== 'mouseReleased') return
      clicks += 1
      if (opensOnClick > 0 && clicks >= opensOnClick) open = true
    },
  }
  return app
}

describe('openSettings (app-smoke-audio, #65 ship: smoke:app flaked on an unchecked open)', () => {
  it('opens with one click when the click lands', async () => {
    const app = fakeApp(1)
    await expect(openSettings(app, { timeoutMs: 50 })).resolves.toBe(true)
    expect(app.clicks()).toBe(1)
  })

  it('clicks once more when the first click opened nothing', async () => {
    const app = fakeApp(2)
    await expect(openSettings(app, { timeoutMs: 50 })).resolves.toBe(true)
    expect(app.clicks()).toBe(2)
  })

  it('fails at the open step, naming what the click met, when Settings never opens', async () => {
    const app = fakeApp(0)
    await expect(openSettings(app, { timeoutMs: 50 })).rejects.toThrow(
      /Settings did not open after 2 clicks on its button: .*div\.overlay/,
    )
    expect(app.clicks()).toBe(2)
  })

  it('clicks nothing when Settings is open already', async () => {
    const app = fakeApp(1)
    await openSettings(app, { timeoutMs: 50 })
    await expect(openSettings(app, { timeoutMs: 50 })).resolves.toBe(true)
    expect(app.clicks()).toBe(1)
  })
})
