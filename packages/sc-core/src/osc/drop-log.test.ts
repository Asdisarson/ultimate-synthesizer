import type { RemoteInfo } from 'node:dgram'
import { describe, expect, it } from 'vitest'
import { OscDropLog } from './drop-log.js'
import { OscDecodeError } from './udp.js'

const STRANGER: RemoteInfo = { address: '127.0.0.1', family: 'IPv4', port: 5555, size: 18 }

function decodeError(reason: string): OscDecodeError {
  return new OscDecodeError(STRANGER, new Error(reason))
}

/** A log wired to a hand-cranked clock, collecting what it posts. */
function harness(opts: { limit?: number; windowMs?: number } = {}) {
  let t = 0
  const lines: string[] = []
  const log = new OscDropLog((line) => lines.push(line), { ...opts, now: () => t })
  return {
    log,
    lines,
    at(ms: number) {
      t = ms
    },
  }
}

describe('OscDropLog', () => {
  it('posts an undecodable datagram as a dropped-OSC line naming the sender', () => {
    const { log, lines } = harness()
    log.report(decodeError('unterminated OSC string'))
    expect(lines).toEqual([
      '[usyn] dropped OSC packet from 127.0.0.1:5555 (18 bytes): unterminated OSC string',
    ])
  })

  it('posts other port errors (socket, throwing listener) as OSC errors', () => {
    const { log, lines } = harness()
    log.report(new Error('bind EADDRINUSE 127.0.0.1'))
    expect(lines).toEqual(['[usyn] OSC error: bind EADDRINUSE 127.0.0.1'])
  })

  it('lets `limit` lines through per window and counts the rest onto the next line', () => {
    const { log, lines, at } = harness({ limit: 2, windowMs: 1000 })
    for (const reason of ['a', 'b', 'c', 'd']) log.report(decodeError(reason))
    at(999)
    log.report(decodeError('e'))
    expect(lines).toEqual([
      '[usyn] dropped OSC packet from 127.0.0.1:5555 (18 bytes): a',
      '[usyn] dropped OSC packet from 127.0.0.1:5555 (18 bytes): b',
    ])

    at(1000)
    log.report(decodeError('f'))
    log.report(decodeError('g'))
    log.report(decodeError('h'))
    expect(lines.slice(2)).toEqual([
      '[usyn] dropped OSC packet from 127.0.0.1:5555 (18 bytes): f (+3 more suppressed)',
      '[usyn] dropped OSC packet from 127.0.0.1:5555 (18 bytes): g',
    ])
  })

  it('keeps a hostile packet to one bounded line', () => {
    const { log, lines } = harness()
    log.report(decodeError(`malformed OSC type tag string: fake\n[usyn] forged${'x'.repeat(5000)}`))
    expect(lines).toHaveLength(1)
    const [line] = lines as [string]
    expect(line).not.toMatch(/[\r\n]/)
    expect(line).toContain('fake�[usyn] forged')
    expect(line.length).toBe(300)
    expect(line.endsWith('…')).toBe(true)
  })

  it('neutralizes Unicode line/paragraph separators and bidi overrides from the packet', () => {
    const { log, lines } = harness()
    // U+2028 LINE SEPARATOR and U+2029 PARAGRAPH SEPARATOR break lines (UAX #14);
    // U+202E RIGHT-TO-LEFT OVERRIDE and U+200B ZERO WIDTH SPACE are format characters.
    log.report(
      decodeError('malformed OSC type tag string: a\u2028[usyn] forged\u2029b\u202Ec\u200Bd'),
    )
    expect(lines).toEqual([
      '[usyn] dropped OSC packet from 127.0.0.1:5555 (18 bytes): ' +
        'malformed OSC type tag string: a\uFFFD[usyn] forged\uFFFDb\uFFFDc\uFFFDd',
    ])
  })
})
