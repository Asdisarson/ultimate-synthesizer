/**
 * The FM engine's SynthDef body (grill #2, "Engine designs"): a `SinOscFB`
 * modulator at `ratio` × the note phase-modulates a `SinOsc` carrier at the
 * note. The index — the carrier's peak phase deviation in radians — is the knob
 * plus 8 × the mod wheel; `indexEnv` hands that share of it to a percussive
 * envelope decaying over `modDecay`, so the tone darkens as the note sounds.
 *
 * - `feedback` (0–1) is 0–0.95 rad of the modulator's self-modulation: sine →
 *   saw-like. SinOscFB adds its previous output sample to its phase, so an
 *   error is scaled by feedback · cos(phase) each sample. Under 1 rad that is
 *   below 1 at every phase and modulator frequency, and the loop settles. Past
 *   1 rad it period-doubles into a tone at Nyquist: hash, not a saw. π/2 rad
 *   puts 65% of the voice's power at ≥ 20 kHz (A3, ratio 1, index 2). The edge
 *   is sharpest on the slowest modulator: MIDI 0 bent down, ratio 0.25, 1.82 Hz
 *   (SC 3.14.1). There 1.00 rad is clean and 1.01 rad puts 0.26% of the power at
 *   ≥ 20 kHz. 0.95 rad keeps a margin below the edge.
 * - The phase handed to the carrier is wrapped into ±π. SinOsc's phase input is
 *   exact only within ±8π (SinOsc help), and index 20 + mod 8 reaches 28 rad.
 * - The carrier is DC-blocked before the envelope. Sine-on-sine PM has zero
 *   mean only while the modulator stays odd about the carrier's phase origin,
 *   which holds at feedback 0 with a ratio untouched since note-on. At ratio 1/n
 *   (1, 1/2, 1/3, 1/4) the sideband f − n·ratio·f sits on 0 Hz. A saw-like
 *   feedback modulator breaks that symmetry (2.9% of the peak at ratio 1, index
 *   2, feedback 1), and so does a ratio moved on a held note (a knob, a preset,
 *   MCP synth_set_params): back at ratio 1 the modulator is some φ off the
 *   carrier, for a DC of J_1(index)·sin φ — up to 0.58 of the voice at index 2.
 *   Feedback's offset has the same sign in every voice, so it would stack across
 *   the polyphony; any offset thumps on release, and the master does not block
 *   DC. LeakDC's coef is per sample, fc = (1 − coef)·SR/2π: 0.999 is ≈ 7–8 Hz
 *   at 44.1/48 kHz (τ ≈ 21–23 ms), where the default 0.995 (≈ 35–38 Hz) would
 *   thin low bass.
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
var modulator = SinOscFB.ar(pitch * ratio, feedback * 0.95);
var carrier = LeakDC.ar(SinOsc.ar(pitch, (modulator * depth).wrap(-pi, pi)), 0.999);
OffsetOut.ar(out, Pan2.ar(carrier * env * amp * level.dbamp, pan));`
