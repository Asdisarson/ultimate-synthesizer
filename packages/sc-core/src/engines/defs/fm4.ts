/**
 * The four-operator FM engine's SynthDef bodies (#196): eight algorithms, one
 * SynthDef each, picked per note. A voice runs only its own routing, and a
 * change of algorithm applies from the next note: held ones keep theirs.
 *
 * - An operator is a sine at `ratioN` x the note with a level `levelN` under
 *   its own envelope: `attackN` up to 1, then `decayN` down to silence. At the
 *   top of the knob (`FM4_HOLD_SECONDS`, the default) it does not fall at all:
 *   a held level. Anything under that decays, and a curve of −4 lets go early
 *   (half the level after a sixth of the time). The voice's ADSR is the key's
 *   envelope over the carriers.
 * - A **carrier**'s level is its loudness. A **modulator**'s is its index: at 1
 *   it swings the phase of what it feeds by `FM4_INDEX` radians each way.
 * - `FM4_ALGORITHMS` is the routing: for each algorithm the operators feeding
 *   each operator, and the carriers. In all eight a higher operator only ever
 *   feeds a lower one, so the body builds 4, 3, 2, 1 in that order. **The list
 *   only grows at the end**: the index is what a preset stores.
 * - Operator 4 is the only one with feedback: `feedback` plus half the mod
 *   wheel, 0..1, is 0..0.95 rad of `SinOscFB` (under 1 rad the loop settles at
 *   every pitch; defs/fm.ts has the measurements). In none of the eight is operator 4 fed by another.
 * - The phase handed to an operator is wrapped into ±pi (`SinOsc`'s phase is
 *   exact only within ±8pi, and three modulators at full index pass that), and
 *   every carrier is DC-blocked on its own before the sum (0.999: about 7 Hz).
 * - The carriers' sum is divided by the square root of their count, so an
 *   algorithm with more carriers is not louder by that alone.
 *
 * sclang, appended to the generated control preamble (synthdefs.ts). No
 * backslash symbols; every mixed expression is parenthesized.
 */

/** The top of an operator's Decay knob: there the level holds instead of falling. */
export const FM4_HOLD_SECONDS = 30

/** A modulator at level 1 swings the phase it feeds by this many radians. */
export const FM4_INDEX = 8

export interface Fm4Algorithm {
  /** `mods[n - 1]`: the operators (1..4) that modulate operator n. */
  readonly mods: readonly [
    readonly number[],
    readonly number[],
    readonly number[],
    readonly number[],
  ]
  /** The operators heard. */
  readonly carriers: readonly number[]
}

/** The classic four-operator set. Only ever append. */
export const FM4_ALGORITHMS: readonly Fm4Algorithm[] = [
  // 1: a chain, 4 → 3 → 2 → 1
  { mods: [[2], [3], [4], []], carriers: [1] },
  // 2: 3 and 4 both into 2, 2 → 1
  { mods: [[2], [3, 4], [], []], carriers: [1] },
  // 3: 3 → 2 → 1, and 4 → 1
  { mods: [[2, 4], [3], [], []], carriers: [1] },
  // 4: 4 → 3 → 1, and 2 → 1
  { mods: [[2, 3], [], [4], []], carriers: [1] },
  // 5: two pairs, 2 → 1 and 4 → 3
  { mods: [[2], [], [4], []], carriers: [1, 3] },
  // 6: 4 into 1, 2 and 3
  { mods: [[4], [4], [4], []], carriers: [1, 2, 3] },
  // 7: 4 → 3, with 1 and 2 plain
  { mods: [[], [], [4], []], carriers: [1, 2, 3] },
  // 8: four plain sines
  { mods: [[], [], [], []], carriers: [1, 2, 3, 4] },
]

/** The SynthDef of each algorithm, in `FM4_ALGORITHMS` order: the catalog's def list. */
export const FM4_DEFS = FM4_ALGORITHMS.map((_, i) => `usyn-fourop-a${i + 1}`)

export function fm4Body(algorithm: Fm4Algorithm): string {
  const isCarrier = (op: number) => algorithm.carriers.includes(op)
  const lines = [
    'var pitch = freq * (bend * bendRange).midiratio;',
    'var env = EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2);',
  ]
  for (const op of [4, 3, 2, 1]) {
    const mods = algorithm.mods[op - 1] ?? []
    const gain = isCarrier(op) ? `level${op}` : `(level${op} * ${FM4_INDEX})`
    lines.push(
      `var env${op} = EnvGen.kr(Env.new([0, 1, decay${op} >= ${FM4_HOLD_SECONDS}], [attack${op}, decay${op}], -4));`,
    )
    const phase =
      mods.length === 0 ? '0' : `(${mods.map((m) => `op${m}`).join(' + ')}).wrap(-pi, pi)`
    const osc =
      op === 4
        ? `SinOscFB.ar(pitch * ratio4, (feedback + (mod * 0.5)).clip(0, 1) * 0.95)`
        : `SinOsc.ar(pitch * ratio${op}, ${phase})`
    lines.push(`var op${op} = ${osc} * env${op} * ${gain};`)
  }
  const sum = algorithm.carriers.map((op) => `LeakDC.ar(op${op}, 0.999)`).join(' + ')
  const scale = 1 / Math.sqrt(algorithm.carriers.length)
  lines.push(`var sig = (${sum}) * ${scale};`)
  lines.push('OffsetOut.ar(out, Pan2.ar(sig * env * amp * level.dbamp, pan));')
  return lines.join('\n')
}

/** The body of each algorithm's SynthDef, by def name. */
export const FM4_BODIES: Readonly<Record<string, string>> = Object.fromEntries(
  FM4_ALGORITHMS.map((algorithm, i) => [FM4_DEFS[i] as string, fm4Body(algorithm)]),
)

/**
 * One period of an algorithm's output at steady state (every envelope at 1,
 * no feedback), `samples` points: what its routing gives and no other's. The
 * integration test compares a recording's harmonics with this.
 */
export function fm4Cycle(
  algorithm: Fm4Algorithm,
  ratios: readonly number[],
  levels: readonly number[],
  samples: number,
): Float64Array {
  const out = new Float64Array(samples)
  const isCarrier = (op: number) => algorithm.carriers.includes(op)
  const wrap = (x: number) => x - 2 * Math.PI * Math.floor((x + Math.PI) / (2 * Math.PI))
  for (let n = 0; n < samples; n++) {
    const turn = (2 * Math.PI * n) / samples
    const op = [0, 0, 0, 0, 0]
    for (const k of [4, 3, 2, 1]) {
      const mods = algorithm.mods[k - 1] ?? []
      const phase =
        mods.length === 0 ? 0 : wrap(mods.reduce((sum, m) => sum + (op[m] as number), 0))
      const gain = (levels[k - 1] as number) * (isCarrier(k) ? 1 : FM4_INDEX)
      op[k] = Math.sin(turn * (ratios[k - 1] as number) + phase) * gain
    }
    out[n] = algorithm.carriers.reduce((sum, c) => sum + (op[c] as number), 0)
  }
  return out
}
