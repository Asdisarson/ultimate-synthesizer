import { describe, expect, it } from 'vitest'
import { TypedEmitter } from './typed-emitter.js'

class Ticker extends TypedEmitter<{ tick: (n: number) => void; tock: () => void }> {}

describe('TypedEmitter.listenerCount', () => {
  it('counts per event, including once listeners until they fire', () => {
    const ticker = new Ticker()
    const onTick = () => {}
    expect(ticker.listenerCount('tick')).toBe(0)
    ticker
      .on('tick', onTick)
      .once('tick', () => {})
      .on('tock', () => {})
    expect(ticker.listenerCount('tick')).toBe(2)
    expect(ticker.listenerCount('tock')).toBe(1)
    ticker.off('tick', onTick)
    expect(ticker.listenerCount('tick')).toBe(1)
    ticker.removeAllListeners()
    expect(ticker.listenerCount('tick')).toBe(0)
  })
})
