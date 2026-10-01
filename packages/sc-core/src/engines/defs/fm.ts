/**
 * The FM engine's SynthDef body (grill #2, "Engine designs"): a `SinOscFB`
 * modulator at `ratio` × the note phase-modulates a `SinOsc` carrier at the
 * note. The index — the carrier's peak phase deviation in radians — is the knob
 * plus 8 × the mod wheel; `indexEnv` hands that share of it to a percussive
 * envelope decaying over `modDecay`, so the tone darkens as the note sounds.
 *
 * - `feedback` (0–1) is 0–π/2 rad of the modulator's self-modulation: sine →
 *   saw-like, stopping short of the chaotic overmodulation beyond it.
 * - The phase handed to the carrier is wrapped into ±π. SinOsc's phase input is
 *   exact only within ±8π (SinOsc help), and index 20 + mod 8 reaches 28 rad.
 * - Only the ADSR has a doneAction: the index envelope ends long before a held
 *   note does, and must not free it.
 *
 * sclang, appended to the generated control preamble (synthdefs.ts), so every
 * control arrives as a var of its own name. No backslash symbols here: in a TS
 * string `\noise` would silently become a newline + "oise". sclang evaluates
 * binary operators strictly left to right, so every mixed expression is
 * parenthesized.
 */
export const FM_BODY = `var pitch = freq * (bend * bendRange).midiratio;
var env = EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2);
var indexShape = EnvGen.kr(Env.perc(0.001, modDecay));
var depth = (index + (mod * 8)) * ((1 - indexEnv) + (indexEnv * indexShape));
var modulator = SinOscFB.ar(pitch * ratio, feedback * 0.5pi);
var carrier = SinOsc.ar(pitch, (modulator * depth).wrap(-pi, pi));
Out.ar(out, Pan2.ar(carrier * env * amp * level.dbamp, pan));`
