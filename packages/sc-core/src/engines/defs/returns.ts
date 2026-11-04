import {
  DELAY_DEF_NAME,
  DELAY_MAX_SECONDS,
  DELAY_MIN_SECONDS,
  type ReverbType,
  reverbDefName,
} from '../mix/returns.js'

/**
 * The returns' SynthDefs (#91), core UGens only: each reads its return bus
 * (the sum of every strip's send), writes the mix (bus 0) with `Out`, and
 * fades with `on` (lagged 300 ms, so a replaced node's tail crossfades into
 * its replacement rather than cutting). `levelDb` is the return's level into
 * the mix. Every knob is lagged so a move never clicks. On a mono output the
 * wet signal is summed to bus 0 (bus 1 is sclang's first private bus there),
 * as the strips do.
 */

const out = (stereoOut: boolean) =>
  `Out.ar(0, ${stereoOut ? 'wet' : 'Mix(wet)'} * on.lag(0.3) * levelDb.dbamp.lag(0.05));`

/** The reverb def for `type`. GVerb's room and tail are per-node constants of size: never modulated (75.2). */
export function reverbDef(type: ReverbType, stereoOut = true): string {
  const name = reverbDefName(type)
  if (type === 'freeverb') {
    return `SynthDef("${name}", { |bus = 0, size = 0.6, damp = 0.5, levelDb = 0, on = 0|
  var in = In.ar(bus, 2);
  var wet = FreeVerb2.ar(in[0], in[1], 1, size.lag(0.05), damp.lag(0.05));
  ${out(stereoOut)}
})`
  }
  // Mono in, stereo out; the room (10–200 m, from size) and its tail (1–6 s)
  // are fixed at spawn: a size change rebuilds the node, crossfaded.
  return `SynthDef("${name}", { |bus = 0, size = 0.6, damp = 0.5, levelDb = 0, on = 0|
  var in = Mix(In.ar(bus, 2)) * 0.5;
  var wet = GVerb.ar(in, 10 + (size * 190), 1 + (size * 5), damp.lag(0.05), 0.5, 15, 0, 1, 1, 300);
  ${out(stereoOut)}
})`
}

/**
 * The delay: a stereo DelayC, its time lagged 100 ms so a tempo change
 * glides rather than zips, feedback through a low-pass, and ping-pong by
 * feeding the input to the left and crossing the feedback. Holds up to
 * `DELAY_MAX_SECONDS`. Feedback through LocalIn/LocalOut adds one control
 * block (≈ 1.3 ms at 48 kHz) to every repeat after the first.
 */
export function delayDef(stereoOut = true): string {
  return `SynthDef("${DELAY_DEF_NAME}", { |bus = 0, delayTime = 0.25, feedback = 0.4, pingPong = 0, dampHz = 6000, levelDb = 0, on = 0|
  var in = In.ar(bus, 2);
  var fb = LocalIn.ar(2);
  var time = delayTime.lag(0.1).clip(${DELAY_MIN_SECONDS}, ${DELAY_MAX_SECONDS});
  var pp = pingPong.lag(0.05);
  var feedIn = (in * (1 - pp)) + ([Mix(in) * 0.5, 0] * pp);
  var crossed = (fb * (1 - pp)) + (fb.reverse * pp);
  var wet = DelayC.ar(feedIn + (crossed * feedback.lag(0.05)), ${DELAY_MAX_SECONDS}, time);
  wet = LPF.ar(wet, dampHz.lag(0.05).min(SampleRate.ir * 0.45));
  LocalOut.ar(wet);
  ${out(stereoOut)}
})`
}
