import { describe, expect, it } from 'vitest'
import { buildBootstrap, buildSclangConf } from './bootstrap.js'

describe('buildBootstrap', () => {
  const code = buildBootstrap({
    nodePort: 50123,
    scsynthPort: 57117,
    numOutputChannels: 2,
    token: 'test-token-123',
    evalFilePath: '/tmp/usyn run/eval.scd',
  })

  it('injects the node port, scsynth port, and channel count', () => {
    expect(code).toContain('NetAddr("127.0.0.1", 50123)')
    expect(code).toContain('NetAddr("127.0.0.1", 57117)')
    expect(code).toContain('var numOut = 2;')
  })

  it('injects the auth token and eval file path as escaped string literals', () => {
    expect(code).toContain('var token = "test-token-123";')
    expect(code).toContain('var evalPath = "/tmp/usyn run/eval.scd";')
  })

  it('registers every OSC entry point the Node side sends to', () => {
    for (const address of ['/usyn/evalfile', '/usyn/record', '/usyn/shutdown']) {
      expect(code).toContain(`'${address}'`)
    }
  })

  it('guards every entry point with the token', () => {
    const guardCount = code.split('~usynGuard.value(msg)').length - 1
    expect(guardCount).toBe(3)
  })

  it('sends every OSC address the Node side listens for', () => {
    for (const address of [
      '/usyn/ready',
      '/usyn/eval',
      '/usyn/master',
      '/usyn/recdone',
      '/usyn/serverdied',
    ]) {
      expect(code).toContain(`'${address}'`)
    }
  })

  it('sends the token as the first argument of every reply to Node', () => {
    const sends = code.match(/nodeAddr\.sendMsg\([^\n]*/g) ?? []
    // ready, master, recdone, serverdied, and eval's ok / error / syntax-error replies
    expect(sends).toHaveLength(7)
    for (const send of sends) {
      expect(send).toMatch(/^nodeAddr\.sendMsg\('\/usyn\/[a-z]+', token[,)]/)
    }
  })

  it('compiles user code before running it (syntax errors do not raise in sclang)', () => {
    expect(code).toContain('code.compile')
    expect(code).toContain('func.isNil')
  })

  it('forces WAV float recording (SC defaults to AIFF, which the analyzer rejects)', () => {
    expect(code).toContain('s.recHeaderFormat = "wav"')
    expect(code).toContain('s.recSampleFormat = "float"')
  })

  it('respawns the master chain via ServerTree so CmdPeriod cannot kill metering', () => {
    expect(code).toContain('ServerTree.add(~usynSpawnMaster)')
  })

  it('escapes special characters in injected strings', () => {
    const tricky = buildBootstrap({
      nodePort: 1,
      scsynthPort: 2,
      numOutputChannels: 2,
      token: 'quote"back\\slash',
      evalFilePath: '/tmp/eval.scd',
    })
    expect(tricky).toContain('var token = "quote\\"back\\\\slash";')
  })

  it('has balanced parens, braces, and brackets', () => {
    const counts = { '(': 0, ')': 0, '{': 0, '}': 0, '[': 0, ']': 0 }
    // Strings in the template contain no brackets, so raw counting is sound here.
    for (const ch of code) {
      if (ch in counts) counts[ch as keyof typeof counts]++
    }
    expect(counts['(']).toBe(counts[')'])
    expect(counts['{']).toBe(counts['}'])
    expect(counts['[']).toBe(counts[']'])
  })
})

describe('buildSclangConf', () => {
  it('pins an empty include set so user quarks cannot alter workstation behavior', () => {
    expect(buildSclangConf()).toContain('includePaths: []')
  })
})
