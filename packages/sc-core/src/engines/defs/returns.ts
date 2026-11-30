import { STRIP_METER_ADDRESS } from '../../server/sc-server.js'
import {
  DELAY_DEF_NAME,
  DELAY_MAX_SECONDS,
  DELAY_MIN_SECONDS,
  DELAY_RANGES,
  DRIVE_DEF_NAME,
  DUCK_DEPTH_DB,
  DUCK_DETECTOR_DEF_NAME,
  DUCK_FULL_AT,
  RETURN_METER_IDS,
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

/**
 * The return into the mix, metered post-fader like a strip (#96; its meter id
 * as the replyID). No `var` here: sclang takes declarations only ahead of a
 * body's statements, and this lands after them.
 */
const out = (stereoOut: boolean, meterId: number) =>
  `wet = wet * on.lag(0.3) * levelDb.dbamp.lag(0.05);
  SendPeakRMS.kr(wet, 20, 3, '${STRIP_METER_ADDRESS}', ${meterId});
  Out.ar(0, ${stereoOut ? 'wet' : 'Mix(wet)'});`

/**
 * The duck (#187), in both reverbs: the wet falls up to DUCK_DEPTH_DB under a
 * loud dry sound. `duckBus` is the detector's control bus, given at spawn
 * (Node sends duck 0 when this tree has none). The duck is full once the
 * detector reads DUCK_FULL_AT; its own release is the comeback.
 */
const DUCK = `wet = wet * (duck.lag(0.05) * (In.kr(duckBus) * ${1 / DUCK_FULL_AT}).clip(0, 1) * ${-DUCK_DEPTH_DB}).dbamp;`

/**
 * The duck detector (#187): the level of every engine's bus, summed, onto a
 * control bus. The engine buses, never bus 0 (by the returns, bus 0 is the
 * mix). They are read after the inserts and before the strips' faders: an
 * engine that plays still ducks the reverb when it is muted or faded down or
 * sends nothing to it, and the returns' own sound never does. Fast up (10 ms), slow down
 * (250 ms): the reverb swells back in the gap after a note.
 */
export function duckDetectorDef(engineCount: number): string {
  const ins = Array.from({ length: engineCount }, (_, i) => `in${i}`)
  return `SynthDef("${DUCK_DETECTOR_DEF_NAME}", { |bus = 0, ${ins.map((name) => `${name} = 0`).join(', ')}|
  var sum = [${ins.join(', ')}].collect { |in| In.ar(in, 2) }.sum;
  Out.kr(bus, Amplitude.kr(sum[0].abs.max(sum[1].abs), 0.01, 0.25));
})`
}

/** The reverb def for `type`. GVerb's room and tail are per-node constants of size: never modulated (75.2). */
export function reverbDef(type: ReverbType, stereoOut = true): string {
  const name = reverbDefName(type)
  if (type === 'freeverb') {
    return `SynthDef("${name}", { |bus = 0, size = 0.6, damp = 0.5, levelDb = 0, on = 0, duck = 0, duckBus = 0|
  var in = In.ar(bus, 2);
  var wet = FreeVerb2.ar(in[0], in[1], 1, size.lag(0.05), damp.lag(0.05));
  ${DUCK}
  ${out(stereoOut, RETURN_METER_IDS.reverb)}
})`
  }
  // Mono in, stereo out; the room (10–200 m, from size) and its tail (1–6 s)
  // are fixed at spawn: a size change rebuilds the node, crossfaded.
  return `SynthDef("${name}", { |bus = 0, size = 0.6, damp = 0.5, levelDb = 0, on = 0, duck = 0, duckBus = 0|
  var in = Mix(In.ar(bus, 2)) * 0.5;
  var wet = GVerb.ar(in, 10 + (size * 190), 1 + (size * 5), damp.lag(0.05), 0.5, 15, 0, 1, 1, 300);
  ${DUCK}
  ${out(stereoOut, RETURN_METER_IDS.reverb)}
})`
}

/**
 * The delay: a stereo DelayC, its time lagged 100 ms so a tempo change
 * glides rather than zips, feedback through a low-pass, and ping-pong by
 * feeding the input to the left and crossing the feedback. Holds up to
 * `DELAY_MAX_SECONDS`. Feedback through LocalIn/LocalOut adds one control
 * block (≈ 1.3 ms at 48 kHz) to every repeat after the first.
 */
/**
 * The brake's envelope (#186). With the attack's curve of 3 the head's speed
 * goes from 5 % to 100 % of the tape's over the fall, so the echo ends at a
 * standstill: that fixes the distance at 0.317 × the time.
 */
const BRAKE_DOWN_SECONDS = 1.2
const BRAKE_BEHIND_SECONDS = 0.38
const BRAKE_UP_SECONDS = 0.4

export function delayDef(stereoOut = true): string {
  // Freeze (#185): the input is cut, the loop's gain goes to 1 and its damping
  // opens to the top of its range. The loop passes a soft clip then (linear
  // under half scale, so a held chord keeps its level; a tanh would take a
  // little off every pass), which holds a loop that was fed hot.
  // Brake (#186): while held the read head falls behind along an envelope
  // (${BRAKE_BEHIND_SECONDS} s in ${BRAKE_DOWN_SECONDS} s, slowly at first: the echo's pitch falls to a stop as
  // the head's speed reaches the tape's) while the echo fades out; the input
  // is still written. Released, the head comes back in ${BRAKE_UP_SECONDS} s (under an
  // octave up at its fastest) as the echo fades in. The envelope is bounded
  // and ends at exactly 0, however long the brake was held. A frozen loop
  // ignores the brake: slowing the head would write the slowed sound back
  // into a loop that never decays.
  // Both ride lags or envelopes, so neither clicks.
  return `SynthDef("${DELAY_DEF_NAME}", { |bus = 0, delayTime = 0.25, feedback = 0.4, pingPong = 0, dampHz = 6000, levelDb = 0, on = 0, freeze = 0, brake = 0|
  var in = In.ar(bus, 2);
  var fb = LocalIn.ar(2);
  var held = freeze.lag(0.05);
  var braking = brake * (1 - freeze);
  var stop = EnvGen.ar(Env.asr(${BRAKE_DOWN_SECONDS}, 1, ${BRAKE_UP_SECONDS}, [3, -3]), braking);
  var quiet = EnvGen.ar(Env.asr(${BRAKE_DOWN_SECONDS}, 1, ${BRAKE_UP_SECONDS}, [-2, 2]), braking);
  var behind = stop * ${BRAKE_BEHIND_SECONDS};
  var time = (delayTime.lag(0.1) + behind).clip(${DELAY_MIN_SECONDS}, ${DELAY_MAX_SECONDS});
  var pp = pingPong.lag(0.05);
  var feedIn = ((in * (1 - pp)) + ([Mix(in) * 0.5, 0] * pp)) * (1 - held);
  var crossed = (fb * (1 - pp)) + (fb.reverse * pp);
  var gain = feedback.lag(0.05).blend(1, held);
  var loop = crossed * gain;
  var wet = DelayC.ar(feedIn + (loop * (1 - held)) + (loop.softclip * held), ${DELAY_MAX_SECONDS}, time);
  wet = LPF.ar(wet, dampHz.lag(0.05).blend(${DELAY_RANGES.dampHz[1]}, held).min(SampleRate.ir * 0.45));
  LocalOut.ar(wet);
  wet = wet * (1 - quiet);
  ${out(stereoOut, RETURN_METER_IDS.delay)}
})`
}

/**
 * The drive return (#189): what the strips send it, pushed into a tanh and
 * then held by a compressor (4:1 over −18 dB, fast), so a hot send thickens
 * the mix in parallel instead of jumping out of it. Core UGens only.
 */
export function driveDef(stereoOut = true): string {
  return String.raw`SynthDef("${DRIVE_DEF_NAME}", { |bus = 0, driveDb = 18, levelDb = 0, on = 0|
  var in = In.ar(bus, 2);
  var wet = (in * driveDb.lag(0.05).dbamp).tanh;
  wet = Compander.ar(wet, wet.abs.reduce(\max), -18.dbamp, 1, 1 / 4, 0.005, 0.1);
  ${out(stereoOut, RETURN_METER_IDS.drive)}
})`
}
