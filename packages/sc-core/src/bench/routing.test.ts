import { describe, expect, it } from 'vitest'
import { closesLoop, connectionNodeCount } from './routing.js'

const edge = (from: string, module: string) => ({ from, to: { module } })
const isModulator = (id: string) => id.startsWith('m')

describe('Bench routing', () => {
  it('a connection onto itself, or onto a modulator that already moves it, closes a loop', () => {
    expect(closesLoop([], 'm1', 'm1')).toBe(true)
    // m2 moves m1 already: m1 onto m2 would close the loop.
    expect(closesLoop([edge('m2', 'm1')], 'm1', 'm2')).toBe(true)
    expect(closesLoop([edge('m1', 'm2')], 'm2', 'm1')).toBe(true)
    expect(closesLoop([edge('m1', 'm2'), edge('m2', 'm3')], 'm3', 'm1')).toBe(true)
    expect(closesLoop([edge('m1', 'm2'), edge('m2', 'm3')], 'm1', 'm3')).toBe(false)
    expect(closesLoop([edge('m1', 'p1'), edge('m2', 'p1')], 'm1', 'm2')).toBe(false)
  })

  it('counts one node a connection onto a processor, and one per node of the modulator moved', () => {
    expect(connectionNodeCount([], isModulator)).toBe(0)
    expect(connectionNodeCount([edge('m1', 'p1'), edge('m1', 'p2')], isModulator)).toBe(2)
    // m2 moves m1, which runs as two nodes: two more.
    const two = [edge('m1', 'p1'), edge('m1', 'p2'), edge('m2', 'm1')]
    expect(connectionNodeCount(two, isModulator)).toBe(4)
    // m3 moves m2, which runs as two nodes: two more. A modulator nothing hears runs as none.
    expect(connectionNodeCount([...two, edge('m3', 'm2'), edge('m4', 'm5')], isModulator)).toBe(6)
  })
})
