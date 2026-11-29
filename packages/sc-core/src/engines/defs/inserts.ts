import type { InsertType } from '../mix/inserts.js'

/**
 * The inserts' bodies (#90; the waveshaper #140), core UGens only. Each is an sclang function body
 * that reads `dry` (the engine bus, stereo) and the insert's params as
 * controls of the same name, and returns the processed stereo signal; the
 * shared wrapper (synthdefs.ts `insertSynthDefs`) crossfades it against `dry`
 * by `bypass` and writes it back with ReplaceOut. Every knob is lagged 50 ms
 * so a move never clicks; every filter corner stays below 0.45 × the sample
 * rate, whatever rate the device runs at.
 */
export const INSERT_BODIES: Readonly<Record<InsertType, string>> = {
  drive: `LPF.ar((dry * driveDb.lag(0.05).dbamp).tanh, toneHz.lag(0.05).min(SampleRate.ir * 0.45))
  * outDb.lag(0.05).dbamp`,

  // The same chain as the master section's EQ (lang/bootstrap.ts usyn-master): keep the two in step.
  eq: `var maxHz = SampleRate.ir * 0.45, sig;
sig = BLowShelf.ar(dry, lowHz.lag(0.05).min(maxHz), 1, lowDb.lag(0.05));
sig = BPeakEQ.ar(sig, midHz.lag(0.05).min(maxHz), 1, midDb.lag(0.05));
BHiShelf.ar(sig, highHz.lag(0.05).min(maxHz), 1, highDb.lag(0.05))`,

  // The same chain as the master section's EQ (lang/bootstrap.ts usyn-master): keep the two in step.
  compressor: String.raw`Compander.ar(dry, dry.abs.reduce(\max), thresholdDb.lag(0.05).dbamp, 1,
  ratio.lag(0.05).reciprocal, (attackMs * 0.001).lag(0.05), (releaseMs * 0.001).lag(0.05))
  * makeupDb.lag(0.05).dbamp`,

  // Feedback through LocalIn/LocalOut adds one control block (≈ 1.3 ms at 48 kHz) to the loop.
  chorus: `var lfo = SinOsc.kr(rateHz.lag(0.05), [0, 0.5pi]);
var time = ((delayMs.lag(0.05) + (depthMs.lag(0.05) * lfo)) * 0.001).max(0.0001);
var wet = DelayC.ar(dry + (LocalIn.ar(2) * feedback.lag(0.05)), 0.05, time);
LocalOut.ar(wet);
(dry * (1 - mix.lag(0.05))) + (wet * mix.lag(0.05))`,

  bitcrusher: `var held = Latch.ar(dry, Impulse.ar(rateHz.lag(0.05).min(SampleRate.ir)));
var wet = held.round(2 ** (1 - bits.lag(0.05)));
(dry * (1 - mix.lag(0.05))) + (wet * mix.lag(0.05))`,

  // Four second-order all-passes (BAllPass) swept over 200 Hz × 2^(depth × 4),
  // the sides half a cycle apart; mixed with the dry, their phase shifts notch.
  // Feedback through LocalIn/LocalOut adds one control block to the loop.
  phaser: `var sweep = SinOsc.kr(rateHz.lag(0.05), [0, pi]).range(0, 1);
var freq = (200 * (2 ** (sweep * depth.lag(0.05) * 4))).min(SampleRate.ir * 0.45);
var wet = dry + (LocalIn.ar(2) * feedback.lag(0.05));
4.do { wet = BAllPass.ar(wet, freq, 1) };
LocalOut.ar(wet);
(dry * (1 - mix.lag(0.05))) + (wet * mix.lag(0.05))`,

  // At resonance 0.95 (rq 0.05) the peak is ≈ +26 dB: the master limiter is what holds it.
  autofilter: `var freq = (cutoffHz.lag(0.05) * (2 ** (SinOsc.kr(rateHz.lag(0.05)) * depthOct.lag(0.05))))
  .clip(20, SampleRate.ir * 0.45);
var wet = RLPF.ar(dry, freq, 1 - resonance.lag(0.05));
(dry * (1 - mix.lag(0.05))) + (wet * mix.lag(0.05))`,

  tape: `var sat = LPF.ar((dry * driveDb.lag(0.05).dbamp).softclip, warmthHz.lag(0.05).min(SampleRate.ir * 0.45));
var wobble = DelayC.ar(sat, 0.01, 0.003 + (SinOsc.kr([0.7, 0.71]) * wow.lag(0.05) * 0.002));
wobble * outDb.lag(0.05).dbamp`,

  // A fast detector; the attack and release are the gate's own opening and closing.
  gate: String.raw`var level = Amplitude.ar(dry.abs.reduce(\max), 0.001, 0.01);
var open = (level > thresholdDb.lag(0.05).dbamp).lagud((attackMs * 0.001).lag(0.05), (releaseMs * 0.001).lag(0.05));
dry * open.linlin(0, 1, rangeDb.lag(0.05).dbamp, 1)`,

  // The waveshaper (#140). Every curve stays within ±1 whatever the drive, and
  // all five run: `curve` (a pick, read unlagged) only chooses which is heard.
  // The bias and the rectifier add DC, which LeakDC takes out again. Chebyshev
  // is T3 in closed form, so no Shaper buffer. Not oversampled: a hard drive
  // into the fold aliases.
  shaper: `var x = (dry * driveDb.lag(0.05).dbamp) + bias.lag(0.05);
var clipped = x.clip2(1);
var curves = [
  x.fold2(1),
  x.abs.min(1),
  x.max(0).tanh + (x.min(0) * 0.5).tanh,
  (4 * clipped * clipped * clipped) - (3 * clipped),
  clipped
];
var shaped = curves.flop.collect { |channel| Select.ar(curve, channel) };
LPF.ar(LeakDC.ar(shaped), toneHz.lag(0.05).min(SampleRate.ir * 0.45)) * outDb.lag(0.05).dbamp`,
}
