import { describe, expect, it } from 'vitest'
import { installDropGuard } from './drop-guard.js'

function dispatch(target: EventTarget, type: string): Event {
  const event = new Event(type, { cancelable: true, bubbles: true })
  target.dispatchEvent(event)
  return event
}

describe('installDropGuard', () => {
  it.each(['dragover', 'drop'])('cancels a %s that reaches the window', (type) => {
    const win = new EventTarget()
    installDropGuard(win)

    expect(dispatch(win, type).defaultPrevented).toBe(true)
  })

  it('leaves other events alone', () => {
    const win = new EventTarget()
    installDropGuard(win)

    expect(dispatch(win, 'dragstart').defaultPrevented).toBe(false)
  })
})
