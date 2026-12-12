import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CAPTURE_MARGIN_SECONDS,
  CAPTURE_TAIL_MAX_SECONDS,
  captureSeconds,
  type PhraseEvent,
  phraseEvents,
  phraseSeconds,
  playPhrase,
} from './capture.js'

const note = (n: number, start: number, duration: number, velocity = 100) => ({
  note: n,
  velocity,
  start,
  duration,
})

describe('phraseEvents', () => {
  it('turns notes into note-on/off events in time order (ties keep the given note order)', () => {
    expect(phraseEvents([note(64, 0.5, 0.5, 90), note(60, 0, 1)])).toEqual([
      { at: 0, kind: 'on', note: 60, velocity: 100 },
      { at: 0.5, kind: 'on', note: 64, velocity: 90 },
      { at: 1, kind: 'off', note: 64, velocity: 90 },
      { at: 1, kind: 'off', note: 60, velocity: 100 },
    ])
  })

  it('puts a note-off before a note-on at the same instant, so a repeated note re-strikes', () => {
    expect(phraseEvents([note(60, 0.5, 0.5), note(60, 0, 0.5)]).map((e) => [e.at, e.kind])).toEqual(
      [
        [0, 'on'],
        [0.5, 'off'],
        [0.5, 'on'],
        [1, 'off'],
      ],
    )
  })

  it('treats a note-off one ulp past the next note-on as the same instant', () => {
    // 0.1 + 0.2 is 0.30000000000000004, not 0.3
    const events = phraseEvents([note(60, 0.3, 0.2), note(60, 0.1, 0.2)])
    expect(events.map((e) => e.kind)).toEqual(['on', 'off', 'on', 'off'])
  })

  it('plays a note shorter than the rounding grid on, then off', () => {
    const events = phraseEvents([note(60, 1, 1e-12)])
    expect(events.map((e) => [e.at, e.kind])).toEqual([
      [1, 'on'],
      [1, 'off'],
    ])
  })

  it('keeps a zero-length note on-then-off beside a note ending at the same instant', () => {
    const events = phraseEvents([note(60, 0, 1), note(60, 1, 0)])
    expect(events.map((e) => [e.at, e.kind])).toEqual([
      [0, 'on'],
      [1, 'off'],
      [1, 'on'],
      [1, 'off'],
    ])
  })
})

describe('phraseSeconds / captureSeconds', () => {
  it('a phrase lasts until its last note-off', () => {
    expect(phraseSeconds([note(60, 0, 2), note(62, 1, 0.25)])).toBe(2)
    expect(phraseSeconds([note(60, 0.5, 0.25), note(62, 1, 0.5)])).toBe(1.5)
  })

  it('records the phrase, its release tail (capped) and a margin', () => {
    const notes = [note(60, 0, 1)]
    expect(captureSeconds(notes, 0.4)).toBeCloseTo(1 + 0.4 + CAPTURE_MARGIN_SECONDS)
    expect(captureSeconds(notes, 20)).toBeCloseTo(
      1 + CAPTURE_TAIL_MAX_SECONDS + CAPTURE_MARGIN_SECONDS,
    )
    expect(captureSeconds(notes, -1)).toBeCloseTo(1 + CAPTURE_MARGIN_SECONDS)
  })
})

describe('playPhrase', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const events = phraseEvents([note(60, 0, 0.5), note(64, 0.25, 0.5)])

  it('plays every event at its offset from the start and resolves after the last', async () => {
    const played: [number, string, number][] = []
    const start = Date.now()
    const playback = playPhrase(events, (event: PhraseEvent) =>
      played.push([Date.now() - start, event.kind, event.note]),
    )
    let done = false
    void playback.done.then(() => {
      done = true
    })
    expect(played).toEqual([[0, 'on', 60]])
    await vi.advanceTimersByTimeAsync(249)
    expect(played).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(played).toEqual([
      [0, 'on', 60],
      [250, 'on', 64],
    ])
    await vi.advanceTimersByTimeAsync(500)
    expect(played).toEqual([
      [0, 'on', 60],
      [250, 'on', 64],
      [500, 'off', 60],
      [750, 'off', 64],
    ])
    expect(done).toBe(true)
  })

  it('cancel stops the remaining events and rejects done with the reason', async () => {
    const played: string[] = []
    const playback = playPhrase(events, (event) => played.push(`${event.kind}${event.note}`))
    await vi.advanceTimersByTimeAsync(300)
    playback.cancel(new Error('SuperCollider stopped'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(played).toEqual(['on60', 'on64'])
    await expect(playback.done).rejects.toThrow('SuperCollider stopped')
  })

  it('a throwing handler cancels the phrase with that error', async () => {
    const playback = playPhrase(events, (event) => {
      if (event.note === 64) throw new Error('boom')
    })
    await vi.advanceTimersByTimeAsync(1000)
    await expect(playback.done).rejects.toThrow('boom')
  })

  it('a handler that throws at 0 s leaves no timer armed for the later events', () => {
    const playback = playPhrase(events, () => {
      throw new Error('boom')
    })
    playback.done.catch(() => {})
    expect(vi.getTimerCount()).toBe(0)
  })
})
