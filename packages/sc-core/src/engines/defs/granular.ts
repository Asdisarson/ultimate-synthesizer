/**
 * The granular engine's SynthDef body (grill #2, "Engine designs"): an
 * `Impulse` at `density` per second fires `size`-second Hann grains from the
 * loaded sample (channel 0, mono) through a stereo `GrainBuf`, then the ADSR
 * (which frees the voice) and the level.
 *
 * Per grain (GrainBuf polls every input but the trigger at grain start):
 * - **Pitch.** The note's frequency over the root's and the bend wheel, times
 *   a random ± `pitchJitter` semitones. Never `BufRateScale` (the grill's
 *   table has it): unlike PlayBuf, GrainBuf already scales its rate by the
 *   file's sample rate over the server's (GrainUGens.cpp,
 *   `GrainBuf_next_start_new`), so a second factor would play a 32 kHz file
 *   ≈ 7 st flat on a 48 kHz server — the integration test's 32 kHz fixture
 *   catches it.
 * - **Position.** GrainBuf's `pos` is where the grain STARTS, 0–1 of the file:
 *   `position` + a scan playhead + a random offset, wrapped into the file. The
 *   playhead drifts at `scan` × real time (a `Phasor` that wraps itself, so a
 *   long hold never loses precision; negative scans backwards). The spray is
 *   bipolar — a window `spray` wide centred on the position (± spray/2), the
 *   mod wheel widening it by up to 0.5.
 * - **Pan.** The voice's `pan` ± `spread`, clipped to the field.
 *
 * Overlapping grains add up: the output is scaled by 1/√(density × size) once
 * more than one grain overlaps on average, so a dense cloud of incoherent
 * grains lands near a sparse one's level instead of 10× louder. Every divisor
 * is guarded (`BufFrames` ≥ 1) so no setting divides by zero.
 *
 * Lock (#198): with `lock` on the grains start at the note's own frequency
 * times `lockRatio` instead of at `density`, so the cloud has a comb at that
 * pitch: a buzz in tune. The rate stops at 100 grains sounding at once
 * (100 / `size`), so a long grain on a high note buzzes lower than the note:
 * the Size knob stays the player's. With `lock` off nothing changes.
 *
 * sclang, appended to the generated control preamble (synthdefs.ts), so every
 * control is already a var of its own name — the body never redeclares one
 * (`spread`, `size`, `position`…). No backslash symbols, and every mixed
 * expression is parenthesized: sclang evaluates binary operators strictly
 * left to right.
 */
export const GRANULAR_BODY = `var env = EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2);
var pitchRate = (freq * (bend * bendRange).midiratio * lockRatio).min(100 / size);
var grains = Select.kr(lock, [density, pitchRate]);
var trig = Impulse.ar(grains);
var frames = BufFrames.kr(buf).max(1);
var rate = (freq / root.midicps) * ((bend * bendRange).midiratio);
var jitter = TRand.ar(pitchJitter.neg, pitchJitter, trig).midiratio;
var head = Phasor.ar(0, (scan * BufRateScale.kr(buf)) / frames, 0, 1);
var width = (spray + (mod * 0.5)).clip(0, 1);
var pos = (position + head + (TRand.ar(-0.5, 0.5, trig) * width)).wrap(0, 1);
var grainPan = (pan + TRand.ar(spread.neg, spread, trig)).clip(-1, 1);
var gain = 1 / ((grains * size).max(1).sqrt);
var sig = GrainBuf.ar(2, trig, size, buf, rate * jitter, pos, 2, grainPan) * gain * env * amp * level.dbamp;
OffsetOut.ar(out, sig);`
