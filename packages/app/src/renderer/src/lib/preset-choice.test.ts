import { defaultParams, ENGINES, getEngine, presetParams } from '@usyn/sc-core/engines'
import { describe, expect, it, vi } from 'vitest'
import {
  checkPresetName,
  choosePreset,
  commandError,
  deletePreset,
  INIT_OPTION,
  isPresetDirty,
  modeAfterRefusal,
  optionValue,
  presetCommand,
  savePreset,
  saveTarget,
  shownPreset,
  takePick,
} from './preset-choice.js'

const fm = getEngine('fm')
const defaults = defaultParams(fm)
const bell = fm.presets[1]?.name as string
const NONE = { name: null, factory: false, dirty: false }

describe('shownPreset', () => {
  it('reads what main says is current: Init (null) before the snapshot and when no preset is current', () => {
    expect(shownPreset(undefined)).toBeNull()
    expect(shownPreset(NONE)).toBeNull()
  })

  it('reads the preset main names, even at the defaults — a user preset saved right after Init is that preset, not Init', () => {
    expect(shownPreset({ name: bell, factory: true, dirty: true })).toBe(bell)
    expect(shownPreset({ name: 'Flat', factory: false, dirty: false })).toBe('Flat')
  })
})

describe('isPresetDirty', () => {
  it('a named preset is as dirty as main says', () => {
    const params = presetParams(fm, fm.presets[1] as never)
    expect(isPresetDirty(fm, { name: bell, factory: true, dirty: false }, params)).toBe(false)
    expect(isPresetDirty(fm, { name: bell, factory: true, dirty: true }, params)).toBe(true)
  })

  it('Init is dirty once any param is off its default', () => {
    expect(isPresetDirty(fm, NONE, defaults)).toBe(false)
    expect(isPresetDirty(fm, NONE, { ...defaults, index: defaults.index === 1 ? 2 : 1 })).toBe(true)
    expect(isPresetDirty(fm, undefined, undefined)).toBe(false)
  })

  it('no factory preset sits at its engine’s defaults, so Init and a factory preset never look alike', () => {
    for (const engine of ENGINES) {
      for (const preset of engine.presets) {
        expect(isPresetDirty(engine, NONE, presetParams(engine, preset))).toBe(true)
      }
    }
  })
})

describe('saveTarget', () => {
  it('Save overwrites the current user preset — the name main reports, never the select’s', () => {
    expect(saveTarget({ name: 'Mine', factory: false, dirty: true })).toBe('Mine')
  })

  it('on a factory preset or Init there is nothing to overwrite: Save becomes Save as (null)', () => {
    expect(saveTarget({ name: bell, factory: true, dirty: true })).toBeNull()
    expect(saveTarget(NONE)).toBeNull()
    expect(saveTarget(undefined)).toBeNull()
  })
})

describe('checkPresetName', () => {
  it('a new name is saved trimmed', () => {
    expect(checkPresetName(fm, '  Night Bell ', [])).toEqual({ kind: 'new', name: 'Night Bell' })
  })

  it('a user preset’s name in any case asks to replace that preset (its own spelling kept for the confirm)', () => {
    expect(checkPresetName(fm, 'night bell', ['Other', 'Night Bell'])).toEqual({
      kind: 'replace',
      name: 'night bell',
      existing: 'Night Bell',
    })
  })

  it('a factory name, in any case, is refused with a reason — never sent to main', () => {
    const result = checkPresetName(fm, bell.toUpperCase(), [])
    expect(result.kind).toBe('invalid')
    expect(result.kind === 'invalid' && result.message).toMatch(/factory/i)
  })

  it('a name that looks like a factory one (Greek \u0392 for B) is refused, naming the factory preset (#41)', () => {
    const result = checkPresetName(fm, '\u0392ell', [])
    expect(result).toEqual({
      kind: 'invalid',
      message: `“\u0392ell” looks like the factory preset “${bell}” — pick another name`,
    })
  })

  it('invisible characters are stripped before the name is checked (#41)', () => {
    expect(checkPresetName(fm, 'Night\u200b Bell\u202e', [])).toEqual({
      kind: 'new',
      name: 'Night Bell',
    })
  })

  it('a lookalike of another user preset is refused inline, as main refuses it (#41 review)', () => {
    expect(checkPresetName(fm, 'Night BeII', ['Night Bell'])).toEqual({
      kind: 'invalid',
      message: '“Night BeII” looks like your preset “Night Bell” — pick another name',
    })
    // The preset itself, in another case, is a replace, as before.
    expect(checkPresetName(fm, 'NIGHT BELL', ['Night Bell'])).toMatchObject({ kind: 'replace' })
    // Even beside a lookalike stored before the rule: overwriting adds no name.
    expect(checkPresetName(fm, 'Night Bell', ['Night BeIl', 'Night Bell'])).toEqual({
      kind: 'replace',
      name: 'Night Bell',
      existing: 'Night Bell',
    })
  })

  it('an empty, too long or multi-line name is refused with the reason', () => {
    for (const bad of ['', '   ', 'x'.repeat(65), 'a\nb']) {
      const result = checkPresetName(fm, bad, [])
      expect(result.kind).toBe('invalid')
      expect(result.kind === 'invalid' && result.message.length).toBeGreaterThan(0)
    }
  })
})

describe('presetCommand', () => {
  it('loads a named preset through main’s preset store (it works with SC off)', () => {
    expect(presetCommand(fm, bell)).toEqual({
      op: 'presets',
      action: 'load',
      engine: 'fm',
      name: bell,
    })
  })

  it('Init is main’s own op: defaults and no current preset, in one change', () => {
    expect(presetCommand(fm, null)).toEqual({ op: 'presets', action: 'init', engine: 'fm' })
  })
})

function deps() {
  const calls: unknown[] = []
  return {
    calls,
    editor: {
      flush: vi.fn(() => {
        calls.push('flush')
      }),
    },
    send: vi.fn(async (cmd: unknown) => {
      calls.push(['send', cmd])
    }),
  }
}

describe('choosePreset', () => {
  it('Init first sends what the editor holds back, then main’s init op — never a stale preset name left behind (#27 note)', async () => {
    const d = deps()
    await choosePreset(fm, null, d)
    expect(d.calls).toEqual(['flush', ['send', { op: 'presets', action: 'init', engine: 'fm' }]])
  })

  it('a preset load first sends what the editor holds back, so no queued knob value lands after it', async () => {
    const d = deps()
    await choosePreset(fm, bell, d)
    expect(d.calls).toEqual([
      'flush',
      ['send', { op: 'presets', action: 'load', engine: 'fm', name: bell }],
    ])
  })
})

describe('savePreset / deletePreset', () => {
  it('a save first sends the knob values still waiting for their frame, so the preset holds the last move', async () => {
    const d = deps()
    await savePreset(fm, 'Mine', d)
    expect(d.calls).toEqual([
      'flush',
      ['send', { op: 'presets', action: 'save', engine: 'fm', name: 'Mine' }],
    ])
  })

  it('a delete names the engine and the preset', async () => {
    const d = deps()
    await deletePreset(fm, 'Mine', d)
    expect(d.calls).toEqual([
      ['send', { op: 'presets', action: 'delete', engine: 'fm', name: 'Mine' }],
    ])
  })
})

describe('takePick', () => {
  it('reads the picked preset (Init as null) and lets go of focus, so later keys never reach the select', () => {
    const blur = vi.fn()
    expect(takePick({ value: optionValue(bell), blur })).toBe(bell)
    expect(takePick({ value: INIT_OPTION, blur })).toBeNull()
    expect(blur).toHaveBeenCalledTimes(2)
  })

  it('no preset name can pass for Init: a user preset called like the Init option is still that preset', () => {
    const blur = vi.fn()
    expect(optionValue(null)).toBe(INIT_OPTION)
    expect(optionValue(INIT_OPTION)).not.toBe(INIT_OPTION)
    expect(takePick({ value: optionValue(INIT_OPTION), blur })).toBe(INIT_OPTION)
  })
})

describe('commandError', () => {
  it('reads main’s reason without Electron’s IPC wrapper', () => {
    const wrapped = new Error(
      "Error invoking remote method 'sc:engine': Error: user presets are read-only this session",
    )
    expect(commandError(wrapped)).toBe('user presets are read-only this session')
    expect(commandError(new Error('plain'))).toBe('plain')
    expect(commandError('text')).toBe('text')
  })
})

describe('modeAfterRefusal', () => {
  it('a refused save-as keeps its field and the typed name, with main’s reason', () => {
    const naming = { kind: 'naming', draft: 'My Pad', problem: null } as const
    expect(modeAfterRefusal(naming, 'presets file is read-only')).toEqual({
      kind: 'naming',
      draft: 'My Pad',
      problem: 'presets file is read-only',
    })
  })

  it('any other refused action returns to idle', () => {
    expect(modeAfterRefusal({ kind: 'replace', existing: 'Mine' }, 'locked')).toEqual({
      kind: 'idle',
    })
    expect(modeAfterRefusal({ kind: 'delete', name: 'Mine' }, 'locked')).toEqual({ kind: 'idle' })
    expect(modeAfterRefusal({ kind: 'idle' }, 'locked')).toEqual({ kind: 'idle' })
  })
})
