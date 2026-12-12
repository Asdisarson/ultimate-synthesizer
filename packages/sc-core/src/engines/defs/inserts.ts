import { type InsertType, RESONATOR_RATIO_SETS, RESONATOR_RATIOS } from '../mix/inserts.js'

/**
 * The inserts' bodies (#90; the waveshaper #140, the resonator #175, the width #176, the transient shaper #177, the lo-fi bed #178, the envelope filter #179, the two-band dynamics #180), core
 * UGens only. Each is an sclang function body that reads `dry` (the engine
 * bus, stereo) and the insert's own params as controls of the same name, and returns only the fully wet stereo signal; the
 * shared wrapper (synthdefs.ts `insertSynthDefs`) blends it with `dry` by
 * `mix`, fades it by `bypass`, plays wet minus dry for `delta` (#174) and
 * writes it back with ReplaceOut. A body never reads `mix`, `delta`,
 * `bypass` or `bus`: a mix of its own would scale the delta too. Every knob
 * is lagged 50 ms so a move never clicks; every filter corner stays below
 * 0.45 × the sample rate, whatever rate the device runs at.
 */
export const INSERT_BODIES: Readonly<Record<InsertType, string>> = {
  drive: `LPF.ar((dry * driveDb.lag(0.05).dbamp).tanh, toneHz.lag(0.05).min(SampleRate.ir * 0.45))
  * outDb.lag(0.05).dbamp`,

  // The same chain as the master section's EQ (lang/bootstrap.ts usyn-master): keep the two in step.
  eq: `var maxHz = SampleRate.ir * 0.45, sig;
sig = BLowShelf.ar(dry, lowHz.lag(0.05).min(maxHz), 1, lowDb.lag(0.05));
sig = BPeakEQ.ar(sig, midHz.lag(0.05).min(maxHz), 1, midDb.lag(0.05));
BHiShelf.ar(sig, highHz.lag(0.05).min(maxHz), 1, highDb.lag(0.05))`,

  // A Compander on the dry signal's peak: the same chain as the master's compressor (lang/bootstrap.ts
  // usyn-master): keep the two in step. They differ in that the insert also lags attack and release
  // by 50 ms, which the master does not.
  compressor: String.raw`Compander.ar(dry, dry.abs.reduce(\max), thresholdDb.lag(0.05).dbamp, 1,
  ratio.lag(0.05).reciprocal, (attackMs * 0.001).lag(0.05), (releaseMs * 0.001).lag(0.05))
  * makeupDb.lag(0.05).dbamp`,

  // Feedback through LocalIn/LocalOut adds one control block (≈ 1.3 ms at 48 kHz) to the loop.
  chorus: `var lfo = SinOsc.kr(rateHz.lag(0.05), [0, 0.5pi]);
var time = ((delayMs.lag(0.05) + (depthMs.lag(0.05) * lfo)) * 0.001).max(0.0001);
var wet = DelayC.ar(dry + (LocalIn.ar(2) * feedback.lag(0.05)), 0.05, time);
LocalOut.ar(wet);
wet`,

  bitcrusher: `var held = Latch.ar(dry, Impulse.ar(rateHz.lag(0.05).min(SampleRate.ir)));
held.round(2 ** (1 - bits.lag(0.05)))`,

  // Four second-order all-passes (BAllPass) swept over 200 Hz × 2^(depth × 4),
  // the sides half a cycle apart; blended with the dry (the wrapper's mix), their phase shifts notch.
  // Feedback through LocalIn/LocalOut adds one control block to the loop.
  phaser: `var sweep = SinOsc.kr(rateHz.lag(0.05), [0, pi]).range(0, 1);
var freq = (200 * (2 ** (sweep * depth.lag(0.05) * 4))).min(SampleRate.ir * 0.45);
var wet = dry + (LocalIn.ar(2) * feedback.lag(0.05));
4.do { wet = BAllPass.ar(wet, freq, 1) };
LocalOut.ar(wet);
wet`,

  // At resonance 0.95 (rq 0.05) the peak is ≈ +26 dB: the master limiter is what holds it.
  autofilter: `var freq = (cutoffHz.lag(0.05) * (2 ** (SinOsc.kr(rateHz.lag(0.05)) * depthOct.lag(0.05))))
  .clip(20, SampleRate.ir * 0.45);
RLPF.ar(dry, freq, 1 - resonance.lag(0.05))`,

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

  // The resonator (#175): four CombC on the root times the picked set (`ratios`,
  // a pick, read unlagged). A root move glides the delays, so it never clicks.
  // Each comb is scaled by sqrt(1 − g²), g its feedback for the decay, so
  // noise keeps its power through it; a tone on a resonance is still lifted,
  // ≈ 12 dB at the defaults and up to ≈ 50 dB on the highest comb at the
  // longest decay, which the trim and the master limiter hold. The buffer,
  // 30 ms, covers the lowest root (40 Hz) at ratio 1; no set goes below the
  // root. Every comb also peaks at 0 Hz,
  // all four in phase: the 20 Hz high-pass keeps an input's DC and the noise's
  // drift from coming out tens of dB up (LeakDC's corner would dent a 40 Hz root).
  resonator: `var sets = [
  ${RESONATOR_RATIOS.map((word) => `[${RESONATOR_RATIO_SETS[word].join(', ')}]`).join(',\n  ')}
];
var decay = (decayMs * 0.001).lag(0.05);
var times = (sets.flop.collect { |column| Select.kr(ratios, column) } * rootHz.lag(0.05))
  .min(SampleRate.ir * 0.45).reciprocal;
var combs = times.collect { |time| CombC.ar(dry, 0.03, time, decay) * (1 - (0.001 ** (2 * time / decay))).sqrt };
HPF.ar(combs.sum, 20) * 0.5 * outDb.lag(0.05).dbamp`,

  // The width (#176): the right delayed first (Haas: a centred source gets a
  // side; faded in over the first 0.5 ms, so at 0 the right is itself and not
  // a one-sample comb), then mid and side. The side is split as
  // high = side − LPF(side), so the two bands sum back to the side exactly,
  // and only the high band is kept and scaled: below the corner the channels
  // are equal, the mid is never filtered, and at width 1 with the corner at
  // its lowest the output is the input. The slope below the corner is the
  // split's, 6 dB per octave.
  width: `var amount = (haasMs.lag(0.05) * 2).clip(0, 1);
var late = DelayC.ar(dry[1], 0.03, (haasMs.lag(0.05) * 0.001).max(0.0005));
var right = (dry[1] * (1 - amount)) + (late * amount);
var mid = (dry[0] + right) * 0.5;
var side = (dry[0] - right) * 0.5;
var wide = (side - LPF.ar(side, monoHz.lag(0.05).min(SampleRate.ir * 0.45))) * width.lag(0.05);
[mid + wide, mid - wide] * outDb.lag(0.05).dbamp`,

  // The transient shaper (#177): a fast envelope (1 ms) of the louder channel,
  // one detector for both so the image stays put, and a slow one that is the
  // fast one lagged (a lag of three times the detection time is nine tenths
  // of the way there after one). Their difference as a share of the
  // fast one is 1 as a note starts and 0 once the slow one has caught up,
  // whatever the level: it blends the attack gain into the sustain gain, in
  // dB. The slow one is the fast one smoothed, not a second detector (two
  // detectors settle at different levels on a held tone, and the tail would
  // take some of the attack gain); in a falling tail it sits above and the
  // share is clipped to 0. The fast envelope falls over 100 ms whatever the
  // detection time, and the first tenth of the share counts as none: between
  // a low note's peaks the fast one sags a little, and without both a held
  // tone would take some of the attack gain. The gain is smoothed 2 ms and
  // has no lookahead: a sound that starts at full level passes its first
  // millisecond at the sustain gain.
  transient: String.raw`var level = dry.abs.reduce(\max);
var time = (detectMs * 0.001).lag(0.05);
var fast = Amplitude.ar(level, 0.001, 0.1);
var slow = Lag.ar(fast, time * 3);
var onset = ((((fast - slow) / fast.max(0.00001)) - 0.1) / 0.9).clip(0, 1);
var gainDb = (attackDb.lag(0.05) * onset) + (sustainDb.lag(0.05) * (1 - onset));
dry * Lag.ar(gainDb, 0.002).dbamp * outDb.lag(0.05).dbamp`,

  // The lo-fi bed (#178): the dry with a slow sag, plus crackle and a band of
  // hiss that are there whether a note plays or not (delta listen plays the
  // bed, and with it what the sag takes off a note). Each side has its own generators. Crackle is Dust2 at
  // `crackle` impulses a second (none at 0), rounded off at 5 kHz; the hiss is
  // band-passed white noise, its level squared (−20 dB at 1, nothing at 0);
  // the sag is smooth noise that only ever takes level away, `sagDb` at most.
  lofi: `var pops = LPF.ar({ Dust2.ar(crackle.lag(0.05)) } ! 2, 5000) * 0.5;
var air = BPF.ar({ WhiteNoise.ar } ! 2, hissHz.lag(0.05).min(SampleRate.ir * 0.45), 1)
  * hiss.lag(0.05).squared * 0.1;
var sag = LFNoise2.kr(sagHz.lag(0.05)).range(-1, 0).clip(-1, 0);
(dry * (sagDb.lag(0.05) * sag).dbamp) + pops + air`,

  // The envelope filter (#179): its own detector on the insert's input (the
  // strip's follower listens after the chain), the louder channel, with the
  // knobs' attack and release. The level times the sensitivity, held to 0..1,
  // lifts the cutoff along an octave curve, never past 0.45 × the sample rate.
  // Resonance as the autofilter's: the master limiter holds its peak.
  envfilter: String.raw`var level = Amplitude.kr(dry.abs.reduce(\max), (attackMs * 0.001), (releaseMs * 0.001));
var env = (level * sensDb.lag(0.05).dbamp).clip(0, 1);
var freq = (cutoffHz.lag(0.05) * (2 ** (env * depthOct.lag(0.05))))
  .clip(20, SampleRate.ir * 0.45);
RLPF.ar(dry, freq, 1 - resonance.lag(0.05))`,

  // The two-band dynamics (#180): a fourth-order split (two second-order
  // Butterworths in a row each way, Linkwitz–Riley: the bands sum back flat in
  // level, with the split's phase turn), then the compressor insert's
  // Compander on each band, its detector that band's louder channel, so a
  // loud bass note never ducks the highs. Both bands share the attack and
  // the release; the makeup comes after the sum. The phase turn is half a
  // cycle at the crossover: blended with the dry (a mix under 1) the two
  // cancel there, and delta listen plays that difference. It is an insert to
  // run fully wet.
  multiband: String.raw`var cross = crossHz.lag(0.05).min(SampleRate.ir * 0.45);
var low = LPF.ar(LPF.ar(dry, cross), cross);
var high = HPF.ar(HPF.ar(dry, cross), cross);
var attack = (attackMs * 0.001).lag(0.05);
var release = (releaseMs * 0.001).lag(0.05);
var squash = { |band, thresholdDb, ratio|
  Compander.ar(band, band.abs.reduce(\max), thresholdDb.lag(0.05).dbamp, 1,
    ratio.lag(0.05).reciprocal, attack, release)
};
(squash.(low, lowThresholdDb, lowRatio) + squash.(high, highThresholdDb, highRatio))
  * makeupDb.lag(0.05).dbamp`,

  // A rotary speaker (#195), mono in, two microphones out. The input splits
  // at 800 Hz (the highs are the input minus the lows: flat when summed as
  // they are, a few dB of moving colour near 800 Hz once the horn is delayed):
  // the horn takes the highs, a Doppler delay of 1.5 ms ± 0.7 and a level
  // swing, the two sides half a turn apart; the drum takes the lows with a
  // level swing only, a little slower. `speed` picks the rate between `slowHz`
  // (0) and `fastHz` (1) on a ratio scale, and the rate, not the phase, is
  // lagged (Lag's 3 s to −60 dB: most of the way in about a second): the
  // rotor's weight, so a speed change glides and the swing never jumps.
  rotary: `var slow = slowHz.lag(0.05);
var rate = Lag.kr(slow * ((fastHz.lag(0.05) / slow) ** speed.lag(0.05)), 3);
var amount = depth.lag(0.05);
var mono = dry.sum * 0.5;
var low = LPF.ar(LPF.ar(mono, 800), 800);
var high = mono - low;
var turn = SinOsc.kr(rate, [0, pi]);
var near = SinOsc.kr(rate, [0.5pi, 1.5pi]);
var horn = DelayC.ar(high, 0.01, 0.0015 + (turn * amount * 0.0007)) * (1 + (near * amount * 0.5));
var drum = low * (1 + (SinOsc.kr(rate * 0.83, [0.5pi, 1.5pi]) * amount * 0.3));
horn + drum`,
}
