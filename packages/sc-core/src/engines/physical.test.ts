import { describe, expect, it } from 'vitest'
import type { OscMessage } from '../osc/types.js'
import { BufnumAllocator, createEffectNodeIdAllocator } from '../server/allocators.js'
import { createSessionBuses } from '../server/layout.js'
import type { BufferInfo } from '../server/sc-server.js'
import type { RecordingResult, ScSessionEvents, SessionState } from '../session.js'
import { TypedEmitter } from '../util/typed-emitter.js'
import { getEngine, LAG_PARAM, synthDefNames } from './catalog.js'
import { BAR_BODY, FREE_BAR_RATIOS, STRING_BODY, TUBE_BODY, TUBE_MAX_HZ } from './defs/physical.js'
import { DEFAULT_MASTER_SECTION, type MasterPatch, type MasterSection } from './mix/master.js'
import { EngineRack, type RackPort } from './rack.js'
import { engineSynthDefs, type SynthDefFailure } from './synthdefs.js'

/**
 * The physical engine's three SynthDef bodies (#17): what each model reads and
 * the safety lines a reviewer would otherwise have to hear to check — the voice
 * frees itself, the tube's loop is in tune and non-inverting, its pitch is
 * capped. How they sound is proven on real SC in physical.integration.test.ts.
 */

const BODIES = {
  'usyn-phys-string': STRING_BODY,
  'usyn-phys-bar': BAR_BODY,
  'usyn-phys-tube': TUBE_BODY,
} as const
const entries = Object.entries(BODIES)

const word = (id: string) => new RegExp(`(?<![\\w\\\\])${id}(?!\\w)`)
/** Whitespace-insensitive "contains". */
const squash = (code: string) => code.replace(/\s+/g, '')

describe('the physical engine’s SynthDefs', () => {
  it('installs one SynthDef per model, in model order', () => {
    const defs = engineSynthDefs().filter((def) => def.engine === 'physical')
    expect(defs.map((def) => def.name)).toEqual([...synthDefNames(getEngine('physical'))])
    for (const def of defs) {
      expect(def.code.startsWith(`SynthDef("${def.name}", {`)).toBe(true)
      expect(def.code).toContain(BODIES[def.name as keyof typeof BODIES])
    }
  })

  it.each(entries)(
    '%s: never a backslash symbol or a backtick inside the TS string',
    (_n, body) => {
      // `\noise` would become a newline + "oise"; a `[…] Ref literal would end the template.
      expect(body).not.toContain('\\')
      expect(body).not.toContain('`')
    },
  )

  it.each(entries)('%s: the voice frees itself through the gated ADSR', (_n, body) => {
    expect(body).toContain(
      'EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2)',
    )
  })

  it.each(entries)('%s: pitch follows the bend wheel × bendRange', (_n, body) => {
    expect(squash(body)).toContain(squash('freq * (bend * bendRange).midiratio'))
  })

  it.each(entries)('%s: the mod wheel lifts brightness by up to 0.5 (the macro)', (_n, body) => {
    expect(squash(body)).toContain(squash('(brightness + (mod * 0.5)).clip(0, 1)'))
  })

  it.each(entries)('%s: writes amp × level, panned, to out', (_n, body) => {
    expect(body).toMatch(/Out\.ar\(out, Pan2\.ar\(.*\* amp\) \* level\.dbamp, pan\)\);$/)
  })

  it('every param but the model selector is read by some model — no dead knob', () => {
    const all = entries.map(([, body]) => body).join('\n')
    for (const param of getEngine('physical').params) {
      if (param.id === LAG_PARAM) continue // the preamble reads it
      if (param.id === 'model') continue // it picks the SynthDef at /s_new; no body reads it
      expect(all, param.id).toMatch(word(param.id))
    }
  })

  it.each([
    ['usyn-phys-string', ['brightness', 'decayTime', 'damping', 'noise']],
    ['usyn-phys-bar', ['material', 'brightness', 'decayTime', 'damping', 'noise']],
    ['usyn-phys-tube', ['breath', 'brightness', 'damping', 'noise']],
  ] as const)('%s reads its own params', (name, ids) => {
    for (const id of ids) expect(BODIES[name], id).toMatch(word(id))
  })
})

describe('the plucked string', () => {
  it('is a Pluck fed once by a noise burst, decaying over decayTime with damping as its loss', () => {
    expect(STRING_BODY).toMatch(
      /Pluck\.ar\(excite, Impulse\.kr\(0\), 0\.05, period, decayTime, coef\)/,
    )
    expect(STRING_BODY).toMatch(/var coef = damping \* 0\.9;/)
  })

  it('takes the loss filter’s phase delay at f0 off the loop, so damping does not flatten it', () => {
    // sc-reply-facts fact 6: a OnePole in the loop goes flat by its phase delay.
    expect(squash(STRING_BODY)).toContain(squash('(coef * w.sin).atan2(1 - (coef * w.cos)) / w'))
    expect(squash(STRING_BODY)).toContain(squash('(pitch.reciprocal - (lag * SampleDur.ir))'))
  })

  it('keeps the period inside Pluck’s 0.05 s delay line', () => {
    expect(squash(STRING_BODY)).toMatch(/\.clip\(20,/)
  })

  it('frees a held note once it has rung out', () => {
    expect(STRING_BODY).toContain('DetectSilence.ar(sig, doneAction: 2);')
  })
})

describe('the struck bar', () => {
  it('blends its modes from harmonic (material 0) to free-bar ratios (material 1)', () => {
    expect(FREE_BAR_RATIOS).toEqual([1, 2.756, 5.404, 8.933, 13.34, 18.64])
    expect(BAR_BODY).toContain(`[${FREE_BAR_RATIOS.join(', ')}]`)
    expect(squash(BAR_BODY)).toContain(
      squash(`harmonic + (material * ([${FREE_BAR_RATIOS.join(', ')}] - harmonic))`),
    )
  })

  it('rings a DynKlank (a Ref, not a backtick literal) from a Decay2 strike', () => {
    expect(BAR_BODY).toMatch(/DynKlank\.ar\(Ref\(\[ratios, /)
    expect(BAR_BODY).toMatch(/Decay2\.ar\(Impulse\.ar\(0\)/)
  })

  it('mutes every mode at or above 0.45 × the sample rate (no aliased partials)', () => {
    expect(squash(BAR_BODY)).toContain(squash('((ratios * pitch) < (SampleRate.ir * 0.45))'))
  })

  it('frees a held note once it has rung out', () => {
    expect(BAR_BODY).toContain('DetectSilence.ar(sig, doneAction: 2);')
  })
})

describe('the blown tube', () => {
  it('is a LocalIn → DelayC → loss filter → tanh → LocalOut loop, one block shorter', () => {
    expect(TUBE_BODY).toContain('LocalIn.ar(1)')
    expect(TUBE_BODY).toContain('LocalOut.ar(wave);')
    expect(TUBE_BODY).toMatch(/DelayC\.ar\(LocalIn\.ar\(1\), 0\.05, delay\)/)
    expect(squash(TUBE_BODY)).toContain(squash('(pitch.reciprocal - ControlDur.ir)'))
  })

  it('feeds the bore back with a positive sign (an inverted loop sounds an octave low)', () => {
    // sc-reply-facts fact 6, case C: `(… − bore·0.9).tanh` plays f/2.
    expect(squash(TUBE_BODY)).toContain(squash('((bore * gain) + turbulence + chiff).tanh'))
    expect(squash(TUBE_BODY)).not.toMatch(/-\(?bore/)
    expect(TUBE_BODY).not.toMatch(/bore[^;]*\.neg/)
  })

  it('takes the loss filter’s phase delay at f0 off the delay line', () => {
    expect(squash(TUBE_BODY)).toContain(squash('(loss * w.sin).atan2(1 - (loss * w.cos)) / w'))
    expect(squash(TUBE_BODY)).toContain(
      squash('((pitch.reciprocal - ControlDur.ir) - (lag * SampleDur.ir)).max(SampleDur.ir)'),
    )
  })

  it('blocks DC inside the loop (a positive loop otherwise latches to a silent DC level)', () => {
    expect(TUBE_BODY).toMatch(/LeakDC\.ar\(OnePole\.ar\(DelayC\.ar\(/)
  })

  it(`caps its pitch at ${TUBE_MAX_HZ} Hz (the one-block feedback delay's ceiling)`, () => {
    expect(TUBE_MAX_HZ).toBe(600)
    expect(squash(TUBE_BODY)).toContain(squash(`.clip(20, ${TUBE_MAX_HZ})`))
  })

  it('oscillates only while breath drives the loop gain past 1', () => {
    expect(squash(TUBE_BODY)).toContain(squash('var pressure = breath * env;'))
    expect(squash(TUBE_BODY)).toContain(squash('var gain = 0.97 + (pressure * 0.4);'))
  })
})

/** A ready session that records the SynthDef of every `/s_new`. */
class ReadyPort extends TypedEmitter<ScSessionEvents> implements RackPort {
  readonly state: SessionState = 'ready'
  readonly spawned: string[] = []
  readonly bufnums = new BufnumAllocator()
  readonly buses = createSessionBuses(2)
  readonly effectNodeIds = createEffectNodeIdAllocator()
  async synthsIn(): Promise<readonly { node: number; def: string }[]> {
    return []
  }

  constructor(readonly synthDefFailures: readonly SynthDefFailure[]) {
    super()
  }

  sNew(def: string): void {
    if (
      def.startsWith('usyn-return-') ||
      ['usyn-lfo', 'usyn-follower', 'usyn-macro', 'usyn-assign'].includes(def)
    )
      return // the returns and the modulation (#91, #92): not the voices
    this.spawned.push(def)
  }

  nSet(): void {}

  sendBundle(): number {
    return 1
  }

  record(): Promise<RecordingResult> {
    return Promise.reject(new Error('no recorder here'))
  }

  setMasterSection(patch: MasterPatch): MasterSection {
    return { ...DEFAULT_MASTER_SECTION, ...patch }
  }

  /** The rack's default wavetable install: every buffer command settles as on an instant `/done`. */
  async bufferCommand(_msg: OscMessage): Promise<void> {}

  /** No resource dir and no audio dir: the sample engines stay unplayable (sampler.test.ts plays them). */
  readonly audioDir = '/nonexistent/usyn-audio'
  readonly resourceDir: string | null = null

  async bufferInfo(bufnum: number): Promise<BufferInfo> {
    return { bufnum, frames: 0, channels: 0, sampleRate: 0 }
  }
}

describe('a physical model whose SynthDef failed to install', () => {
  it('is unavailable on its own: the other models, installed by default, still play', () => {
    const port = new ReadyPort([{ def: 'usyn-phys-tube', error: "Message 'ar' not understood" }])
    const rack = new EngineRack() // the default def list: every body synthdefs.ts installs
    try {
      rack.attach(port)
      rack.select('physical')
      rack.setParams({ model: 2 })
      expect(rack.noteOn(48, 100, 'kbd')).toBeNull()
      expect(rack.snapshot().unavailable.physical).toMatch(/usyn-phys-tube.*'ar' not understood/)
      for (const model of [0, 1]) {
        rack.setParams({ model })
        expect(rack.snapshot().unavailable.physical).toBeUndefined()
        expect(rack.noteOn(60 + model, 100, 'kbd')).not.toBeNull()
      }
      expect(port.spawned).toEqual(['usyn-phys-string', 'usyn-phys-bar'])
    } finally {
      rack.dispose()
    }
  })
})
