/**
 * The sampler engine's SynthDef body (grill #2, "Engine designs"): `PlayBuf`
 * reads the loaded sample (channel 0, mono) at the note's pitch relative to
 * `root`, from `start` × its length, looped or once, then a resonant low-pass
 * that the mod wheel opens by up to 4 octaves, the ADSR and a pan.
 *
 * The rate is the note's frequency over the root's (`freq / root.midicps`),
 * the tune and the bend wheel in semitones, and `BufRateScale` — the file's
 * sample rate over the server's, so a 44.1 kHz sample plays in tune on a
 * 48 kHz server. A one-shot (loop 0) voice frees itself when the sample runs
 * out (doneAction 2), whatever its gate; a looped one when its envelope ends.
 * `start` is read once, when the voice starts (its param is noteOn-scoped).
 *
 * sclang, appended to the generated control preamble (synthdefs.ts). No
 * backslash symbols, and every mixed expression is parenthesized: sclang
 * evaluates binary operators strictly left to right.
 */
export const SAMPLER_BODY = `var env = EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2);
var rate = (freq / root.midicps) * ((tune + (bend * bendRange)).midiratio) * BufRateScale.kr(buf);
var src = PlayBuf.ar(1, buf, rate, 1, start * BufFrames.kr(buf), loop, doneAction: 2);
var fc = (cutoff * (2 ** (mod * 4))).clip(20, SampleRate.ir * 0.45);
var sig = RLPF.ar(src, fc, 1 - (0.95 * res)) * env * amp * level.dbamp;
OffsetOut.ar(out, Pan2.ar(sig, pan));`
