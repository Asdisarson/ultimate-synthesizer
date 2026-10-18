import { describe, expect, it } from 'vitest'
import { countErrorLines, isErrorLine, isPinnedToBottom } from './post-log.js'

describe('isErrorLine (the Code button’s unread-error badge — display only)', () => {
  it.each([
    "ERROR: Message 'foo' not understood.",
    'ERROR: syntax error, unexpected NAME',
    '*** ERROR: SynthDef usyn-nope not found',
    'FAILURE IN SERVER /s_new SynthDef not found',
    '[usyn] boot failed: sclang exited (code 3) during boot.',
    '[usyn] auto-boot failed: sclang not found',
    '[usyn] SynthDef usyn-subtractive failed to install: ERROR: Message',
    '[usyn] scsynth died unexpectedly',
    '[usyn] OSC error: bind EADDRINUSE 127.0.0.1',
  ])('counts %j', (line) => {
    expect(isErrorLine(line)).toBe(true)
  })

  it.each([
    'compiling class library...',
    '-> a Synth',
    'Server booted: ERROR-free',
    '  ERROR indented is a quoted string, not sclang’s error line',
    // SC 3.14 repeats a runtime error under its backtrace: one error, one count.
    "^^ ERROR: Message 'usynSmokeNoSuchMethod' not understood.",
    '[usyn] boot cancelled',
    '[usyn] dropped OSC packet from 127.0.0.1:5555 (18 bytes): a',
    '',
  ])('ignores %j', (line) => {
    expect(isErrorLine(line)).toBe(false)
  })

  it('countErrorLines counts the error lines in a run of lines', () => {
    expect(countErrorLines(['ok', 'ERROR: x', 'fine', '[usyn] boot failed: y'])).toBe(2)
    expect(countErrorLines([])).toBe(0)
  })
})

describe('isPinnedToBottom', () => {
  it('is pinned when scrolled to the end', () => {
    expect(isPinnedToBottom({ scrollTop: 800, scrollHeight: 1000, clientHeight: 200 })).toBe(true)
  })

  it('tolerates a few pixels short of the end (fractional scroll offsets)', () => {
    expect(isPinnedToBottom({ scrollTop: 795.5, scrollHeight: 1000, clientHeight: 200 })).toBe(true)
  })

  it('is not pinned once the user scrolled up', () => {
    expect(isPinnedToBottom({ scrollTop: 500, scrollHeight: 1000, clientHeight: 200 })).toBe(false)
  })

  it('is pinned when the content does not overflow', () => {
    expect(isPinnedToBottom({ scrollTop: 0, scrollHeight: 100, clientHeight: 200 })).toBe(true)
  })
})
