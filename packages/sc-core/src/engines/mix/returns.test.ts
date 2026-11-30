import { describe, expect, it } from 'vitest'
import {
  applyDelayPatch,
  applyReverbPatch,
  DEFAULT_RETURNS,
  DELAY_MAX_SECONDS,
  delayPatchSchema,
  delaySeconds,
  delayTimeHeld,
  reverbPatchSchema,
  storedReturns,
} from './returns.js'

describe('returns state (#91)', () => {
  it('starts with a FreeVerb room and an eighth-note delay, both at 0 dB', () => {
    expect(DEFAULT_RETURNS.reverb).toEqual({
      type: 'freeverb',
      size: 0.6,
      damp: 0.5,
      levelDb: 0,
      duck: 0,
    })
    expect(DEFAULT_RETURNS.delay).toMatchObject({ division: '1/8', pingPong: false, levelDb: 0 })
  })

  it('takes patches and keeps the rest', () => {
    expect(applyReverbPatch(DEFAULT_RETURNS.reverb, { type: 'gverb', size: 0.9 })).toEqual({
      ...DEFAULT_RETURNS.reverb,
      type: 'gverb',
      size: 0.9,
    })
    expect(applyDelayPatch(DEFAULT_RETURNS.delay, { division: '1/4d', pingPong: true })).toEqual({
      ...DEFAULT_RETURNS.delay,
      division: '1/4d',
      pingPong: true,
    })
  })

  it('refuses an unknown reverb type, a bad division, feedback past 0.9, or unknown fields', () => {
    expect(reverbPatchSchema.safeParse({ type: 'plate' }).success).toBe(false)
    expect(reverbPatchSchema.safeParse({ size: 1.5 }).success).toBe(false)
    expect(reverbPatchSchema.safeParse({ roomsize: 1 }).success).toBe(false)
    expect(delayPatchSchema.safeParse({ division: '1/5' }).success).toBe(false)
    expect(delayPatchSchema.safeParse({ feedback: 0.95 }).success).toBe(false)
    expect(delayPatchSchema.safeParse({ division: '1/16t', feedback: 0.9 }).success).toBe(true)
  })
})

describe('delaySeconds (#91)', () => {
  it('is the division’s length at the tempo: an eighth at 120 BPM is 250 ms, a dotted quarter 750', () => {
    expect(delaySeconds('1/8', 120)).toBeCloseTo(0.25)
    expect(delaySeconds('1/4d', 120)).toBeCloseTo(0.75)
    expect(delaySeconds('1/4', 60)).toBeCloseTo(1)
  })

  it('never exceeds the return’s longest delay, nor drops to nothing', () => {
    expect(delaySeconds('1/1', 20)).toBe(DELAY_MAX_SECONDS)
    expect(delaySeconds('1/32t', 990)).toBeGreaterThan(0)
  })

  it('freeze and brake (#185, #186): both off by default, patched as booleans; the store never keeps a brake; either holds the delay’s time', () => {
    expect(DEFAULT_RETURNS.delay).toMatchObject({ freeze: false, brake: false })
    const braking = applyDelayPatch(DEFAULT_RETURNS.delay, { brake: true, freeze: true })
    expect(braking).toMatchObject({ brake: true, freeze: true })
    expect(() => delayPatchSchema.parse({ freeze: 1 })).toThrow()
    const returns = { ...DEFAULT_RETURNS, delay: braking }
    expect(storedReturns(returns).delay).toMatchObject({ brake: false, freeze: true })
    // Nothing to strip: the same object.
    expect(storedReturns(DEFAULT_RETURNS)).toBe(DEFAULT_RETURNS)
    expect(delayTimeHeld(DEFAULT_RETURNS.delay)).toBe(false)
    expect(delayTimeHeld({ ...DEFAULT_RETURNS.delay, freeze: true })).toBe(true)
    expect(delayTimeHeld({ ...DEFAULT_RETURNS.delay, brake: true })).toBe(true)
  })
})
