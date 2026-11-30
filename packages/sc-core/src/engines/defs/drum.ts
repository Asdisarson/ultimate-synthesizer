/**
 * The Drum engine's SynthDef bodies (#194): six pieces, one SynthDef each,
 * picked per note as unison is. A voice only runs the piece it sounds.
 *
 * - **A piece ends by itself.** Its level envelope is a one-shot with the
 *   doneAction; the key's release (`gate` 0) does nothing. A steal sends a
 *   negative gate (voice-manager.ts, `STEAL_GATE`), and `alive` is an envelope
 *   whose gate is 1 while the control is 0 or more and the control itself once
 *   it is negative: EnvGen's forced release, 20 ms, then free. The raw value
 *   matters: a steal can land in the voice's first block (the gate latch,
 *   synthdefs.ts), and only a forced release ends an envelope that never
 *   opened. A comparison (`gate >= 0`) would leave that voice silent but alive
 *   for its whole decay.
 * - **Kit or Pitched** (`map` 0 or 1). In Kit the key only chose the piece
 *   (`DRUM_KIT_MAP`): the piece plays at its own pitch, moved by its Tune knob
 *   in semitones. In Pitched the chosen piece follows the key: a tonal piece's
 *   body rests on the note's own frequency (a kick played as a bass line is in
 *   tune), and a noise piece's bands move by the key's distance from C4.
 * - The four tom keys of an octave (F, G, A, B) are four toms: in Kit the tom
 *   reads the key's pitch class and sits 0, 2, 4 or 6 semitones up. It reads the
 *   `freq` control itself ('freq'.kr, the same control the preamble declared),
 *   not the preamble's `freq`, which glides: under a glide the tom would step
 *   through other keys' pitches on its way.
 * - `punch` (plus half the mod wheel) is the attack: the depth of a tonal
 *   piece's pitch drop and the level of its click, the first burst of a noise
 *   piece.
 * - The hats are six pulse waves at the inharmonic ratios of the classic
 *   drum-machine cymbal, band-passed and high-passed; closed and open differ
 *   in their decay only, each with its own knob.
 *
 * sclang, appended to the generated control preamble (synthdefs.ts). No
 * backslash symbols; every mixed expression is parenthesized.
 */

export const DRUM_PIECES = ['kick', 'snare', 'hat', 'open', 'tom', 'clap'] as const
export type DrumPiece = (typeof DRUM_PIECES)[number]

/** The SynthDef of each piece, in `DRUM_PIECES` order: the catalog's def list. */
export const DRUM_DEFS = DRUM_PIECES.map((piece) => `usyn-drum-${piece}`)

/**
 * Kit map: the piece of each pitch class, C to B, the same in every octave
 * (the General MIDI drum octave's layout). An index into `DRUM_PIECES`.
 */
export const DRUM_KIT_MAP: readonly number[] = [
  0, // C   kick
  1, // C♯  snare (the rim's key)
  1, // D   snare
  5, // D♯  clap
  1, // E   snare
  4, // F   tom
  2, // F♯  closed hat
  4, // G   tom
  2, // G♯  closed hat (the pedal's key)
  4, // A   tom
  3, // A♯  open hat
  4, // B   tom
]

/** Shared head: the steal fade, the mode, the wheel, the attack amount. */
const HEAD = `var alive = EnvGen.kr(Env.asr(0, 1, 0.01), Select.kr(gate < 0, [1, gate]), doneAction: 2);
var pitched = map > 0.5;
var wheel = (bend * bendRange).midiratio;
var hit = (punch + (mod * 0.5)).clip(0, 1);
var keyRatio = freq / 261.6256;`

const tail = (sig: string) => `OffsetOut.ar(out, Pan2.ar(${sig} * alive * amp * level.dbamp, pan));`

const KICK = `${HEAD}
var base = Select.kr(pitched, [50 * kickTune.midiratio, freq]) * wheel;
var env = EnvGen.kr(Env.perc(0.001, kickDecay, 1, -5), doneAction: 2);
var drop = EnvGen.kr(Env.perc(0, 0.05, 1, -6));
var body = SinOsc.ar((base * (1 + (drop * hit * 4))).min(18000), 0.5pi);
var click = HPF.ar(WhiteNoise.ar, 1200) * EnvGen.kr(Env.perc(0, 0.004)) * hit * 0.4;
var sig = (body + click) * env * 0.9;
${tail('sig')}`

const SNARE = `${HEAD}
var base = Select.kr(pitched, [185 * snareTune.midiratio, freq]) * wheel;
var env = EnvGen.kr(Env.perc(0.001, snareDecay, 1, -4), doneAction: 2);
var drop = EnvGen.kr(Env.perc(0, 0.03, 1, -6));
var shell = (SinOsc.ar((base * (1 + (drop * hit))).min(18000)) + (SinOsc.ar((base * 1.78).min(18000)) * 0.5))
  * EnvGen.kr(Env.perc(0.001, snareDecay * 0.6, 1, -6));
var wires = BPF.ar(WhiteNoise.ar, (base * 24).clip(1500, 9000), 1.2);
var sig = ((shell * 0.5) + (wires * (0.5 + (hit * 0.5)))) * env * 0.8;
${tail('sig')}`

const hat = (decay: string, tune: string) => `${HEAD}
var ratio = Select.kr(pitched, [${tune}.midiratio, keyRatio]) * wheel;
var env = EnvGen.kr(Env.perc(0.001, ${decay}, 1, -6), doneAction: 2);
var metal = [205.3, 304.4, 369.6, 522.7, 540, 800].collect { |hz|
  Pulse.ar((hz * ratio).min(12000), 0.5)
}.sum / 6;
var band = BPF.ar(metal, (8000 * ratio).clip(2000, 14000), 0.7);
var sig = HPF.ar(band + (metal * 0.2), (6000 * ratio).clip(1500, 12000)) * env * (1.2 + (hit * 1.2));
${tail('sig')}`

const TOM = `${HEAD}
var step = ('freq'.kr(440).cpsmidi.round - 5).mod(12);
var base = Select.kr(pitched, [110 * (tomTune + step).midiratio, freq]) * wheel;
var env = EnvGen.kr(Env.perc(0.001, tomDecay, 1, -4), doneAction: 2);
var drop = EnvGen.kr(Env.perc(0, 0.08, 1, -5));
var body = SinOsc.ar((base * (1 + (drop * hit * 0.8))).min(18000), 0.5pi);
var skin = BPF.ar(WhiteNoise.ar, (base * 6).clip(300, 6000), 0.8) * EnvGen.kr(Env.perc(0, 0.02)) * hit;
var sig = (body + (skin * 0.5)) * env * 0.8;
${tail('sig')}`

const CLAP = `${HEAD}
var ratio = Select.kr(pitched, [clapTune.midiratio, keyRatio]) * wheel;
var bursts = [0, 0.011, 0.022].collect { |wait|
  EnvGen.kr(Env.new([0, 0, 1, 0], [wait, 0.001, 0.011], -4))
}.sum * hit;
var room = EnvGen.kr(Env.new([0, 0, 1, 0], [0.033, 0.001, clapDecay], -5), doneAction: 2);
var noise = BPF.ar(WhiteNoise.ar, (1100 * ratio).clip(300, 8000), 0.6)
  + (BPF.ar(WhiteNoise.ar, (2400 * ratio).clip(600, 12000), 0.9) * 0.5);
var sig = noise * (bursts + room) * 1.6;
${tail('sig')}`

/** The body of each piece's SynthDef, by def name. */
export const DRUM_BODIES: Readonly<Record<string, string>> = {
  'usyn-drum-kick': KICK,
  'usyn-drum-snare': SNARE,
  'usyn-drum-hat': hat('hatDecay', 'hatTune'),
  'usyn-drum-open': hat('openDecay', 'openTune'),
  'usyn-drum-tom': TOM,
  'usyn-drum-clap': CLAP,
}
