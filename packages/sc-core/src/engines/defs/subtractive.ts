/**
 * The subtractive engine's SynthDef body (grill #2, "Engine designs"): two
 * detuned saw→pulse crossfades, a square sub an octave down and white noise,
 * through a resonant low-pass whose cutoff follows the key, the envelope and
 * the mod wheel (+4 octaves), then the ADSR (which frees the voice) and a pan.
 *
 * sclang, appended to the generated control preamble (synthdefs.ts), so every
 * control arrives as a var of its own name. No backslash symbols here: in a TS
 * string `\noise` would silently become a newline + "oise".
 *
 * sclang evaluates binary operators strictly left to right, so every mixed
 * expression is parenthesized.
 */
export const SUBTRACTIVE_BODY = `var pitch = freq * (bend * bendRange).midiratio;
var env = EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2);
var spread = (detune / 200).midiratio;
var osc = { |ratio| XFade2.ar(Saw.ar(pitch * ratio), Pulse.ar(pitch * ratio, pw), (shape * 2) - 1) };
var src = ((osc.(spread) + osc.(spread.reciprocal)) * 0.5) + (Pulse.ar(pitch * 0.5) * sub) + (WhiteNoise.ar * noise);
var key = (pitch / 261.6256) ** keyTrack;
var fc = (cutoff * key * (2 ** ((env * envAmt * 5) + (mod * 4)))).clip(20, SampleRate.ir * 0.45);
var sig = RLPF.ar(src, fc, 1 - (0.95 * res)) * env * amp * level.dbamp;
OffsetOut.ar(out, Pan2.ar(sig, pan));`
