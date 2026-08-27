import { describe, expect, it } from 'vitest'
import { escapeScString, PendingEvals } from './eval-protocol.js'

describe('escapeScString', () => {
  it('escapes backslashes before quotes', () => {
    expect(escapeScString('a\\"b')).toBe('a\\\\\\"b')
  })

  it('escapes quotes, newlines, and tabs', () => {
    expect(escapeScString('say "hi"\n\tdone')).toBe('say \\"hi\\"\\n\\tdone')
  })

  it('normalizes CRLF and lone CR to \\n', () => {
    expect(escapeScString('a\r\nb\rc')).toBe('a\\nb\\nc')
  })

  it('passes unicode through untouched', () => {
    expect(escapeScString('tónlist á íslensku 🎛️')).toBe('tónlist á íslensku 🎛️')
  })
})

describe('PendingEvals', () => {
  it('resolves a registered eval from an OSC reply', async () => {
    const pending = new PendingEvals()
    const promise = pending.register('one', 1000)
    expect(pending.resolve('one', true, '2')).toBe(true)
    const result = await promise
    expect(result.ok).toBe(true)
    expect(result.result).toBe('2')
  })

  it('resolves errors as ok:false with the message', async () => {
    const pending = new PendingEvals()
    const promise = pending.register('bad', 1000)
    pending.resolve('bad', false, 'ERROR: something')
    const result = await promise
    expect(result.ok).toBe(false)
    expect(result.error).toContain('something')
  })

  it('ignores replies for unknown ids', () => {
    const pending = new PendingEvals()
    expect(pending.resolve('ghost', true, 'x')).toBe(false)
  })

  it('times out without hanging and reports the interpreter as suspect', async () => {
    const pending = new PendingEvals()
    const result = await pending.register('slow', 10)
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/timed out/)
  })

  it('rejectAll fails everything in flight', async () => {
    const pending = new PendingEvals()
    const a = pending.register('a', 10_000)
    const b = pending.register('b', 10_000)
    pending.rejectAll('sclang exited')
    const [ra, rb] = await Promise.all([a, b])
    expect(ra.ok).toBe(false)
    expect(rb.error).toBe('sclang exited')
    expect(pending.size).toBe(0)
  })
})
