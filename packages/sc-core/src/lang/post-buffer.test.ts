import { describe, expect, it } from 'vitest'
import { PostBuffer } from './post-buffer.js'

describe('PostBuffer', () => {
  it('keeps only the newest lines beyond capacity', () => {
    const buffer = new PostBuffer(3)
    for (const line of ['a', 'b', 'c', 'd', 'e']) buffer.push(line)
    expect(buffer.tail(10)).toEqual(['c', 'd', 'e'])
  })

  it('tails the requested count', () => {
    const buffer = new PostBuffer(10)
    for (const line of ['1', '2', '3', '4']) buffer.push(line)
    expect(buffer.tail(2)).toEqual(['3', '4'])
  })

  it('clears', () => {
    const buffer = new PostBuffer(10)
    buffer.push('x')
    buffer.clear()
    expect(buffer.tail()).toEqual([])
  })
})
