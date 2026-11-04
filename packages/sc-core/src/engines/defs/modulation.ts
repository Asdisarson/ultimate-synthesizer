/**
 * The modulation SynthDefs (#92), core UGens only, all control rate. The
 * sources write their bus; an assignment reads its source's bus and writes
 * the target's value — the knob's base plus the depth of the target's range
 * per unit of the source, clipped to the range — to its own bus, which the
 * target's node (or each voice) reads via `/n_map`.
 */

export const LFO_DEF_NAME = 'usyn-lfo'
export const FOLLOWER_DEF_NAME = 'usyn-follower'
export const MACRO_DEF_NAME = 'usyn-macro'
export const ASSIGN_DEF_NAME = 'usyn-assign'

/**
 * An LFO from a phasor, so any change of `reset` (a counter Node steps) puts
 * it back at phase 0 — how a synced LFO is aligned to a beat; a Phasor's own
 * trigger fires only on a rise from zero, so the change, not the value, is
 * the trigger. Shapes: 0 sine, 1 triangle, 2 saw, 3 square, 4 random (a new
 * value each cycle). Bipolar, −1..1.
 */
export const LFO_DEF = `SynthDef("${LFO_DEF_NAME}", { |bus = 0, shape = 0, rateHz = 1, reset = 0|
  var phase = Phasor.kr(Changed.kr(reset), rateHz.lag(0.05) * ControlDur.ir, 0, 1, 0);
  var wrapped = (phase - Delay1.kr(phase)) < 0;
  var shapes = [
    SinOsc.kr(0, phase * 2pi),
    ((phase * 4) - 1).fold(-1, 1),
    (phase * 2) - 1,
    (phase < 0.5) * 2 - 1,
    TRand.kr(-1, 1, wrapped + Impulse.kr(0))
  ];
  Out.kr(bus, Select.kr(shape, shapes));
})`

/** The envelope of an engine's bus (after its inserts, before its fader), 0..1: the two channels' power summed, so a pan doesn't move it. */
export const FOLLOWER_DEF = `SynthDef("${FOLLOWER_DEF_NAME}", { |bus = 0, in = 0, attackMs = 10, releaseMs = 100|
  var level = Amplitude.kr(In.ar(in, 2).squared.sum.sqrt, (attackMs * 0.001).lag(0.05), (releaseMs * 0.001).lag(0.05));
  Out.kr(bus, level.clip(0, 1));
})`

/** A macro knob: its value, lagged so a move never steps. */
export const MACRO_DEF = `SynthDef("${MACRO_DEF_NAME}", { |bus = 0, value = 0|
  Out.kr(bus, value.lag(0.02));
})`

/** An assignment: base + depth × (hi − lo) × source, clipped to lo..hi. */
export const ASSIGN_DEF = `SynthDef("${ASSIGN_DEF_NAME}", { |bus = 0, src = 0, base = 0, depth = 0, lo = 0, hi = 1|
  var signal = In.kr(src);
  Out.kr(bus, (base.lag(0.02) + (depth.lag(0.02) * (hi - lo) * signal)).clip(lo, hi));
})`
