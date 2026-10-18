import { defaultParams, ENGINES, getEngine, presetParams } from '@usyn/sc-core/engines'
import { describe, expect, it, vi } from 'vitest'
import { choosePreset, INIT_OPTION, presetCommand, shownPreset, takePick } from './preset-choice.js'

const fm = getEngine('fm')
const defaults = defaultParams(fm)
const bell = fm.presets[1]?.name as string

describe('shownPreset', () => {
  it('reads Init (null) while every param is at its default, whatever preset was loaded last', () => {
    expect(shownPreset(fm, undefined, undefined)).toBeNull()
    expect(shownPreset(fm, { name: null, factory: false, dirty: false }, defaults)).toBeNull()
    expect(shownPreset(fm, { name: bell, factory: true, dirty: true }, defaults)).toBeNull()
  })

  it('reads the preset main last loaded once the params are off the defaults', () => {
    const params = presetParams(fm, fm.presets[1] as never)
    expect(shownPreset(fm, { name: bell, factory: true, dirty: false }, params)).toBe(bell)
    // Turned off it, it still reads that preset (the dirty dot is the preset bar's, #30).
    const turned = { ...params, index: params.index === 1 ? 2 : 1 }
    expect(shownPreset(fm, { name: bell, factory: true, dirty: true }, turned)).toBe(bell)
    expect(shownPreset(fm, { name: null, factory: false, dirty: false }, turned)).toBeNull()
  })

  it('never mistakes a factory preset for Init: none of the 21 sits at its engine’s defaults', () => {
    for (const engine of ENGINES) {
      for (const preset of engine.presets) {
        const status = { name: preset.name, factory: true, dirty: false }
        expect(shownPreset(engine, status, presetParams(engine, preset))).toBe(preset.name)
      }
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
})

describe('choosePreset', () => {
  function deps() {
    const calls: unknown[] = []
    return {
      calls,
      editor: {
        flush: vi.fn(() => {
          calls.push('flush')
        }),
        setAll: vi.fn((engine: string, params: Readonly<Record<string, number>>) => {
          calls.push(['setAll', engine, params])
        }),
      },
      send: vi.fn(async (cmd: unknown) => {
        calls.push(['send', cmd])
      }),
    }
  }

  it('Init sets every param back to its default through the param editor (its sends and echoes are counted), never straight to main', async () => {
    const d = deps()
    await choosePreset(fm, null, d)
    expect(d.calls).toEqual([['setAll', 'fm', defaults]])
    expect(d.send).not.toHaveBeenCalled()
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

describe('takePick', () => {
  it('reads the picked preset (Init as null) and lets go of focus, so later keys never reach the select', () => {
    const blur = vi.fn()
    expect(takePick({ value: bell, blur })).toBe(bell)
    expect(takePick({ value: INIT_OPTION, blur })).toBeNull()
    expect(blur).toHaveBeenCalledTimes(2)
  })
})
