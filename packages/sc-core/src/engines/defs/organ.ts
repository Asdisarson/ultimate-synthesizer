/**
 * The Organ engine's SynthDef body (#195): nine sine partials at the drawbar
 * footages, each with its own level, and a key click.
 *
 * - `ORGAN_FOOTAGES` are the nine drawbars in console order, as multiples of
 *   the played note (the 8' bar is the note itself): 16', 5 1/3', 8', 4',
 *   2 2/3', 2', 1 3/5', 1 1/3', 1'.
 * - A partial above 0.45 x the sample rate is switched off, never folded back.
 * - Every sine starts at phase 0, so the tone itself starts without a step.
 *   The click is its own thing: a 6 ms band of noise at the synth's start
 *   only, at the note's velocity. It is not under the ADSR (a slow attack
 *   would hide it) and nothing retriggers it: a release has none, and a
 *   legato retune has none.
 * - `vibrato` (plus half the mod wheel) is a 6.8 Hz pitch wobble, up to a
 *   fifth of a semitone each way. The rotary speaker is not here: a speaker
 *   comes after the sum of the voices, so it is the `rotary` insert, which the
 *   factory presets carry.
 * - The sum is scaled by 0.15. It is not divided by the bars' total, as the
 *   additive engine's is: pulling a drawbar out makes an organ louder. Three
 *   bars full out (the default) peak near 0.45 of a single sine; all nine,
 *   starting in phase, near 0.9.
 *
 * sclang, appended to the generated control preamble (synthdefs.ts). No
 * backslash symbols; every mixed expression is parenthesized.
 */
export const ORGAN_FOOTAGES = [0.5, 1.5, 1, 2, 3, 4, 5, 6, 8] as const

/** The drawbars' param ids, in console order: `draw1` is the 16' bar. */
export const ORGAN_DRAWBARS = ORGAN_FOOTAGES.map((_, i) => `draw${i + 1}`)

const BARS = ORGAN_FOOTAGES.map((ratio, i) => `[${ratio}, draw${i + 1}]`).join(', ')

export const ORGAN_BODY = `var wobble = SinOsc.kr(6.8) * ((vibrato + (mod * 0.5)).clip(0, 1) * 0.2);
var pitch = freq * ((bend * bendRange) + wobble).midiratio;
var env = EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2);
var top = SampleRate.ir * 0.45;
var tone = [${BARS}].collect { |bar|
  var fk = pitch * bar[0];
  SinOsc.ar(fk.min(top)) * bar[1].lag(0.02) * (fk < top)
}.sum * 0.15;
var tick = BPF.ar(WhiteNoise.ar, 2500, 0.8) * EnvGen.kr(Env.perc(0, 0.006)) * click;
OffsetOut.ar(out, Pan2.ar(((tone * env) + tick) * amp * level.dbamp, pan));`
