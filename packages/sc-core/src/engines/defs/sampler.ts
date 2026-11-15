/**
 * The sampler engine's SynthDef body (grill #2, "Engine designs"): a phasor
 * reads the loaded sample (channel 0, mono, cubic) at the note's pitch relative
 * to `root`, from `start` to `end` of its length, looped or once, then a
 * resonant low-pass that the mod wheel opens by up to 4 octaves, the ADSR and
 * a pan.
 *
 * The rate is the note's frequency over the root's (`freq / root.midicps`),
 * the tune and the bend wheel in semitones, and `BufRateScale` — the file's
 * sample rate over the server's, so a 44.1 kHz sample plays in tune on a
 * 48 kHz server.
 *
 * `start` and `end` (#114) bound what plays, and both are live. A phasor
 * counts frames through the stretch, from 0 to its length, and the buffer is
 * read at `start` plus that: with `loop` on the stretch repeats, and it
 * follows the two as they move (Start moved, the playhead moves with it; End
 * moved below the playhead, the playhead wraps into the new stretch). Once
 * through (loop 0), the first wrap is the voice's end: it is silenced from that
 * sample (`over`) and freed at the next control block, whatever its gate; a
 * looped voice ends with its envelope. Wraps count only while `loop` is off,
 * so a loop switched off mid-note plays on to End and stops there.
 *
 * The stretch is never shorter than eight samples of output (`rate * 8`
 * frames): Start at or past End plays that sliver, and every pass ends in a
 * wrap the detector sees (the phase steps back by more than it steps forward),
 * so a one-shot always ends. PlayBuf, which this replaces, could only loop the
 * whole buffer.
 *
 * sclang, appended to the generated control preamble (synthdefs.ts). No
 * backslash symbols, and every mixed expression is parenthesized: sclang
 * evaluates binary operators strictly left to right.
 */
export const SAMPLER_BODY = `var env = EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2);
var rate = (freq / root.midicps) * ((tune + (bend * bendRange)).midiratio) * BufRateScale.kr(buf);
var frames = BufFrames.kr(buf);
var span = ((end - start) * frames).max(rate * 8).max(8);
var phase = Phasor.ar(0, rate, 0, span);
var wrapped = (phase - Delay1.ar(phase)) < 0;
var over = PulseCount.ar(wrapped * (loop < 1)) > 0;
var src = BufRd.ar(1, buf, (start * frames) + phase, 0, 4) * (1 - over);
var fc = (cutoff * (2 ** (mod * 4))).clip(20, SampleRate.ir * 0.45);
var sig = RLPF.ar(src, fc, 1 - (0.95 * res)) * env * amp * level.dbamp;
FreeSelf.kr(A2K.kr(over));
OffsetOut.ar(out, Pan2.ar(sig, pan));`
