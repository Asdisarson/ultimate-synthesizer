import { describe, expect, it } from 'vitest'
import type { DecodedMessage } from '../osc/types.js'
import { parseMeter, parseStatusReply } from './sc-server.js'

function msg(address: string, values: (number | string)[]): DecodedMessage {
  return {
    address,
    args: values.map((value) =>
      typeof value === 'string'
        ? { type: 's' as const, value }
        : Number.isInteger(value)
          ? { type: 'i' as const, value }
          : { type: 'f' as const, value },
    ),
  }
}

describe('parseStatusReply', () => {
  it('maps the /status.reply argument order', () => {
    const status = parseStatusReply(
      msg('/status.reply', [1, 268, 3, 2, 5, 0.12, 0.45, 44100, 44099.9]),
    )
    expect(status).toEqual({
      numUGens: 268,
      numSynths: 3,
      numGroups: 2,
      numSynthDefs: 5,
      avgCpu: 0.12,
      peakCpu: 0.45,
      sampleRate: 44100,
      actualSampleRate: 44099.9,
    })
  })
})

describe('parseMeter', () => {
  it('splits SendPeakRMS pairs into per-channel peak and rms', () => {
    const meter = parseMeter(msg('/usyn/meter', [1001, 3, 0.8, 0.4, 0.7, 0.3]))
    expect(meter.peaks).toEqual([0.8, 0.7])
    expect(meter.rms).toEqual([0.4, 0.3])
  })

  it('handles mono and empty frames without throwing', () => {
    expect(parseMeter(msg('/usyn/meter', [1001, 3, 0.5, 0.2]))).toEqual({
      peaks: [0.5],
      rms: [0.2],
    })
    expect(parseMeter(msg('/usyn/meter', [1001, 3]))).toEqual({ peaks: [], rms: [] })
  })
})
