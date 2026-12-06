import {
  BENCH_MODULES,
  type BenchModuleSpec,
  MODULATOR_TYPES,
  type ModulatorType,
  type ModuleType,
  PROCESSOR_TYPES,
  type ProcessorType,
} from './modules.js'

/**
 * The Bench's SynthDefs (map #231), core UGens only.
 *
 * A processor reads the Bench's stereo bus and replaces it: node order in the
 * Bench's group is the chain. Its body returns the whole signal it passes on
 * (a source adds to `in`, an effect blends by its own `mix`); the wrapper
 * clips every param to its range, lags it by `morph` (how a snapshot recall
 * glides) and fades `bypass` over 20 ms.
 *
 * A modulator def is one connection: it adds its motion, scaled by `depth` of
 * the target's `span`, onto the target param's control bus, right after the
 * `usyn-bench-base` node that wrote the param's own value there. Each
 * connection is a node of its own, so each destination moves on its own.
 */

export const BENCH_DEF_PREFIX = 'usyn-bench-'
export const BENCH_BASE_DEF = `${BENCH_DEF_PREFIX}base`
export const BENCH_OUT_DEF = `${BENCH_DEF_PREFIX}out`
/** A param's lag when nothing morphs: long enough that a knob never steps. */
export const DEFAULT_MORPH_SECONDS = 0.05
/** The visualizer's buffer: peak left, peak right, RMS left, RMS right. */
export const LEVELS_FRAMES = 4
/** The time processor's longest tap, seconds (its delay lines are this long). */
const TIME_MAX_SECONDS = 4

export function benchDefName(type: ModuleType): string {
  return `${BENCH_DEF_PREFIX}${type}`
}

const PROCESSOR_BODIES: Readonly<Record<ProcessorType, string>> = {
  gen: `var n = 8;
var voices = Mix.fill(n, { |i|
  var f = (freq * (ratio ** i)).min(18000);
  var osc = SelectX.ar(shape * 2, [SinOsc.ar(f), LFTri.ar(f), Pulse.ar(f, 0.5)]);
  Pan2.ar(osc * (count - i).clip(0, 1), ((i / (n - 1)) * 2 - 1) * spread)
});
var tone = voices / count.max(1).sqrt;
in + (((tone * (1 - noise)) + (PinkNoise.ar([1, 1]) * noise)) * level)`,
  play: `var frames = BufFrames.kr(buf).max(2);
var stretch = (length * frames).max(64);
var phase = Phasor.ar(0, BufRateScale.kr(buf) * rate, 0, stretch);
var sig = BufRd.ar(1, buf, (start * frames) + phase, 1, 4);
in + (sig.dup * level)`,
  band: `var freqs = Array.fill(4, { |i| (freq * (spacing ** i)).clip(30, 16000) });
var pass = Mix(freqs.collect { |f| BPF.ar(in, f, width) }) * width.reciprocal.sqrt.min(4);
var cut = freqs.inject(in, { |sig, f| BRF.ar(sig, f, width) });
((pass * (1 - reject)) + (cut * reject)) * gain`,
  pitch: `var fb = LocalIn.ar(2) * feedback;
var wet = PitchShift.ar(in + fb, 0.2, shift.midiratio, detune, scatter * 0.2);
LocalOut.ar(LeakDC.ar(wet).tanh);
(in * (1 - mix)) + (wet * mix)`,
  time: `var fb = LocalIn.ar(2);
var src = in + (fb * feedback);
var taps = Mix.fill(4, { |i| DelayC.ar(src, ${TIME_MAX_SECONDS + 0.1}, (time * (spacing ** i)).clip(0.002, ${TIME_MAX_SECONDS})) });
var wet = LPF.ar(taps, damp) * 0.5;
LocalOut.ar(LeakDC.ar(wet * 0.5).tanh);
(in * (1 - mix)) + (wet * mix)`,
  gain: `var far = LPF.ar(in, distance.linexp(0, 1, 18000, 900));
var late = DelayC.ar(far, 0.1, distance * 0.06);
var room = FreeVerb2.ar(late[0], late[1], 1, 0.85, 0.4);
((late * (1 - (distance * 0.7))) + (room * distance * 0.04)) * level`,
  viz: `var peak = A2K.kr(Amplitude.ar(in, 0.001, 0.3));
var rms = A2K.kr((RunningSum.ar(in.squared, 4800) / 4800).sqrt);
(peak ++ rms).do { |value, i| BufWr.kr(value, buf, i, 0) };
in`,
  comb: `var wet = Mix.fill(4, { |i|
  var f = (pitch.midicps * (ratio ** i)).clip(20, 10000);
  CombL.ar(in, 0.05, f.reciprocal, decay)
}) * 0.25;
(in * (1 - mix)) + (LPF.ar(LeakDC.ar(wet), damp) * mix)`,
}

/** Each returns its motion: bipolar −1..1 for the wanderer, 0..1 for the other two. */
const MODULATOR_BODIES: Readonly<Record<ModulatorType, { signal: string; bipolar: boolean }>> = {
  agitate: {
    bipolar: true,
    signal: `LinXFade2.kr(LFNoise0.kr(rate), LFNoise2.kr(rate).clip(-1, 1), (ease * 2) - 1) * amount`,
  },
  lever: { bipolar: false, signal: `value.lag(smooth)` },
  peak: {
    bipolar: false,
    signal: `EnvGen.kr(Env.perc(attack, decay), CoinGate.kr(chance, (Impulse.kr(rate) * (rate > 0)) + t_trig)) * amount`,
  },
}

function controls(spec: BenchModuleSpec, own: readonly string[]): string {
  return [...own, ...spec.params.map((param) => `${param.id} = ${param.default}`)].join(', ')
}

function processorDef(type: ProcessorType): string {
  const spec = BENCH_MODULES[type]
  const own = ['bus = 0', 'bypass = 0', `morph = ${DEFAULT_MORPH_SECONDS}`]
  if (spec.buffer) own.push('buf = 0')
  const shaped = spec.params
    .map((param) => `${param.id} = ${param.id}.clip(${param.min}, ${param.max}).lag(glide);`)
    .join('\n')
  return `SynthDef("${benchDefName(type)}", { |${controls(spec, own)}|
var in = In.ar(bus, 2);
var on = (1 - bypass).lag(0.02);
var glide = morph.max(0);
var sig;
${shaped}
sig = {
${PROCESSOR_BODIES[type]}
}.value;
ReplaceOut.ar(bus, (in * (1 - on)) + (sig * on));
})`
}

function modulatorDef(type: ModulatorType): string {
  const spec = BENCH_MODULES[type]
  const own = ['bus = 0', 'depth = 1', 'span = 1']
  if (type === 'peak') own.push('t_trig = 0')
  const shaped = spec.params
    .map((param) => `${param.id} = ${param.id}.clip(${param.min}, ${param.max});`)
    .join('\n')
  const { signal, bipolar } = MODULATOR_BODIES[type]
  return `SynthDef("${benchDefName(type)}", { |${controls(spec, own)}|
var motion;
${shaped}
motion = ${signal};
Out.kr(bus, motion * depth.lag(0.02) * span${bipolar ? ' * 0.5' : ''});
})`
}

export interface BenchSynthDefSource {
  readonly name: string
  readonly code: string
}

/** Every Bench def; the output def sums to mono when the boot has one output channel. */
export function benchSynthDefs(numOut = 2): BenchSynthDefSource[] {
  const out = numOut >= 2 ? 'sig' : 'Mix(sig)'
  return [
    ...PROCESSOR_TYPES.map((type) => ({ name: benchDefName(type), code: processorDef(type) })),
    ...MODULATOR_TYPES.map((type) => ({ name: benchDefName(type), code: modulatorDef(type) })),
    {
      name: BENCH_BASE_DEF,
      code: `SynthDef("${BENCH_BASE_DEF}", { |bus = 0, value = 0|
ReplaceOut.kr(bus, value);
})`,
    },
    {
      name: BENCH_OUT_DEF,
      code: `SynthDef("${BENCH_OUT_DEF}", { |bus = 0, level = 1|
var sig = In.ar(bus, 2) * level.lag(0.05) * EnvGen.kr(Env.asr(0.02, 1, 0.02), 1);
Out.ar(0, ${out});
})`,
    },
  ]
}
