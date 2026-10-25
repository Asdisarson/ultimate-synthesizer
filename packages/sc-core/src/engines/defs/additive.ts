/**
 * The additive engine's SynthDef body (grill #2, "Engine designs"): 32
 * compile-time sine partials, f_k = f·k·(1 + stretch·(k − 1)), each at
 * a_k = k^−tilt · (evenLevel on even k) · (1 + shimmer·LFNoise1), summed and
 * divided by max(Σa_k, 1) so more partials never means louder. The mod wheel
 * flattens the slope: tilt × (1 − mod).
 *
 * A def must stay under MAX_SYNTHDEF_BYTES (16 383; synthdefs.ts), and 32
 * partials written out per the design measure 23 KB on SC 3.14.1. So, with the
 * same sound:
 * - The design's count gate clip(partials − k + 1, 0, 1) and alias gate
 *   (f_k < 0.45·SR) are one compare per partial: f_k < min(0.45·SR, f(partials
 *   + ½)). f rises with k (stretch ≥ 0), so for a whole `partials` (an int
 *   param; clampParam rounds it) that passes exactly the k ≤ partials below
 *   0.45·SR.
 * - evenLevel scales the even partials' sum once instead of each even partial.
 * - Each shimmer LFNoise1 runs at a fixed rate of its own (1.3–6 Hz) instead of
 *   an ExpRand one.
 * That measures 15.2 KB; the install refuses (and reports) a def over the limit.
 *
 * sclang, appended to the generated control preamble (synthdefs.ts), so every
 * control arrives as a var of its own name. No backslash symbols here: in a TS
 * string `\noise` would silently become a newline + "oise". sclang evaluates
 * binary operators strictly left to right, so every mixed expression is
 * parenthesized.
 */
export const ADDITIVE_BODY = `var pitch = freq * (bend * bendRange).midiratio;
var env = EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2);
var slope = (tilt * (1 - mod)).neg;
var top = partials + 0.5;
var ceiling = (pitch * top * (1 + (stretch * (top - 1)))).min(SampleRate.ir * 0.45);
var bank = (1..32).collect { |k|
  var fk = if(k == 1) { pitch } { pitch * (k + (stretch * (k * (k - 1)))) };
  var shimmerK = LFNoise1.kr(1.3 + ((k * 0.618034).frac * 4.7), shimmer, 1);
  var ak = (if(k == 1) { 1 } { k ** slope }) * (fk < ceiling) * shimmerK;
  [SinOsc.ar(fk) * ak, ak]
};
var odd = bank[0, 2..].flop.collect { |column| column.sum };
var even = bank[1, 3..].flop.collect { |column| column.sum };
var sig = (odd[0] + (even[0] * evenLevel)) / (odd[1] + (even[1] * evenLevel)).max(1);
OffsetOut.ar(out, Pan2.ar(sig * env * amp * level.dbamp, pan));`
