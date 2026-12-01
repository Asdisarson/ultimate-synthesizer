import { DEFAULT_UNISON, unisonStack } from './unison.js'

/**
 * The subtractive engine's SynthDef body (grill #2, "Engine designs"): a
 * unison stack of detuned saw→pulse crossfades (unison.ts; one def per count,
 * #140), a square sub an octave down and white noise, through a resonant
 * low-pass whose cutoff follows the key, the envelope and the mod wheel
 * (+4 octaves), then the ADSR (which frees the voice) and the pan.
 *
 * Hard sync (#197): with `sync` on, each copy of the stack is a `SyncSaw`, a
 * saw restarted at the copy's own pitch (so the note stays the note) that
 * runs `syncRatio` times faster, up to two octaves more by the ADSR through
 * `syncEnv`: the sweep. The shape is the saw then; Pulse Width and Shape do
 * nothing. With `sync` off the `Select` passes the stack as it always was.
 * The sub and the noise are not synced.
 *
 * sclang, appended to the generated control preamble (synthdefs.ts), so every
 * control arrives as a var of its own name. No backslash symbols here: in a TS
 * string `\noise` would silently become a newline + "oise".
 *
 * sclang evaluates binary operators strictly left to right, so every mixed
 * expression is parenthesized.
 */
export function subtractiveBody(voices: number): string {
  return `var pitch = freq * (bend * bendRange).midiratio;
var env = EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2);
var slave = syncRatio * (2 ** (env * syncEnv * 2));
var osc = { |ratio|
  var plain = XFade2.ar(Saw.ar(pitch * ratio), Pulse.ar(pitch * ratio, pw), (shape * 2) - 1);
  var synced = SyncSaw.ar(pitch * ratio, (pitch * ratio * slave).min(SampleRate.ir * 0.45));
  Select.ar(sync, [plain, synced])
};
var stack = ${unisonStack(voices, 'osc.(ratio)')};
var src = stack + (Pulse.ar(pitch * 0.5) * sub) + (WhiteNoise.ar * noise);
var key = (pitch / 261.6256) ** keyTrack;
var fc = (cutoff * key * (2 ** ((env * envAmt * 5) + (mod * 4)))).clip(20, SampleRate.ir * 0.45);
var sig = RLPF.ar(src, fc, 1 - (0.95 * res)) * env * amp * level.dbamp;
OffsetOut.ar(out, Balance2.ar(sig[0], sig[1], pan));`
}

/** The two-voice body: the engine's sound before unison had a knob. */
export const SUBTRACTIVE_BODY = subtractiveBody(DEFAULT_UNISON)
