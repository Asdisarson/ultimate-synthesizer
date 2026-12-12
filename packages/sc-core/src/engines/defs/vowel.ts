/**
 * The Vowel engine's SynthDef body (#193): three `Formant.ar` peaks on one
 * fundamental, their centres morphed by `vowel` through a, e, i, o, u.
 *
 * - `Formant.ar` is an oscillator, not a filter: a train of sine bursts at the
 *   formant's frequency, one per period of the fundamental, as wide in the
 *   spectrum as `bwfreq`. Three of them on the same fundamental are the three
 *   lowest peaks of a sung vowel.
 * - The table is one voice's five vowels (F1, F2, F3 in Hz). `vowel` 0..4 walks
 *   it; `LinSelectX` blends two neighbours linearly (SelectX's equal-power
 *   blend would overshoot both between them). The mod wheel adds up to 2.
 * - `size` moves all three centres together, in semitones: a smaller or a
 *   larger throat. `width` scales the peaks' bandwidths; `bright` is the level
 *   of the second and third peak against the first.
 * - A formant's centre and bandwidth are held at or above the fundamental: below
 *   it `Formant` has no whole burst per period and breaks up. So a note above a
 *   vowel's first peak sings that peak at its own pitch, as a soprano does.
 * - The knobs are lagged by the preamble (`slew`), so a stepped knob or a
 *   preset load glides instead of clicking; a body never lags one again. The
 *   mod wheel is no knob, so it keeps its own 50 ms here.
 * - The bursts need not average zero, so the sum is DC-blocked before the
 *   envelope (0.999: about 7 Hz, as in the FM engine).
 * - The sum is scaled by 0.25: three peaks in phase at each burst's start, and
 *   at 0.5 the default measured 6 dB over the other engines' defaults.
 *
 * sclang, appended to the generated control preamble (synthdefs.ts). No
 * backslash symbols; every mixed expression is parenthesized.
 */
export const VOWEL_FORMANTS = {
  f1: [730, 530, 270, 570, 300],
  f2: [1090, 1840, 2290, 840, 870],
  f3: [2440, 2480, 3010, 2410, 2240],
} as const

export const VOWEL_BODY = `var vib = SinOsc.kr(vibRate) * (vibrato * 0.01);
var pitch = freq * ((bend * bendRange) + vib).midiratio;
var env = EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2);
var pos = (vowel + (Lag.kr(mod, 0.05) * 2)).clip(0, 4);
var shift = size.midiratio;
var bw = width;
var upper = bright;
var f1 = (LinSelectX.kr(pos, [${VOWEL_FORMANTS.f1.join(', ')}]) * shift).max(pitch);
var f2 = (LinSelectX.kr(pos, [${VOWEL_FORMANTS.f2.join(', ')}]) * shift).max(pitch);
var f3 = (LinSelectX.kr(pos, [${VOWEL_FORMANTS.f3.join(', ')}]) * shift).max(pitch);
var sig = Formant.ar(pitch, f1, (bw * 90).max(pitch))
  + (Formant.ar(pitch, f2, (bw * 110).max(pitch)) * (upper * 0.7))
  + (Formant.ar(pitch, f3, (bw * 170).max(pitch)) * (upper * 0.35));
sig = LeakDC.ar(sig, 0.999) * 0.25;
OffsetOut.ar(out, Pan2.ar(sig * env * amp * level.dbamp, pan));`
