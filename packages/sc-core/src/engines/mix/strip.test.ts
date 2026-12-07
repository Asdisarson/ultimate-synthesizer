import { describe, expect, it } from 'vitest'
import { ENGINE_IDS } from '../catalog.js'
import {
  applyStripPatch,
  DEFAULT_STRIP,
  defaultStrips,
  STRIP_LEVEL_MAX_DB,
  STRIP_LEVEL_MIN_DB,
  stripControls,
  stripPatchSchema,
} from './strip.js'

describe('channel strip state (#88)', () => {
  it('starts at unity: 0 dB, centred, neither muted nor soloed, one per engine', () => {
    expect(DEFAULT_STRIP).toEqual({
      levelDb: 0,
      pan: 0,
      mute: false,
      solo: false,
      sendReverb: 0,
      sendDelay: 0,
      sendDrive: 0,
      toBench: 0,
    })
    const strips = defaultStrips()
    expect(Object.keys(strips)).toEqual([...ENGINE_IDS])
    for (const id of ENGINE_IDS) expect(strips[id]).toEqual(DEFAULT_STRIP)
  })

  it('takes a patch of any of its fields and keeps the rest', () => {
    expect(applyStripPatch(DEFAULT_STRIP, { pan: -0.5 })).toEqual({ ...DEFAULT_STRIP, pan: -0.5 })
    expect(applyStripPatch(DEFAULT_STRIP, { mute: true, levelDb: -6 })).toEqual({
      ...DEFAULT_STRIP,
      mute: true,
      levelDb: -6,
    })
  })

  it('refuses a level outside −90..+6 dB, a pan outside −1..1, unknown or undefined fields', () => {
    expect(STRIP_LEVEL_MIN_DB).toBe(-90)
    expect(STRIP_LEVEL_MAX_DB).toBe(6)
    expect(stripPatchSchema.safeParse({ levelDb: 6.1 }).success).toBe(false)
    expect(stripPatchSchema.safeParse({ levelDb: -91 }).success).toBe(false)
    expect(stripPatchSchema.safeParse({ pan: 1.01 }).success).toBe(false)
    expect(stripPatchSchema.safeParse({ out: 0 }).success).toBe(false)
    expect(stripPatchSchema.safeParse({ pan: undefined }).success).toBe(false)
    expect(stripPatchSchema.safeParse({ levelDb: -90, pan: -1, solo: true }).success).toBe(true)
    expect(stripPatchSchema.safeParse({ sendReverb: 1.1 }).success).toBe(false)
    expect(stripPatchSchema.safeParse({ sendReverb: 0.5, sendDelay: 1 }).success).toBe(true)
  })
})

describe('strip controls: what each strip node is sent (#88)', () => {
  it('passes level, pan and the sends through and turns every strip on by default', () => {
    const controls = stripControls({
      ...defaultStrips(),
      fm: { ...DEFAULT_STRIP, levelDb: -12, pan: 0.25, sendDelay: 0.3 },
    })
    expect(controls.fm).toEqual({
      levelDb: -12,
      pan: 0.25,
      on: 1,
      sendReverb: 0,
      sendDelay: 0.3,
      sendDrive: 0,
      toBench: 0,
    })
    expect(controls.subtractive).toEqual({
      levelDb: 0,
      pan: 0,
      on: 1,
      sendReverb: 0,
      sendDelay: 0,
      sendDrive: 0,
      toBench: 0,
    })
  })

  it('turns a muted strip off', () => {
    const controls = stripControls({ ...defaultStrips(), fm: { ...DEFAULT_STRIP, mute: true } })
    expect(controls.fm.on).toBe(0)
    expect(controls.subtractive.on).toBe(1)
  })

  it('with any strip soloed, turns off every strip that is not soloed', () => {
    const controls = stripControls({
      ...defaultStrips(),
      fm: { ...DEFAULT_STRIP, solo: true },
      physical: { ...DEFAULT_STRIP, solo: true },
    })
    for (const id of ENGINE_IDS) {
      expect(controls[id].on).toBe(id === 'fm' || id === 'physical' ? 1 : 0)
    }
  })

  it('mute wins over solo: a soloed, muted strip stays off, and still silences the rest', () => {
    const controls = stripControls({
      ...defaultStrips(),
      fm: { ...DEFAULT_STRIP, solo: true, mute: true },
    })
    expect(controls.fm.on).toBe(0)
    expect(controls.subtractive.on).toBe(0)
  })
})
