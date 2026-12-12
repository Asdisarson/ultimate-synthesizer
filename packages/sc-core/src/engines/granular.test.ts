import { describe, expect, it } from 'vitest'
import { getEngine, LAG_PARAM } from './catalog.js'
import { GRANULAR_BODY } from './defs/granular.js'
import { engineSynthDefs } from './synthdefs.js'

/**
 * The usyn-granular SynthDef's shape. How it sounds (grain density, pitch,
 * extremes) is proven on real SC in granular.integration.test.ts; how the rack
 * gives it a sample beside the sampler, in sampler.test.ts.
 */

const squash = (code: string) => code.replace(/\s+/g, '')
const word = (id: string) => new RegExp(`(?<![\\w\\\\])${id}(?!\\w)`)

describe('the usyn-granular SynthDef', () => {
  it('is installed, built from the granular body, and reads a sample buffer', () => {
    const def = engineSynthDefs().find((d) => d.name === 'usyn-granular')
    expect(def?.engine).toBe('granular')
    expect(def?.code).toContain(GRANULAR_BODY)
    expect(def?.code).toContain('var buf = \\buf.kr(0);')
  })

  it('never a backslash symbol or a backtick inside the TS string', () => {
    expect(GRANULAR_BODY).not.toContain('\\')
    expect(GRANULAR_BODY).not.toContain('`')
  })

  it('never redeclares a control: no body var shadows a param or reserved control', () => {
    const declared = [...GRANULAR_BODY.matchAll(/var (\w+)/g)].map((m) => m[1])
    const controls = [
      ...getEngine('granular').params.map((p) => p.id),
      'freq',
      'gate',
      'amp',
      'bend',
      'mod',
      'out',
      'pan',
      'buf',
      'bendRange',
    ]
    for (const name of declared) expect(controls, name).not.toContain(name)
  })

  it('fires grains at `density` per second into a stereo GrainBuf of `size` seconds', () => {
    // Density, unless Lock (#198) is on: then the note's frequency times the ratio.
    expect(squash(GRANULAR_BODY)).toContain(
      squash('var grains = Select.kr(lock, [density, pitchRate]); var trig = Impulse.ar(grains);'),
    )
    expect(squash(GRANULAR_BODY)).toContain(
      squash('var pitchRate = (freq * (bend * bendRange).midiratio * lockRatio).min(100 / size);'),
    )
    expect(squash(GRANULAR_BODY)).toContain(
      squash('GrainBuf.ar(2, trig, size, buf, rate * jitter, pos, 2, grainPan)'),
    )
  })

  it('pitches grains by the note over the root, bent, with ± pitchJitter st per grain', () => {
    expect(squash(GRANULAR_BODY)).toContain(
      squash('var rate = (freq / root.midicps) * ((bend * bendRange).midiratio);'),
    )
    // GrainBuf scales its rate by the file's sample rate itself: a second
    // BufRateScale on the rate would detune every sample not at the server's rate.
    expect(GRANULAR_BODY.match(/BufRateScale/g)).toHaveLength(1) // the scan playhead's only
    expect(squash(GRANULAR_BODY)).toContain(
      squash('var jitter = TRand.ar(pitchJitter.neg, pitchJitter, trig).midiratio;'),
    )
  })

  it('places grains at position + a scan playhead + ± spray/2 (the mod wheel adds up to 0.5), wrapped', () => {
    const body = squash(GRANULAR_BODY)
    expect(body).toContain(squash('var frames = BufFrames.kr(buf).max(1);'))
    expect(body).toContain(squash('Phasor.ar(0, (scan * BufRateScale.kr(buf)) / frames, 0, 1)'))
    expect(body).toContain(squash('(spray + (mod * 0.5)).clip(0, 1)'))
    expect(body).toContain(
      squash('(position + head + (TRand.ar(-0.5, 0.5, trig) * width)).wrap(0, 1)'),
    )
  })

  it('spreads each grain ± spread around the voice pan, clipped to the field', () => {
    expect(squash(GRANULAR_BODY)).toContain(
      squash('(pan + TRand.ar(spread.neg, spread, trig)).clip(-1, 1)'),
    )
  })

  it('evens out the loudness of overlapping grains, and frees the voice through the gated ADSR', () => {
    expect(squash(GRANULAR_BODY)).toContain(squash('1 / ((grains * size).max(1).sqrt)'))
    expect(GRANULAR_BODY).toContain(
      'EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2)',
    )
    expect(GRANULAR_BODY).toMatch(/Out\.ar\(out, sig\);$/)
  })

  it('reads every granular param — no dead knob', () => {
    for (const param of getEngine('granular').params) {
      if (param.id === LAG_PARAM) continue // the preamble reads it, not the body
      expect(GRANULAR_BODY, param.id).toMatch(word(param.id))
    }
  })
})
