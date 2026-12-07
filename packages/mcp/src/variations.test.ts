import { EngineRack, type EngineResult, type RecordingResult } from '@usyn/sc-core'
import { type EngineCommandInput, ROLL_SEED_MAX } from '@usyn/sc-core/engines'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EngineBackend } from './backend.js'
import { MAX_VARIATIONS, runVariations, variationSeeds } from './variations.js'

/**
 * The round (#143) against a fake engine side whose rack is a real EngineRack
 * (SC off): rolls, restores and Back are the rack's own; a play answers from a
 * stub that remembers the params it was played with.
 */
let rack: EngineRack
let heard: Record<string, number>[]
let failPlay: ((index: number) => boolean) | null
let failRestore: boolean
let voicesLeft: boolean
let backend: EngineBackend & { engine: ReturnType<typeof vi.fn> }

const NOTES = [{ note: 60, velocity: 100, start: 0, duration: 0.5 }]

function recording(index: number): RecordingResult {
  return {
    path: `/captures/play-${index}.wav`,
    seconds: 1,
    analysis: {
      durationSeconds: 1,
      sampleRate: 48_000,
      channels: 2,
      peak: 0.5,
      peakDb: -6 - index,
      rms: 0.1,
      rmsDb: -20 - index,
      clipped: false,
      silent: index === 1,
      f0Hz: null,
      ...(index === 1 ? {} : { spectrum: { centroidHz: 1000 + index } }),
    } as RecordingResult['analysis'], // only the fields the round reads
  }
}

beforeEach(() => {
  rack = new EngineRack()
  heard = []
  failPlay = null
  failRestore = false
  voicesLeft = false
  backend = {
    mode: 'headless',
    boot: vi.fn(async () => {}),
    engine: vi.fn(async (cmd: EngineCommandInput): Promise<EngineResult> => {
      if (cmd.op === 'playNotes') {
        const index = heard.length
        heard.push({ ...rack.snapshot().params[rack.activeEngine] })
        if (failPlay?.(index)) throw new Error('SuperCollider is not running')
        return {
          state: rack.snapshot(),
          played: {
            engine: rack.activeEngine,
            notes: cmd.notes.length,
            seconds: 0.5,
            recording: recording(index),
          },
        }
      }
      if (cmd.op === 'setParams' && failRestore) throw new Error('the app went away')
      const result = await rack.execute(cmd)
      if (!voicesLeft) return result
      // A tail still sounding on the engine: one released voice.
      const voice = { nodeId: 1, source: 'play:1', note: 60, state: 'released', engine: 'fm' }
      return { ...result, state: { ...result.state, voices: [voice] } } as EngineResult
    }),
    perform: vi.fn(),
    clock: vi.fn(),
    mix: vi.fn(),
    mod: vi.fn(),
  }
  rack.select('fm')
})

afterEach(() => rack.dispose())

const ops = () => backend.engine.mock.calls.map(([cmd]) => (cmd as EngineCommandInput).op)
const rolls = () =>
  backend.engine.mock.calls
    .map(([cmd]) => cmd as EngineCommandInput)
    .filter((cmd) => cmd.op === 'randomize')

describe('variationSeeds', () => {
  it('derives the same seeds from the same base, every one a roll seed', () => {
    const seeds = variationSeeds(42, 8)
    expect(seeds).toEqual(variationSeeds(42, 8))
    expect(seeds).not.toEqual(variationSeeds(43, 8))
    expect(new Set(seeds).size).toBe(8)
    for (const seed of seeds) {
      expect(Number.isInteger(seed) && seed >= 0 && seed <= ROLL_SEED_MAX).toBe(true)
    }
    // The first n of a longer round are the round of n.
    expect(variationSeeds(42, 3)).toEqual(seeds.slice(0, 3))
  })
})

describe('runVariations (#143)', () => {
  it('rolls, plays and puts back each candidate in turn, from the same start', async () => {
    rack.setParams({ index: 5 }, 'fm')
    const start = rack.snapshot().params.fm
    const round = await runVariations(backend, {
      engine: 'fm',
      mode: 'randomize',
      seeds: [1, 2, 3],
      notes: NOTES,
    })
    expect(ops()).toEqual([
      'list',
      ...['randomize', 'playNotes', 'setParams'],
      ...['randomize', 'playNotes', 'setParams'],
      ...['randomize', 'playNotes', 'setParams'],
    ])
    expect(round.variations.map((v) => v.seed)).toEqual([1, 2, 3])
    expect(round.variations[0]).toEqual({
      seed: 1,
      peakDb: -6,
      rmsDb: -20,
      centroidHz: 1000,
      silent: false,
      overlap: false,
      path: '/captures/play-0.wav',
    })
    expect(round.variations[1]).toMatchObject({ silent: true, centroidHz: null })
    expect(rack.snapshot().params.fm).toEqual(start)
    // Each candidate was heard as its own roll of the start, never of the one before.
    for (const [index, seed] of [1, 2, 3].entries()) {
      rack.setParams(start, 'fm')
      const { rolled } = await rack.execute({
        op: 'randomize',
        mode: 'randomize',
        engine: 'fm',
        seed,
      })
      expect(heard[index]).toEqual({ ...start, ...rolled?.params })
    }
  })

  it('plays what synth_randomize with that seed sets', async () => {
    const start = rack.snapshot().params.fm
    await runVariations(backend, { engine: 'fm', mode: 'mutate', seeds: [77], notes: NOTES })
    const applied = await rack.execute({ op: 'randomize', mode: 'mutate', engine: 'fm', seed: 77 })
    expect(applied.rolled?.params).not.toEqual({})
    expect(heard[0]).toEqual({ ...start, ...applied.rolled?.params })
  })

  it('gives every candidate the round’s kind, spread and locks, as an audition', async () => {
    await runVariations(backend, {
      engine: 'fm',
      mode: 'mutate',
      seeds: [4, 5, 6],
      notes: NOTES,
      spread: 0.4,
      locked: ['tone'],
    })
    expect(rolls()).toEqual(
      [4, 5, 6].map((seed) => ({
        op: 'randomize',
        mode: 'mutate',
        engine: 'fm',
        seed,
        spread: 0.4,
        locked: ['tone'],
        audition: true,
      })),
    )
  })

  it('names no locks when the round names none, so the owner’s apply as for synth_randomize', async () => {
    await runVariations(backend, { engine: 'fm', mode: 'randomize', seeds: [4], notes: NOTES })
    expect(rolls()[0]).toEqual({
      op: 'randomize',
      mode: 'randomize',
      engine: 'fm',
      seed: 4,
      audition: true,
    })
  })

  it('leaves no step back when there was none', async () => {
    await runVariations(backend, { engine: 'fm', mode: 'randomize', seeds: [1, 2], notes: NOTES })
    expect(rack.snapshot().rollBack).toEqual([])
  })

  it('leaves back taking the roll kept before the round', async () => {
    const beforeRoll = rack.snapshot().params.fm
    await rack.execute({ op: 'randomize', mode: 'randomize', engine: 'fm', seed: 9 })
    const kept = rack.snapshot().params.fm
    await runVariations(backend, { engine: 'fm', mode: 'randomize', seeds: [1, 2], notes: NOTES })
    expect(rack.snapshot().params.fm).toEqual(kept)
    const back = await rack.execute({ op: 'randomize', mode: 'back', engine: 'fm' })
    expect(back.state.params.fm).toEqual(beforeRoll)
  })

  it('leaves a clean preset clean', async () => {
    await rack.execute({ op: 'presets', action: 'load', engine: 'fm', name: 'Bell' })
    expect(rack.snapshot().presets.fm?.dirty).toBe(false)
    await runVariations(backend, { engine: 'fm', mode: 'randomize', seeds: [1, 2], notes: NOTES })
    expect(rack.snapshot().presets.fm).toMatchObject({ name: 'Bell', dirty: false })
  })

  it('puts the params back when a candidate fails, and says which', async () => {
    const start = rack.snapshot().params.fm
    failPlay = (index) => index === 1
    await expect(
      runVariations(backend, { engine: 'fm', mode: 'randomize', seeds: [1, 2, 3], notes: NOTES }),
    ).rejects.toThrow(/candidate 2 \(seed 2\).*SuperCollider is not running.*put back/)
    expect(ops().slice(-3)).toEqual(['randomize', 'playNotes', 'setParams'])
    expect(rack.snapshot().params.fm).toEqual(start)
    expect(rack.snapshot().rollBack).toEqual([])
  })

  it('says so when putting the params back fails', async () => {
    failRestore = true
    await expect(
      runVariations(backend, { engine: 'fm', mode: 'randomize', seeds: [1, 2], notes: NOTES }),
    ).rejects.toThrow(/putting fm's params back failed.*the app went away.*seed 1/)
    // The round stops there: nothing more rolls onto params it could not put back.
    expect(rolls()).toHaveLength(1)
  })

  it('says both when a candidate fails and the restore fails too', async () => {
    failPlay = () => true
    failRestore = true
    await expect(
      runVariations(backend, { engine: 'fm', mode: 'randomize', seeds: [1], notes: NOTES }),
    ).rejects.toThrow(/candidate 1 \(seed 1\).*SuperCollider.*putting fm's params back failed/)
  })

  it('refuses more than the cap, or none, before anything moves', async () => {
    const seeds = Array.from({ length: MAX_VARIATIONS + 1 }, (_, i) => i)
    await expect(
      runVariations(backend, { engine: 'fm', mode: 'randomize', seeds, notes: NOTES }),
    ).rejects.toThrow(/at most 8/)
    await expect(
      runVariations(backend, { engine: 'fm', mode: 'randomize', seeds: [], notes: NOTES }),
    ).rejects.toThrow(/at least one/)
    expect(ops()).toEqual([])
  })

  it('marks a candidate that began while the engine still sounded', async () => {
    voicesLeft = true
    const round = await runVariations(backend, {
      engine: 'fm',
      mode: 'randomize',
      seeds: [1, 2],
      notes: NOTES,
    })
    expect(round.variations.map((v) => v.overlap)).toEqual([true, true])
  })

  it('refuses a play that landed on another engine, and still puts the params back', async () => {
    const start = rack.snapshot().params.fm
    rack.select('subtractive')
    await expect(
      runVariations(backend, { engine: 'fm', mode: 'randomize', seeds: [1], notes: NOTES }),
    ).rejects.toThrow(/played on subtractive, not fm/)
    expect(rack.snapshot().params.fm).toEqual(start)
  })
})
