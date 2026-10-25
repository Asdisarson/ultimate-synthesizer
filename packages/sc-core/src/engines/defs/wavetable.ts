/**
 * The wavetable engine's SynthDef body (grill #2, "Engine designs"): two
 * detuned `VOsc`s scan the Node-built tables (wavetables.ts) by `position`,
 * which an LFO sweeps (±lfoDepth/2) and the mod wheel pushes up to +0.5, then
 * a resonant low-pass, the ADSR (which frees the voice) and a pan.
 *
 * The scan stays strictly below the last table: `VOsc` at a bufpos ≥ B+N−1
 * reads buffer B+N (sc-reply-facts fact 5), so the clip wraps the whole sum —
 * position, LFO and mod — and the top is `numTables − 1.001`.
 *
 * sclang, appended to the generated control preamble (synthdefs.ts), so every
 * control arrives as a var of its own name. No backslash symbols (a TS string
 * would eat them), and every mixed expression is parenthesized: sclang
 * evaluates binary operators strictly left to right.
 */
export const WAVETABLE_BODY = `var pitch = freq * (bend * bendRange).midiratio;
var env = EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2);
var spread = (detune / 200).midiratio;
var pos = (position + (SinOsc.kr(lfoRate) * lfoDepth * 0.5) + (mod * 0.5)).clip(0, 1);
var bufpos = tableBase + (pos * (numTables - 1.001));
var src = (VOsc.ar(bufpos, pitch * spread) + VOsc.ar(bufpos, pitch / spread)) * 0.5;
var fc = cutoff.clip(20, SampleRate.ir * 0.45);
var sig = RLPF.ar(src, fc, 1 - (0.95 * res)) * env * amp * level.dbamp;
OffsetOut.ar(out, Pan2.ar(sig, pan));`
