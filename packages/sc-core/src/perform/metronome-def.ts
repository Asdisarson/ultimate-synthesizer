import { MASTER_LATENCY_S } from '../engines/mix/limiter.js'

/**
 * The click's SynthDef (#133): one short one-shot per beat, scheduled as a
 * timetagged bundle like a step (perform/metronome.ts, the rack's click player).
 *
 * Where it sits matters more than what it is: it is added to CLICK_GROUP, the
 * root tail's last group (server/layout.ts), after the master section and after
 * the group the recorder lives in, and adds itself to the hardware bus. So it
 * is heard at the output, bypasses the master's volume, EQ and limiter (it is
 * audible whatever the mix does), and is never in a recording, which reads bus
 * 0 earlier in the same block. It sounds on the first two output channels only
 * (one, on a one-channel boot).
 *
 * Core UGens only, `OffsetOut.ar` like every def (the bundle's timetag is
 * sample-exact), `doneAction: 2` so it frees itself: its node id is never
 * reused. `amp` is clipped to 0.5 here whatever Node sends (a click is a
 * tick, not a signal that may clip the hardware on top of the mix). It is
 * delayed by the master limiter's lookahead (`MASTER_LATENCY_S`) so it sits on
 * the notes it belongs to, which come out of the master that late.
 */
export const CLICK_DEF = 'usyn-click'

export interface ClickSynthDefSource {
  readonly name: string
  readonly code: string
}

export function metronomeSynthDefs(numOut = 2): ClickSynthDefSource[] {
  const out = numOut >= 2 ? '[sig, sig]' : 'sig'
  return [
    {
      name: CLICK_DEF,
      code: `SynthDef("${CLICK_DEF}", { |out = 0, freq = 1000, amp = 0.25|
var env = EnvGen.ar(Env.perc(0.0005, 0.035, 1, -5));
var sig = SinOsc.ar(freq.clip(100, 8000)) * env * amp.clip(0, 0.5);
// The master's limiter delays the mix by ${MASTER_LATENCY_S} s and the click bypasses it: delay it the same.
sig = DelayN.ar(sig, ${MASTER_LATENCY_S}, ${MASTER_LATENCY_S});
// Freed once the delayed click is over (the audible envelope is separate from this timer).
Line.kr(0, 1, ${MASTER_LATENCY_S + 0.05}, doneAction: 2);
OffsetOut.ar(out, ${out});
})`,
    },
  ]
}
