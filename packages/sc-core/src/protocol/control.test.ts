import { describe, expect, it } from 'vitest'
import {
  appStateSchema,
  controlMethodSchema,
  PROTOCOL_VERSION,
  serverFrameSchema,
} from './control.js'

describe('control protocol v2', () => {
  it('speaks protocol version 2 (the engine channel is not wire-compatible with v1)', () => {
    expect(PROTOCOL_VERSION).toBe(2)
  })

  it('has an engine method', () => {
    expect(controlMethodSchema.safeParse('engine').success).toBe(true)
  })

  // The MCP's AppClient drops any frame serverFrameSchema rejects.
  it.each(['engine', 'voices'])('passes %s event frames through serverFrameSchema', (event) => {
    const frame = { event, data: { kind: event } }
    expect(serverFrameSchema.parse(frame)).toEqual(frame)
  })

  it('still rejects an event kind it does not know', () => {
    expect(serverFrameSchema.safeParse({ event: 'bogus', data: {} }).success).toBe(false)
  })

  it('carries the active engine in the app state', () => {
    const state = {
      sessionState: 'off',
      booted: false,
      masterVolumeDb: 0,
      lastEval: null,
      activeEngine: 'fm',
    }
    expect(appStateSchema.parse(state)).toEqual(state)
    expect(appStateSchema.safeParse({ ...state, activeEngine: undefined }).success).toBe(false)
    expect(appStateSchema.safeParse({ ...state, activeEngine: 'theremin' }).success).toBe(false)
  })
})
