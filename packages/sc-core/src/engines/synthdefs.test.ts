import { describe, expect, it } from 'vitest'
import {
  ENGINE_IDS,
  ENGINES,
  type EngineDef,
  getEngine,
  LAG_PARAM,
  synthDefNames,
} from './catalog.js'
import { ADDITIVE_BODY } from './defs/additive.js'
import { FM_BODY } from './defs/fm.js'
import { INSERT_BODIES } from './defs/inserts.js'
import { ORGAN_BODY } from './defs/organ.js'
import { SUBTRACTIVE_BODY, subtractiveBody } from './defs/subtractive.js'
import { MAX_UNISON, unisonPositions, unisonStack } from './defs/unison.js'
import { VOWEL_BODY } from './defs/vowel.js'
import { WAVETABLE_BODY } from './defs/wavetable.js'
import {
  INSERT_TYPES,
  insertDefName,
  insertParamSpecs,
  RESONATOR_RATIO_SETS,
  RESONATOR_RATIOS,
} from './mix/inserts.js'
import { LFO_SHAPES } from './mix/modulation.js'
import {
  buildInstallCode,
  controlPreamble,
  engineSynthDefs,
  GATE_LATCH,
  GLIDE_LAG,
  INSTALL_REPLY_PREFIX,
  insertSynthDefs,
  isLagged,
  MAX_SYNTHDEF_BYTES,
  modulationSynthDefs,
  parseInstallReply,
  returnSynthDefs,
  type SynthDefSource,
} from './synthdefs.js'

const ALWAYS_RESERVED = ['freq', 'gate', 'amp', 'bend', 'mod', 'out', 'pan']
/** The one preamble line that is more than a plain NamedControl. */
const LATCHED_GATE = 'var gate = \\gate.kr(1) + Impulse.kr(0);'
/**
 * The other: the note's pitch, lagged by the glide time in the MIDI-note
 * domain (49.3), starting at `glideFrom` (Hz) when the rack sets one.
 */
const GLIDE_CONTROLS = ['var glide = \\glide.kr(0);', 'var glideFrom = \\glideFrom.kr(0);']
const LAGGED_FREQ =
  'var freq = VarLag.kr(\\freq.kr(440).cpsmidi, glide, 0, \\lin, Select.kr(glideFrom > 0, [\\freq.kr(440).cpsmidi, glideFrom.cpsmidi])).midicps;'

function balanced(code: string): boolean {
  const pairs: Record<string, string> = { ')': '(', '}': '{', ']': '[' }
  const stack: string[] = []
  for (const ch of code) {
    if (ch === '(' || ch === '{' || ch === '[') stack.push(ch)
    else if (ch in pairs && stack.pop() !== pairs[ch]) return false
  }
  return stack.length === 0
}

const word = (id: string) => new RegExp(`(?<![\\w\\\\])${id}(?!\\w)`)

describe('controlPreamble', () => {
  it.each(ENGINES.map((engine) => [engine.id, engine] as const))(
    '%s: declares a NamedControl for every catalog param and reserved control',
    (_id, engine) => {
      const preamble = controlPreamble(engine)
      for (const p of engine.params) expect(preamble).toContain(`\\${p.id}.kr(`)
      for (const id of ALWAYS_RESERVED) expect(preamble).toContain(`\\${id}.kr(`)
    },
  )

  it('adds buf only for sample engines and the wavetable controls only for wavetable engines', () => {
    expect(controlPreamble(getEngine('sampler'))).toContain('\\buf.kr(')
    expect(controlPreamble(getEngine('granular'))).toContain('\\buf.kr(')
    expect(controlPreamble(getEngine('subtractive'))).not.toContain('\\buf.kr(')
    const wavetable = controlPreamble(getEngine('wavetable'))
    expect(wavetable).toContain('\\tableBase.kr(')
    expect(wavetable).toContain('\\numTables.kr(')
    expect(controlPreamble(getEngine('fm'))).not.toContain('\\tableBase.kr(')
  })

  it('renders each control’s catalog default and the catalog bend range', () => {
    const preamble = controlPreamble(getEngine('subtractive'))
    expect(preamble).toContain('var cutoff = \\cutoff.kr(2000).lag(slew);')
    expect(preamble).toContain('var envAmt = \\envAmt.kr(0.3).lag(slew);')
    expect(preamble).toContain('var level = \\level.kr(0).lag(slew);')
    expect(preamble).toContain(LATCHED_GATE)
    expect(preamble).toContain('var bendRange = 2;')
  })

  it('lags every knob that retunes a sounding voice by the engine’s Lag, and nothing else', () => {
    for (const engine of ENGINES) {
      const lines = controlPreamble(engine).split('\n')
      for (const param of engine.params) {
        const line = lines.find((l) => l.startsWith(`var ${param.id} = `)) as string
        expect(line.endsWith(`.lag(${LAG_PARAM});`), `${engine.id}.${param.id}`).toBe(
          isLagged(param),
        )
      }
    }
    const lagged = (engine: EngineDef['id'], id: string) =>
      isLagged(getEngine(engine).params.find((p) => p.id === id) as EngineDef['params'][number])
    expect(lagged('subtractive', 'cutoff')).toBe(true)
    expect(lagged('subtractive', 'level')).toBe(true)
    expect(lagged('subtractive', 'sync')).toBe(false) // a switch
    expect(lagged('subtractive', 'unison')).toBe(false) // a note-on count
    expect(lagged('physical', 'model')).toBe(false) // a pick
    expect(lagged('subtractive', LAG_PARAM)).toBe(false) // the Lag's own time
    // A pick, a switch and a note-on count are read as sent.
    const subtractive = controlPreamble(getEngine('subtractive'))
    expect(subtractive).toContain('var sync = \\sync.kr(0);')
    expect(subtractive).toContain('var unison = \\unison.kr(2);')
  })

  it('declares the Lag’s own control, unlagged, before any declaration that reads it', () => {
    for (const engine of ENGINES) {
      const lines = controlPreamble(engine).split('\n')
      const own = lines.findIndex((l) => l.startsWith(`var ${LAG_PARAM} = `))
      expect(lines[own], engine.id).toBe(`var ${LAG_PARAM} = \\${LAG_PARAM}.kr(0.03);`)
      expect(own, engine.id).toBeLessThan(lines.findIndex((l) => l.includes('.lag(')))
    }
  })

  it('is var declarations only, so a body may still declare its own vars', () => {
    for (const engine of ENGINES) {
      for (const line of controlPreamble(engine).split('\n')) {
        if (line === LATCHED_GATE || line === LAGGED_FREQ) continue
        expect(line).toMatch(
          /^var [a-z][A-Za-z0-9]* = (\\[a-z][A-Za-z0-9]*\.kr\(-?[\d.e-]+\)(\.lag\(slew\))?|[\d.]+);$/,
        )
      }
    }
  })

  // A release in the same scsynth command batch as the /s_new leaves the gate
  // control ≤ 0 before the first block: without the latch EnvGen never opens
  // and the voice never frees. Added (not max'ed), so a later negative gate —
  // the steal's forced release — still reaches EnvGen.
  it.each(ENGINES.map((engine) => [engine.id, engine] as const))(
    '%s: latches the gate open for the first control block — added, so negative gates survive',
    (_id, engine) => {
      expect(GATE_LATCH).toBe('Impulse.kr(0)')
      const gateLines = controlPreamble(engine)
        .split('\n')
        .filter((line) => line.startsWith('var gate '))
      expect(gateLines).toEqual([LATCHED_GATE])
    },
  )

  // Glide (#49): constant time, linear in semitones — a linear VarLag on the
  // note number, back to Hz before the body sees it, so bend (applied in the
  // bodies, on top of freq) is never lagged. A spawn that glides starts at
  // `glideFrom`: VarLag's start, read once when the synth first runs — a
  // `/n_set freq` in the same bundle as the `/s_new` lands before that, so it
  // cannot glide a new voice (measured on scsynth 3.14.1).
  it.each(ENGINES.map((engine) => [engine.id, engine] as const))(
    '%s: declares glide, then hands the body freq lagged by it in the MIDI-note domain',
    (_id, engine) => {
      expect(`var freq = ${GLIDE_LAG};`).toBe(LAGGED_FREQ)
      const lines = controlPreamble(engine).split('\n')
      const controlsAt = GLIDE_CONTROLS.map((line) => lines.indexOf(line))
      for (const at of controlsAt) expect(at).toBeGreaterThanOrEqual(0)
      expect(lines.indexOf(LAGGED_FREQ)).toBeGreaterThan(Math.max(...controlsAt))
      expect(lines.filter((line) => line.startsWith('var freq '))).toEqual([LAGGED_FREQ])
    },
  )

  it('refuses a param id that is not a plain sclang identifier', () => {
    const subtractive = getEngine('subtractive')
    const withParam = (id: string): EngineDef => ({
      ...subtractive,
      params: [{ ...(subtractive.params[0] as EngineDef['params'][number]), id }],
    })
    expect(() => controlPreamble(withParam('pi'))).toThrow(/pi/)
    expect(() => controlPreamble(withParam('Cutoff'))).toThrow(/Cutoff/)
    expect(() => controlPreamble(withParam('bad-id'))).toThrow(/bad-id/)
    expect(() => controlPreamble(withParam('freq'))).toThrow(/freq/)
    expect(() => controlPreamble(withParam('glide'))).toThrow(/glide/)
    expect(() => controlPreamble(withParam('glideFrom'))).toThrow(/glideFrom/)
  })
})

describe('engineSynthDefs', () => {
  const defs = engineSynthDefs()

  it('generates the subtractive engine’s SynthDef', () => {
    expect(defs.map((def) => def.name)).toContain('usyn-subtractive')
    const subtractive = defs.find((def) => def.name === 'usyn-subtractive') as SynthDefSource
    expect(subtractive.engine).toBe('subtractive')
    expect(subtractive.code.startsWith('SynthDef("usyn-subtractive", {')).toBe(true)
  })

  it.each(engineSynthDefs().map((def) => [def.name, def] as const))(
    '%s: every catalog param is a NamedControl; frees itself; latches its gate; reads bend and mod',
    (_name, def) => {
      for (const p of getEngine(def.engine).params) expect(def.code).toContain(`\\${p.id}.kr(`)
      expect(def.code).toContain('doneAction: 2')
      expect(def.code).toContain(LATCHED_GATE)
      expect(def.code).toContain(LAGGED_FREQ)
      expect(def.code).toMatch(word('bend'))
      expect(def.code).toMatch(word('mod'))
      expect(def.code).not.toContain('${')
      expect(balanced(def.code)).toBe(true)
    },
  )

  it.each(engineSynthDefs().map((def) => [def.name, def] as const))(
    '%s: writes the bus with OffsetOut, so a scheduled onset lands on its exact sample (#46, 46.9)',
    (_name, def) => {
      // Out.ar starts a voice at its block's start: up to 63 samples early.
      expect(def.code).toMatch(/\bOffsetOut\.ar\(out,/)
      expect(def.code).not.toMatch(/(?<![A-Za-z])Out\.ar\(/)
    },
  )

  // The preamble lags every live knob by `slew`; a body that lags one again
  // stacks a second smoothing on it (the knob's glide would be the sum of both).
  // The mod wheel and the bend are not knobs, so a body may smooth those.
  it.each(engineSynthDefs().map((def) => [def.name, def] as const))(
    '%s: no body lags one of its engine’s own params (the preamble does)',
    (_name, def) => {
      const engine = getEngine(def.engine)
      const body = def.code.replace(controlPreamble(engine), '')
      expect(body).not.toBe(def.code)
      for (const param of engine.params) {
        expect(body, `${def.name}.${param.id}`).not.toMatch(
          new RegExp(`\\bLag\\w*\\.[ak]r\\(\\s*${param.id}(?!\\w)`),
        )
        expect(body, `${def.name}.${param.id}`).not.toMatch(
          new RegExp(`(?<![\\w\\\\])${param.id}\\.lag\\w*\\(`),
        )
      }
    },
  )

  // Two bodies the text match above cannot see into: the organ lags through its
  // drawbar list (`bar[1]`), the vowel smooths the mod wheel and only that.
  it('the organ never lags a drawbar, and the vowel smooths the mod wheel alone', () => {
    expect(ORGAN_BODY).not.toMatch(/\.lag\w*\(/)
    expect(VOWEL_BODY.match(/Lag\w*\.[ak]r\(/g)).toEqual(['Lag.kr('])
    expect(VOWEL_BODY).toContain('(vowel + (Lag.kr(mod, 0.05) * 2)).clip(0, 4)')
  })
})

describe('the subtractive body', () => {
  it('uses every param and the bend, mod, gate, amp, pan and out controls — no dead knob', () => {
    const ids = [...getEngine('subtractive').params.map((p) => p.id), ...ALWAYS_RESERVED]
    // `unison` picks the def (one per count), so no body reads it.
    for (const id of ids.filter((id) => id !== 'unison' && id !== LAG_PARAM)) {
      expect(SUBTRACTIVE_BODY).toMatch(word(id))
    }
    expect(SUBTRACTIVE_BODY).toMatch(word('bendRange'))
  })

  it('reads controls through the preamble’s vars, never a backslash symbol', () => {
    // A TS string turns `\noise` into a newline + "oise": symbols belong to the generator.
    expect(SUBTRACTIVE_BODY).not.toContain('\\')
  })

  it('clips the filter below Nyquist (a runaway RLPF emits NaN the limiter cannot catch)', () => {
    expect(SUBTRACTIVE_BODY).toMatch(/\.clip\(20, SampleRate\.ir \* 0\.45\)/)
  })
})

describe('the wavetable body', () => {
  const def = engineSynthDefs().find((d) => d.name === 'usyn-wavetable') as SynthDefSource

  it('is generated for the wavetable engine, with the table controls', () => {
    expect(def?.engine).toBe('wavetable')
    expect(def.code).toContain('\\tableBase.kr(')
    expect(def.code).toContain('\\numTables.kr(')
  })

  it('uses every param and the bend, mod, gate, amp, pan, out and table controls — no dead knob', () => {
    const ids = [
      ...getEngine('wavetable').params.map((p) => p.id),
      ...ALWAYS_RESERVED,
      'tableBase',
      'numTables',
      'bendRange',
    ]
    // `unison` picks the def (one per count), so no body reads it.
    for (const id of ids.filter((id) => id !== 'unison' && id !== LAG_PARAM)) {
      expect(WAVETABLE_BODY).toMatch(word(id))
    }
    expect(WAVETABLE_BODY).not.toContain('\\')
  })

  it('scans a stack of detuned VOscs through a resonant low-pass clipped below Nyquist', () => {
    expect(WAVETABLE_BODY).toMatch(/\[-1, 1\]\.collect/)
    expect(WAVETABLE_BODY).toMatch(/VOsc\.ar\(bufpos, pitch \* ratio\)/)
    expect(WAVETABLE_BODY).toMatch(/RLPF\.ar\(/)
    expect(WAVETABLE_BODY).toMatch(/\.clip\(20, SampleRate\.ir \* 0\.45\)/)
  })
})

describe('the FM and additive SynthDefs', () => {
  const defs = engineSynthDefs()

  it.each([
    ['usyn-fm', 'fm', FM_BODY],
    ['usyn-additive', 'additive', ADDITIVE_BODY],
  ] as const)(
    '%s is generated for the %s engine from its hand-written body',
    (name, engine, body) => {
      const def = defs.find((candidate) => candidate.name === name)
      expect(def?.engine).toBe(engine)
      expect(def?.code.startsWith(`SynthDef("${name}", {`)).toBe(true)
      expect(def?.code).toContain(body)
    },
  )
})

describe.each([
  ['fm', FM_BODY],
  ['additive', ADDITIVE_BODY],
] as const)('the %s body', (engine, body) => {
  it('uses every param and the bend, mod, gate, amp, pan and out controls — no dead knob', () => {
    // The generic check above matches the preamble too; this one reads the body alone.
    const ids = [...getEngine(engine).params.map((p) => p.id), ...ALWAYS_RESERVED, 'bendRange']
    // The lag is the preamble's: no body reads it.
    for (const id of ids.filter((id) => id !== LAG_PARAM)) expect(body).toMatch(word(id))
  })

  it('reads controls through the preamble’s vars, never a backslash symbol', () => {
    expect(body).not.toContain('\\')
  })

  it('frees the voice from the ADSR alone: one doneAction, so no other envelope ends a held note', () => {
    expect(body.match(/doneAction/g)).toEqual(['doneAction'])
    expect(body).toMatch(
      /EnvGen\.kr\(Env\.adsr\(attack, decay, sustain, release\), gate, doneAction: 2\)/,
    )
  })
})

describe('the FM body', () => {
  it('wraps the phase it feeds the carrier: SinOsc is exact only within ±8π, and index 20 + mod 8 reaches 28 rad', () => {
    expect(FM_BODY).toMatch(/SinOsc\.ar\(pitch, \([^;]*\)\.wrap\(-pi, pi\)\)/)
  })

  it('blocks DC on the carrier before the envelope, with coef 0.999 (≈ 7–8 Hz corner) so low bass keeps its fundamental', () => {
    // Feedback, or a ratio moved on a held note, puts a sideband on 0 Hz. The
    // default coef 0.995 would cut at ≈ 35–38 Hz; the integration tests can't
    // tell the two apart, so this pins it.
    expect(FM_BODY).toMatch(/var carrier = LeakDC\.ar\(SinOsc\.ar\(pitch, [^;]*\), 0\.999\);/)
    expect(FM_BODY).toMatch(/Pan2\.ar\(carrier \* env/)
  })

  it('tops the feedback knob out at 0.95 rad, under the 1 rad where SinOscFB starts hunting at Nyquist', () => {
    // SC 3.14.1, the slowest reachable modulator (MIDI 0 bent down, ratio
    // 0.25: 1.82 Hz): 1.00 rad is clean, 1.01 rad already puts 0.26% of the
    // power at ≥ 20 kHz. The integration tests' notes sit far enough from that
    // edge that 1.0 would pass them, so this pins the margin.
    expect(FM_BODY).toMatch(/var modulator = SinOscFB\.ar\(pitch \* ratio, feedback \* 0\.95\);/)
  })
})

describe('the additive body', () => {
  it('gates every partial at 0.45 × the sample rate, so a high note cannot alias', () => {
    expect(ADDITIVE_BODY).toMatch(/SampleRate\.ir \* 0\.45/)
  })
})

describe('buildInstallCode', () => {
  const defs: SynthDefSource[] = [
    { name: 'usyn-a', engine: 'subtractive', code: 'SynthDef("usyn-a", { Out.ar(0, 0) })' },
    { name: 'usyn-b', engine: 'fm', code: 'SynthDef("usyn-b", { Out.ar(0, 0) })' },
  ]
  const code = buildInstallCode(defs)

  it('builds and adds every def, each inside its own try', () => {
    for (const def of defs) expect(code).toContain(`install.("${def.name}", { ${def.code} });`)
    expect(code).toContain('try {')
    expect(code).toContain('def.add')
  })

  it('refuses a def too large for /d_recv instead of letting .add write it to disk', () => {
    expect(MAX_SYNTHDEF_BYTES).toBe(16_383)
    expect(code).toContain('size = def.asBytes.size;')
    expect(code).toContain(`if(size >= ${MAX_SYNTHDEF_BYTES})`)
  })

  it('adds synchronously in the eval, so a Node /sync after the reply is a barrier', () => {
    // sc-reply-facts fact 3, case C: an .add inside fork/defer escapes the barrier.
    for (const deferral of ['fork', 'defer', '.sync', 'Routine', 'waitForBoot', '.wait']) {
      expect(code).not.toContain(deferral)
    }
  })

  it('answers with the reply prefix and the failures', () => {
    expect(code.trimEnd().endsWith(`"${INSTALL_REPLY_PREFIX}" ++ failures.join("\\n")`)).toBe(true)
    expect(balanced(code)).toBe(true)
  })
})

describe('parseInstallReply', () => {
  const defs = ['usyn-a', 'usyn-b']

  it('reads an empty failure list as every def installed', () => {
    expect(parseInstallReply(INSTALL_REPLY_PREFIX, defs)).toEqual([])
  })

  it('reads one failure per line as def <tab> message', () => {
    const reply = `${INSTALL_REPLY_PREFIX}usyn-b\tERROR: Message 'ar' not understood.\nusyn-a\ttoo large`
    expect(parseInstallReply(reply, defs)).toEqual([
      { def: 'usyn-b', error: "ERROR: Message 'ar' not understood." },
      { def: 'usyn-a', error: 'too large' },
    ])
  })

  it('fails every def when the reply is not an install reply', () => {
    expect(parseInstallReply('2', defs)).toEqual([
      { def: 'usyn-a', error: 'unexpected install reply: 2' },
      { def: 'usyn-b', error: 'unexpected install reply: 2' },
    ])
  })
})

describe('insert SynthDefs (#90)', () => {
  const defs = insertSynthDefs()

  it('one def per insert type, named for it', () => {
    expect(defs.map((def) => def.name)).toEqual(INSERT_TYPES.map(insertDefName))
    for (const def of defs) expect(def.code.startsWith(`SynthDef("${def.name}", {`)).toBe(true)
  })

  const headOf = (code: string) =>
    code.slice(code.indexOf('|'), code.indexOf('|', code.indexOf('|') + 1) + 1)

  it('each declares bus, bypass, delta and its params (mix among them) as controls at their defaults, each once', () => {
    for (const def of defs) {
      const head = headOf(def.code)
      expect(head).toContain('bus = 0')
      expect(head).toContain('bypass = 0')
      expect(head).toContain('delta = 0')
      for (const spec of insertParamSpecs(def.type))
        expect(head).toContain(`${spec.id} = ${spec.default}`)
      const names = head
        .slice(1, -1)
        .split(',')
        .map((control) => control.split('=')[0]?.trim())
      expect(new Set(names).size, def.name).toBe(names.length)
      expect(
        names.filter((name) => name === 'mix'),
        def.name,
      ).toHaveLength(1)
    }
  })

  it('each replaces its engine bus: the wet blended by mix and faded by bypass, or with delta the wet minus the dry (#174)', () => {
    for (const def of defs) {
      expect(def.code).toContain('var dry = In.ar(bus, 2);')
      expect(def.code).toContain('var on = (1 - bypass).lag(0.02);')
      expect(def.code).toContain('var d = delta.lag(0.02);')
      expect(def.code).toContain('var m = mix.lag(0.05);')
      expect(def.code).toContain(
        'ReplaceOut.ar(bus, (dry * (1 - d)) + ((wet - dry) * (on * ((m * (1 - d)) + d))));',
      )
      expect(def.code).not.toContain('Out.ar(0')
      expect(def.code).not.toContain('OffsetOut')
    }
  })

  it('no body reads the wrapper’s controls: the mix, delta, bypass and bus are the wrapper’s alone (#174)', () => {
    for (const type of INSERT_TYPES) {
      expect(INSERT_BODIES[type], type).not.toMatch(/\b(mix|delta|bypass|bus)\b/)
    }
  })

  it('the resonator: four stereo combs on the root times the picked set, their delays within the buffer, their corners clipped (#175)', () => {
    const body = INSERT_BODIES.resonator
    // One CombC per comb, collected: each takes the whole stereo dry, never a channel of it.
    expect(body).toMatch(/\.collect \{ \|time\| CombC\.ar\(dry, 0\.03, time, decay\)/)
    // The longest delay is one period of the lowest root at the lowest ratio (1): 25 ms.
    const root = insertParamSpecs('resonator').find((spec) => spec.id === 'rootHz')
    expect(1 / (root?.min ?? 0)).toBeLessThanOrEqual(0.03)
    for (const word of RESONATOR_RATIOS)
      expect(body).toContain(`[${RESONATOR_RATIO_SETS[word].join(', ')}]`)
    expect(body).toContain('Select.kr(ratios, column)')
    expect(body).not.toContain('ratios.lag')
    expect(body).toContain('rootHz.lag(0.05)')
    expect(body).toContain('.min(SampleRate.ir * 0.45)')
    // The combs' shared 0 Hz peak is filtered out.
    expect(body).toContain('HPF.ar(combs.sum, 20)')
  })

  it('the width: Haas on the right before the mid/side split, the side scaled above a corner split as side − LPF(side), the delay within its buffer (#176)', () => {
    const body = INSERT_BODIES.width
    // The Haas delay comes first, so width 0 is mono whatever the delay.
    expect(body.indexOf('DelayC.ar(dry[1], 0.03')).toBeGreaterThan(-1)
    expect(body.indexOf('DelayC.ar(dry[1], 0.03')).toBeLessThan(body.indexOf('var mid'))
    const haas = insertParamSpecs('width').find((spec) => spec.id === 'haasMs')
    expect((haas?.max ?? 1000) / 1000).toBeLessThanOrEqual(0.03)
    // At 0 ms the right is the undelayed right: the delayed copy is faded out, not a one-sample comb.
    expect(body).toContain('(haasMs.lag(0.05) * 2).clip(0, 1)')
    // The bands sum flat: the high side is the side minus its low-pass, and the mid is untouched.
    expect(body).toContain('side - LPF.ar(side, monoHz.lag(0.05).min(SampleRate.ir * 0.45))')
    expect(body).toContain('[mid + wide, mid - wide]')
    expect(body).toContain('width.lag(0.05)')
    expect(body).toContain('outDb.lag(0.05).dbamp')
  })

  it('the transient shaper: a fast envelope minus a slow one, as a share of the fast, blends the attack and sustain gains; the gain is smoothed (#177)', () => {
    const body = INSERT_BODIES.transient
    // One detector for both channels: the image never shifts.
    expect(body).toContain(String.raw`var level = dry.abs.reduce(\max);`)
    // The fast envelope's fall is fixed, long against a low note's period: little ripple.
    expect(body).toContain('var fast = Amplitude.ar(level, 0.001, 0.1)')
    // The slow envelope is the fast one lagged: on a held tone the two meet, and the tail keeps its level.
    expect(body).toContain('var slow = Lag.ar(fast, time * 3)')
    // Level-independent: the difference over the fast envelope, 0 in a steady tail.
    // With a dead zone: the ripple left on a held tone reads as no onset.
    expect(body).toContain('((((fast - slow) / fast.max(0.00001)) - 0.1) / 0.9).clip(0, 1)')
    expect(body).toContain('(attackDb.lag(0.05) * onset) + (sustainDb.lag(0.05) * (1 - onset))')
    expect(body).toMatch(/Lag\.ar\(.*, 0\.002\)\.dbamp/)
    expect(body).toContain('outDb.lag(0.05).dbamp')
  })

  it('the lo-fi bed: the dry sagged, plus crackle and a band of hiss, each side its own noise, each part silent at 0 (#178)', () => {
    const body = INSERT_BODIES.lofi
    // Two generators each, not one duplicated: the bed is wide.
    expect(body).toContain('{ Dust2.ar(crackle.lag(0.05)) } ! 2')
    expect(body).toContain('{ WhiteNoise.ar } ! 2')
    // The hiss level is squared (a finer low end) and 0 at 0; its band stays under Nyquist.
    expect(body).toContain('hiss.lag(0.05).squared')
    expect(body).toContain('hissHz.lag(0.05).min(SampleRate.ir * 0.45)')
    // The sag only ever takes level away, and none at depth 0.
    expect(body).toContain('LFNoise2.kr(sagHz.lag(0.05)).range(-1, 0).clip(-1, 0)')
    expect(body).toMatch(/dry \* \(sagDb\.lag\(0\.05\) \* .*\)\.dbamp/)
  })

  it('the envelope filter: its own detector on the insert’s input, the cutoff up an octave curve, never past 0.45 × the sample rate (#179)', () => {
    const body = INSERT_BODIES.envfilter
    // The detector reads the insert's own dry input, the louder channel, with the knobs' attack and release.
    expect(body).toContain(String.raw`Amplitude.kr(dry.abs.reduce(\max), `)
    expect(body).toContain('(attackMs * 0.001)')
    expect(body).toContain('(releaseMs * 0.001)')
    // Sensitivity scales the level into 0..1; depth is octaves above the resting cutoff.
    expect(body).toContain('sensDb.lag(0.05).dbamp).clip(0, 1)')
    expect(body).toContain('cutoffHz.lag(0.05) * (2 ** (env * depthOct.lag(0.05)))')
    expect(body).toContain('.clip(20, SampleRate.ir * 0.45)')
    expect(body).toContain('RLPF.ar(dry, freq, 1 - resonance.lag(0.05))')
  })

  it('the two-band dynamics: a fourth-order split whose bands sum flat, one compressor per band keyed by its own band (#180)', () => {
    const body = INSERT_BODIES.multiband
    // Two second-order Butterworths in a row each way (Linkwitz–Riley): the bands sum back flat.
    expect(body).toContain('var low = LPF.ar(LPF.ar(dry, cross), cross)')
    expect(body).toContain('var high = HPF.ar(HPF.ar(dry, cross), cross)')
    expect(body).toContain('crossHz.lag(0.05).min(SampleRate.ir * 0.45)')
    // Each band's detector is that band, its louder channel: the bass never ducks the highs.
    expect(body).toContain(String.raw`Compander.ar(band, band.abs.reduce(\max), `)
    expect(body).toContain(
      'squash.(low, lowThresholdDb, lowRatio) + squash.(high, highThresholdDb, highRatio)',
    )
    expect(body).toContain('makeupDb.lag(0.05).dbamp')
  })

  it('install code builds every insert alongside the engines, each in its own try', () => {
    const code = buildInstallCode([...engineSynthDefs(), ...defs])
    for (const def of defs) expect(code).toContain(`install.("${def.name}", {`)
  })
})

/** The returns that write the mix: every return def but the duck detector, which writes a control bus. */
const soundingReturns = (numOut?: number) =>
  returnSynthDefs(numOut).filter((def) => def.name !== 'usyn-return-duck')

describe('return SynthDefs (#91)', () => {
  it('one def per reverb type and the delay, each reading its return bus and writing the mix with Out, fading by on; and the duck detector', () => {
    expect(returnSynthDefs().map((def) => def.name)).toEqual([
      'usyn-return-freeverb',
      'usyn-return-gverb',
      'usyn-return-delay',
      'usyn-return-drive',
      'usyn-return-duck',
    ])
    const defs = soundingReturns()
    for (const def of defs) {
      expect(def.code.startsWith(`SynthDef("${def.name}", {`)).toBe(true)
      expect(def.code).toContain('In.ar(bus, 2)')
      expect(def.code).toContain('wet = wet * on.lag(0.3) * levelDb.dbamp.lag(0.05)')
      expect(def.code).toContain('Out.ar(0, wet)')
      expect(def.code).not.toContain('ReplaceOut')
    }
  })

  it('duck (#187): the detector follows every engine’s bus onto a control bus, never bus 0; both reverbs fall by it, up to 24 dB', () => {
    const detector = returnSynthDefs().find((def) => def.name === 'usyn-return-duck')?.code ?? ''
    // One input per engine, each a control: Node gives it the engine buses.
    expect(detector).toContain(`${ENGINE_IDS.map((_, i) => `in${i} = 0`).join(', ')}|`)
    expect(detector).toContain('.collect { |in| In.ar(in, 2) }.sum')
    expect(detector).not.toContain('In.ar(0')
    expect(detector).toContain('Out.kr(bus, Amplitude.kr(')
    expect(detector).not.toContain('Out.ar')
    for (const name of ['usyn-return-freeverb', 'usyn-return-gverb']) {
      const reverb = returnSynthDefs().find((def) => def.name === name)?.code ?? ''
      expect(reverb, name).toContain('duck = 0, duckBus = 0|')
      expect(reverb, name).toContain(
        'wet = wet * (duck.lag(0.05) * (In.kr(duckBus) * 32).clip(0, 1) * -24).dbamp;',
      )
      // Ducked before the level, the fade and the meter: the meter shows the ducked reverb.
      expect(reverb.indexOf('In.kr(duckBus)'), name).toBeLessThan(reverb.indexOf('SendPeakRMS'))
    }
  })

  it('the drive return (#189): its sends through a tanh, then a compressor, into the mix under its own meter id', () => {
    const drive = returnSynthDefs().find((def) => def.name === 'usyn-return-drive')?.code ?? ''
    expect(drive).toContain('|bus = 0, driveDb = 18, levelDb = 0, on = 0|')
    expect(drive).toContain('var wet = (in * driveDb.lag(0.05).dbamp).tanh;')
    expect(drive).toContain(
      String.raw`Compander.ar(wet, wet.abs.reduce(\max), -18.dbamp, 1, 1 / 4, 0.005, 0.1)`,
    )
    // The strips' meters, then the reverb's and the delay's, then the drive's.
    expect(drive).toContain(
      `SendPeakRMS.kr(wet, 20, 3, '/usyn/meter/strip', ${ENGINE_IDS.length + 2});`,
    )
  })

  it('the delay’s time is lagged (a tempo change glides, never zips) and bounded at 4 s', () => {
    const delay = returnSynthDefs().find((def) => def.name === 'usyn-return-delay')
    expect(delay?.code).toContain('(delayTime.lag(0.1) + behind).clip(0.001, 4)')
    expect(delay?.code).toContain('DelayC.ar(')
  })

  it('freeze (#185): the input is cut, the loop’s gain goes to 1 through a soft clip and the damping opens, all on one lag', () => {
    const code = returnSynthDefs().find((def) => def.name === 'usyn-return-delay')?.code ?? ''
    expect(code).toContain('freeze = 0')
    expect(code).toContain('var held = freeze.lag(0.05);')
    // Nothing new enters a frozen loop.
    expect(code).toMatch(/var feedIn = \(.*\) \* \(1 - held\);/)
    // The knob's feedback (0.9 at most) while playing, 1 while frozen.
    expect(code).toContain('var gain = feedback.lag(0.05).blend(1, held);')
    expect(code).toContain('(loop * (1 - held)) + (loop.softclip * held)')
    expect(code).toContain('dampHz.lag(0.05).blend(18000, held).min(SampleRate.ir * 0.45)')
  })

  it('brake (#186): the read head falls behind along a bounded envelope while the echo fades, inside the delay’s own def; a frozen loop ignores it', () => {
    const code = returnSynthDefs().find((def) => def.name === 'usyn-return-delay')?.code ?? ''
    expect(code).toContain('brake = 0')
    // Frozen, the brake does nothing: a slowed head would be written back into a loop that never decays.
    expect(code).toContain('var braking = brake * (1 - freeze);')
    // 0.38 s behind in 1.2 s, back in 0.4 s: an envelope, so it is bounded and ends at 0.
    expect(code).toContain('var stop = EnvGen.ar(Env.asr(1.2, 1, 0.4, [3, -3]), braking);')
    expect(code).toContain('var behind = stop * 0.38;')
    expect(code).not.toContain('Integrator')
    // The fade is after LocalOut: the loop itself is not silenced.
    expect(code.indexOf('LocalOut.ar(wet);')).toBeLessThan(code.indexOf('wet = wet * (1 - quiet);'))
    expect(returnSynthDefs().filter((def) => def.name.includes('delay'))).toHaveLength(1)
  })

  it('on a mono output every return sums its wet signal to bus 0, never bus 1', () => {
    for (const def of soundingReturns(1)) {
      expect(def.code).toContain('Out.ar(0, Mix(wet))')
    }
    for (const def of soundingReturns(2)) expect(def.code).toContain('Out.ar(0, wet)')
  })

  it('GVerb’s room and tail are per-node constants of size, never a modulated control', () => {
    const gverb = returnSynthDefs().find((def) => def.name === 'usyn-return-gverb')
    expect(gverb?.code).toContain('GVerb.ar(in, 10 + (size * 190), 1 + (size * 5), damp.lag(0.05)')
    expect(gverb?.code).not.toContain('size.lag')
  })
})

describe('modulation SynthDefs (#92)', () => {
  it('the LFO, the follower, the macro and the assignment, each writing its control bus', () => {
    const defs = modulationSynthDefs()
    expect(defs.map((def) => def.name)).toEqual([
      'usyn-lfo',
      'usyn-follower',
      'usyn-macro',
      'usyn-assign',
    ])
    for (const def of defs) {
      expect(def.code.startsWith(`SynthDef("${def.name}", {`)).toBe(true)
      expect(def.code).toContain('Out.kr(bus,')
    }
  })

  it('the LFO is a resettable phasor (a trigger aligns it to a beat) with one shape per LFO_SHAPES entry', () => {
    const lfo = modulationSynthDefs()[0]?.code ?? ''
    expect(lfo).toContain('var rate = rateHz.lag(0.05);')
    expect(lfo).toContain('Phasor.kr(Changed.kr(reset), rate * ControlDur.ir, 0, 1, 0)')
    expect(lfo).toContain('Select.kr(shape, shapes)')
    expect(lfo).toContain('((phase * 4) - 1).fold(-1, 1)')
    const shapes = lfo.slice(lfo.indexOf('var shapes = ['), lfo.indexOf('];'))
    expect(shapes.split('\n').filter((line) => line.startsWith('    '))).toHaveLength(
      LFO_SHAPES.length,
    )
    expect(balanced(lfo)).toBe(true)
  })

  it('the wander shapes step on the phasor, and the Lorenz one stays in −1..1 (#140)', () => {
    const lfo = modulationSynthDefs()[0]?.code ?? ''
    expect(lfo).toContain('glide.(TRand.kr(-1, 1, step))')
    expect(lfo).toContain('glide.(Demand.kr(step, 0, Dbrown(-1, 1, 0.35)))')
    expect(lfo).toContain('(A2K.kr(lorenz) * 1.2).clip(-1, 1)')
    // It starts near the origin whatever the bus number: far off the attractor the steps can run away.
    expect(lfo).toContain('0.1 + ((bus % 16) * 0.05))')
    // Its rate follows the LFO's, capped well below the sample rate.
    expect(lfo).toContain('LorenzL.ar((rate * 50).min(SampleRate.ir * 0.25)')
  })

  it('an assignment is base + depth × (hi − lo) × source, clipped to the range', () => {
    const assign = modulationSynthDefs()[3]?.code ?? ''
    expect(assign).toContain(
      '(base.lag(0.02) + (depth.lag(0.02) * (hi - lo) * signal)).clip(lo, hi)',
    )
  })
})

describe('unison (#140)', () => {
  it('places the copies evenly over −1..1, a single copy in the middle', () => {
    expect(unisonPositions(1)).toEqual([0])
    expect(unisonPositions(2)).toEqual([-1, 1])
    expect(unisonPositions(3)).toEqual([-1, 0, 1])
    expect(unisonPositions(7)).toHaveLength(7)
    expect(unisonPositions(7)[3]).toBe(0)
    expect(() => unisonPositions(0)).toThrow(RangeError)
    expect(() => unisonPositions(8)).toThrow(RangeError)
    expect(() => unisonPositions(2.5)).toThrow(RangeError)
  })

  it('keeps two copies at half gain each, as before, and the power level for other counts', () => {
    expect(unisonStack(2, 'x')).toContain('.sum * 0.5)')
    expect(unisonStack(1, 'x')).toContain(`.sum * ${1 / Math.sqrt(2)})`)
    expect(unisonStack(7, 'x')).toContain(`.sum * ${1 / Math.sqrt(14)})`)
  })

  it.each(['subtractive', 'wavetable'] as const)(
    '%s: installs one def per count, each stacking that many copies',
    (id) => {
      const defs = engineSynthDefs().filter((def) => def.engine === id)
      expect(defs.map((def) => def.name)).toEqual(synthDefNames(getEngine(id)))
      expect(defs).toHaveLength(MAX_UNISON)
      for (const [index, def] of defs.entries()) {
        expect(def.code, def.name).toContain(`[${unisonPositions(index + 1).join(', ')}].collect`)
        expect(def.code, def.name).toMatch(/Balance2\.ar\(sig\[0\], sig\[1\], pan\)/)
      }
    },
  )
})

describe('hard sync on Subtractive (#197)', () => {
  it.each([1, 2, 7])(
    '%i copies: Sync off passes the stack as it always was; on, each copy is a SyncSaw at its own pitch',
    (voices) => {
      const body = subtractiveBody(voices)
      // The plain oscillator is the expression the engine always had.
      expect(body).toContain(
        'var plain = XFade2.ar(Saw.ar(pitch * ratio), Pulse.ar(pitch * ratio, pw), (shape * 2) - 1);',
      )
      expect(body).toContain('Select.ar(sync, [plain, synced])')
      // The master is the copy's pitch (the note stays the note); the slave is held under 0.45 x the rate.
      expect(body).toContain(
        'var synced = SyncSaw.ar(pitch * ratio, (pitch * ratio * slave).min(SampleRate.ir * 0.45));',
      )
      // The ADSR sweeps the slave up to two octaves through Sync Env.
      expect(body).toContain('var slave = syncRatio * (2 ** (env * syncEnv * 2));')
      expect(body.indexOf('var env =')).toBeLessThan(body.indexOf('var slave ='))
    },
  )
})
