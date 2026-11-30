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
 * The Lorenz shape: its integration step, how many of them make one LFO
 * cycle, and the gain on LorenzL's output — x × 0.04, about ±0.8 — that
 * brings its swings to the rails.
 */
const LORENZ_STEP = 0.02
const LORENZ_STEPS_PER_CYCLE = 50
const LORENZ_GAIN = 1.2

/**
 * An LFO from a phasor, so any change of `reset` (a counter Node steps) puts
 * it back at phase 0 — how a synced LFO is aligned to a beat; a Phasor's own
 * trigger fires only on a rise from zero, so the change, not the value, is
 * the trigger. Shapes: 0 sine, 1 triangle, 2 saw, 3 square, 4 random (a new
 * value each cycle). Bipolar, −1..1.
 *
 * The wander shapes (#140) never repeat. 5 smooth: a new random value each
 * cycle, eased to from the last one over the cycle. 6 drift: the same glide
 * towards a bounded random walk (each step at most 0.35 from the last), so it
 * wanders instead of jumping. Both step on the phasor, so a synced one still
 * lands its values on the beat. 7 lorenz: the x of a Lorenz system, about one
 * lobe per cycle at `rateHz`; it has no phase, so a reset doesn't move it,
 * and each LFO starts from its own point near the origin (from its bus
 * number, kept below 1: a start far off the attractor can run the Euler steps
 * away), so two at the same rate don't trace the same path. All eight run in every LFO: `shape` only
 * picks the one written.
 */
export const LFO_DEF = `SynthDef("${LFO_DEF_NAME}", { |bus = 0, shape = 0, rateHz = 1, reset = 0|
  var rate = rateHz.lag(0.05);
  var phase = Phasor.kr(Changed.kr(reset), rate * ControlDur.ir, 0, 1, 0);
  var wrapped = (phase - Delay1.kr(phase)) < 0;
  var step = wrapped + Impulse.kr(0);
  var ease = (1 - (phase * pi).cos) * 0.5;
  var glide = { |target|
    var from = Latch.kr(Delay1.kr(target), step);
    from + ((target - from) * ease)
  };
  var lorenz = LorenzL.ar((rate * ${LORENZ_STEPS_PER_CYCLE}).min(SampleRate.ir * 0.25), 10, 28, 2.667, ${LORENZ_STEP}, 0.1 + ((bus % 16) * 0.05));
  var shapes = [
    SinOsc.kr(0, phase * 2pi),
    ((phase * 4) - 1).fold(-1, 1),
    (phase * 2) - 1,
    (phase < 0.5) * 2 - 1,
    TRand.kr(-1, 1, step),
    glide.(TRand.kr(-1, 1, step)),
    glide.(Demand.kr(step, 0, Dbrown(-1, 1, 0.35))),
    (A2K.kr(lorenz) * ${LORENZ_GAIN}).clip(-1, 1)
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
