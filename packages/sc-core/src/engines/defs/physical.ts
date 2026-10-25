/**
 * The physical engine's three SynthDef bodies (grill #2, "Engine designs";
 * #17): a plucked string, a struck bar and a blown tube, picked per note by the
 * `model` param (`usyn-phys-string|bar|tube`). Each reads only the params its
 * model has — string: brightness, decayTime, damping, noise · bar: those plus
 * material · tube: breath, brightness, damping, noise. The mod wheel lifts
 * brightness by up to 0.5 in all three.
 *
 * sclang, appended to the generated control preamble (synthdefs.ts), so every
 * control arrives as a var of its own name. No backslash symbols (`\noise`
 * would become a newline + "oise") and no backtick Ref literals (one would end
 * this TS template) — DynKlank gets `Ref([…])`. sclang evaluates binary
 * operators strictly left to right, so every mixed expression is parenthesized.
 *
 * Tuning (docs/research/sc-reply-facts.md, fact 6): a loss filter inside a
 * delay loop lengthens it by its phase delay at f0 — `atan2(c·sin ω,
 * 1 − c·cos ω) / ω` samples for a OnePole of coefficient c — so the string and
 * the tube take that off their delay time. Measured on SC 3.14.1: the tube
 * stays within ~3 ¢ at full damping (≈ 40 ¢ flat at C5 without it), the
 * string's fundamental within 0.01 ¢ (≈ 18 ¢ flat at A4, damping 0.6). The
 * tube's in-loop LeakDC is deliberately not compensated: it leads the
 * fundamental's phase but delays the circulating wave about as much, and
 * taking its phase lead off made C3 6 ¢ flat.
 */

/** Free-free bar mode ratios; material 1 rings these, material 0 the harmonics 1–6. */
export const FREE_BAR_RATIOS: readonly number[] = [1, 2.756, 5.404, 8.933, 13.34, 18.64]

/**
 * The tube's pitch ceiling. Its loop runs through LocalIn/LocalOut, a one-block
 * delay, so the shortest period is a block plus DelayC's one sample: about
 * SR / 65 ≈ 738 Hz at 48 kHz (678 Hz at 44.1 kHz). Notes above play this pitch.
 */
export const TUBE_MAX_HZ = 600

/**
 * Karplus–Strong via Pluck: a noise burst, low-passed by brightness (pick
 * hardness), fills the 1/f delay line once; it rings down over decayTime with
 * `damping` as the loop's OnePole loss. `noise` adds the pick's click. A held
 * note frees itself once it has rung out.
 */
export const STRING_BODY = `var pitch = (freq * (bend * bendRange).midiratio).clip(20, SampleRate.ir * 0.25);
var env = EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2);
var bright = (brightness + (mod * 0.5)).clip(0, 1);
var coef = damping * 0.9;
var w = (2pi * pitch) / SampleRate.ir;
var lag = (coef * w.sin).atan2(1 - (coef * w.cos)) / w;
var period = (pitch.reciprocal - (lag * SampleDur.ir)).max(SampleDur.ir);
var excite = LPF.ar(WhiteNoise.ar, ((pitch * 2) * (2 ** (bright * 6))).clip(20, SampleRate.ir * 0.45));
var pick = (Decay2.ar(Impulse.ar(0), 0.0005, 0.01) * WhiteNoise.ar) * (noise * 0.5);
var sig = LeakDC.ar(Pluck.ar(excite, Impulse.kr(0), 0.05, period, decayTime, coef)) + pick;
DetectSilence.ar(sig, doneAction: 2);
OffsetOut.ar(out, Pan2.ar(((sig * env) * amp) * level.dbamp, pan));`

/**
 * Six Ringz modes (DynKlank) struck by a Decay2 mallet. Their ratios blend
 * from harmonic to a free bar by `material`; brightness tilts the mode weights
 * and shortens the mallet's contact; higher modes ring shorter as `damping`
 * rises; `noise` adds the mallet's click. The strike is normalized to unity
 * gain at low frequencies and the weights sum to 1, so the level does not
 * depend on brightness. Modes at or above 0.45·SR are muted.
 */
export const BAR_BODY = `var pitch = freq * (bend * bendRange).midiratio;
var env = EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2);
var bright = (brightness + (mod * 0.5)).clip(0, 1);
var harmonic = [1, 2, 3, 4, 5, 6];
var ratios = harmonic + (material * ([${FREE_BAR_RATIOS.join(', ')}] - harmonic));
var weights = (harmonic ** ((1 - bright) * 1.5).neg) * ((ratios * pitch) < (SampleRate.ir * 0.45));
var rings = decayTime * (ratios ** (damping * 1.5).neg);
var contact = 0.0002 + ((1 - bright) * 0.002);
var strike = Decay2.ar(Impulse.ar(0), contact * 0.25, contact) * (6.9078 / ((contact * 0.75) * SampleRate.ir));
var click = (Decay2.ar(Impulse.ar(0), 0.0002, 0.004) * WhiteNoise.ar) * (noise * 0.3);
var sig = DynKlank.ar(Ref([ratios, weights / weights.sum.max(0.001), rings]), strike, pitch) + click;
DetectSilence.ar(sig, doneAction: 2);
OffsetOut.ar(out, Pan2.ar(((sig * env) * amp) * level.dbamp, pan));`

/**
 * A self-oscillating bore: LocalIn → DelayC(1/f − one block − the loss
 * filter's phase delay) → OnePole loss (`damping`) → LeakDC → tanh → LocalOut.
 * The feedback is positive: an inverted loop sounds an octave low (fact 6,
 * case C). `breath` × the envelope sets the loop gain — past 1 the bore
 * oscillates and tanh holds it steady; below, it only rings — so a release
 * dies away on its own. The LeakDC inside the loop stops a gain above 1 from
 * latching onto a DC level. `noise` is breath turbulence, plus a chiff at the
 * onset that starts the loop; brightness opens the radiation low-pass.
 */
export const TUBE_BODY = `var pitch = (freq * (bend * bendRange).midiratio).clip(20, ${TUBE_MAX_HZ});
var env = EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2);
var bright = (brightness + (mod * 0.5)).clip(0, 1);
var loss = 0.1 + (damping * 0.6);
var w = (2pi * pitch) / SampleRate.ir;
var lag = (loss * w.sin).atan2(1 - (loss * w.cos)) / w;
var delay = ((pitch.reciprocal - ControlDur.ir) - (lag * SampleDur.ir)).max(SampleDur.ir);
var pressure = breath * env;
var gain = 0.97 + (pressure * 0.4);
var turbulence = (LPF.ar(WhiteNoise.ar, 3000) * noise) * (pressure * 0.2);
var chiff = (Decay2.ar(Impulse.ar(0), 0.001, 0.02) * WhiteNoise.ar) * 0.3;
var bore = LeakDC.ar(OnePole.ar(DelayC.ar(LocalIn.ar(1), 0.05, delay), loss), 0.9995);
var wave = ((bore * gain) + turbulence + chiff).tanh;
var sig = LPF.ar(LeakDC.ar(wave), (pitch * (1.5 + (bright * 24))).clip(20, SampleRate.ir * 0.45));
LocalOut.ar(wave);
OffsetOut.ar(out, Pan2.ar(((sig * env) * amp) * level.dbamp, pan));`
