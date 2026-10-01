// Fact 6: tuning error of a LocalIn/DelayC waveguide whose delay is 1/f − ControlDur.ir, at
// 110 / 220 / 440 Hz — recorded through the real session path (master → recorder → WAV) and
// analyzed with sub-sample estimators (f0.mjs). AUDIBLE but quiet: output is clip2(0.1), each
// case sounds ≈1.5 s. Excitation = short LPF'd noise bursts retriggered at 4 Hz; between bursts
// the loop rings on its own, so its period is the loop's period.
//   A  (spec-literal)  y = exc + g·DelayC(LocalIn)            g = 0.998, no loss filter
//   B  (OPTIONAL)      same + OnePole(coef 0.5) loss filter in the loop (predicted flat shown)
//   C  (OPTIONAL)      design-literal sign: y = tanh(exc − 0.9·DelayC(LocalIn)), no loss filter
//   REF                SinOsc at the target through the same path (estimator validation)

import { readFile } from 'node:fs/promises'
import { acfPeriod, cents, fftPeak, mono } from './f0.mjs'
import { decodeWav, run, sleep } from './harness.mjs'

const FREQS = [110, 220, 440]

await run('waveguide', async (h) => {
  const blockSize = Number((await h.evalOk('s.options.blockSize')).result)
  const controlDur = Number((await h.evalOk('s.options.blockSize / s.sampleRate')).result)
  await h.evalOk(`
SynthDef(\\probeWg, { |freq = 220, g = 0.998, sign = 1, coef = 0, useTanh = 0, excAmp = 0.5, outAmp = 0.05|
  var trig = Impulse.kr(4);
  var exc = LPF.ar(WhiteNoise.ar, 4000) * EnvGen.ar(Env.perc(0.0005, 0.003), trig) * excAmp;
  var fb = LocalIn.ar(1);
  var bore = DelayC.ar(fb, 0.05, freq.reciprocal - ControlDur.ir);
  var y;
  bore = OnePole.ar(bore, coef);
  y = exc + (bore * g * sign);
  y = Select.ar(useTanh, [y, y.tanh]);
  LocalOut.ar(y);
  Out.ar(0, (LeakDC.ar(y) * outAmp).clip2(0.1) ! 2);
}).add;
SynthDef(\\probeRef, { |freq = 440, amp = 0.05| Out.ar(0, SinOsc.ar(freq, 0, amp) ! 2) }).add;
nil`)
  await h.sync()

  let node = 40_000
  async function measure(label, def, params, target, expectHz) {
    const id = node++
    const args = [def, id, 0, 1]
    for (const [k, v] of Object.entries(params)) args.push(k, { type: 'f', value: v })
    h.toServer('/s_new', args)
    await sleep(400)
    const rec = await h.session.record({ seconds: 1.0, name: `wg-${id}` })
    h.toServer('/n_free', [id])
    await sleep(150)
    const buf = await readFile(rec.path)
    const wav = decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
    const x = mono(wav.samples, wav.channels)
    const acf = acfPeriod(x, wav.sampleRate, expectHz)
    const fft = fftPeak(x, wav.sampleRate, 0.4 * expectHz, 1.3 * expectHz)
    // stability: estimate each half separately
    const half = Math.floor(x.length / 2)
    const a1 = acfPeriod(x.subarray(0, half), wav.sampleRate, expectHz)
    const a2 = acfPeriod(x.subarray(half), wav.sampleRate, expectHz)
    return {
      label,
      target,
      params,
      peak: +rec.analysis.peak.toFixed(4),
      rmsDb: +rec.analysis.rmsDb.toFixed(1),
      repoAnalyzerF0: rec.analysis.f0Hz,
      acfHz: +acf.posPeakHz.toFixed(4),
      acfPosR: +acf.posPeakR.toFixed(3),
      acfNegLag: +acf.negPeakLag.toFixed(3),
      acfNegR: +acf.negPeakR.toFixed(3),
      fftF1: +fft.f1.toFixed(4),
      fftF2overF1: +(fft.f2 / fft.f1).toFixed(5),
      fftF3overF1: +(fft.f3 / fft.f1).toFixed(5),
      centsAcf: +cents(acf.posPeakHz, target).toFixed(2),
      centsFft: +cents(fft.f1, target).toFixed(2),
      centsHalves: [
        +cents(a1.posPeakHz, target).toFixed(2),
        +cents(a2.posPeakHz, target).toFixed(2),
      ],
      periodSamples: +acf.posPeakLag.toFixed(3),
      expectedPeriodSamples: +(h.sampleRate / target).toFixed(3),
    }
  }

  const rows = []
  for (const f of [440, 110])
    rows.push(await measure('REF SinOsc', 'probeRef', { freq: f, amp: 0.05 }, f, f))
  for (const f of FREQS)
    rows.push(await measure('A spec-literal loop', 'probeWg', { freq: f }, f, f))
  for (const f of FREQS)
    rows.push(await measure('B OPTIONAL +OnePole(0.5)', 'probeWg', { freq: f, coef: 0.5 }, f, f))
  // C: sign-inverted loop → expect the pitch an octave DOWN (target reported as f/2)
  for (const f of FREQS)
    rows.push(
      await measure(
        'C OPTIONAL inverted −0.9 + tanh',
        'probeWg',
        { freq: f, g: 0.9, sign: -1, useTanh: 1, excAmp: 0.3, outAmp: 0.1 },
        f / 2,
        f / 2,
      ),
    )

  // Predicted flat for B: loop phase delay = SR/f + τ_OnePole(ω), τ = atan(c·sinω / (1 − c·cosω)) / ω
  const sr = h.sampleRate
  for (const r of rows.filter((x) => x.label.startsWith('B'))) {
    const c = 0.5
    let fr = r.target
    for (let i = 0; i < 20; i++) {
      const w = (2 * Math.PI * fr) / sr
      const tau = Math.atan((c * Math.sin(w)) / (1 - c * Math.cos(w))) / w
      fr = sr / (sr / r.target + tau)
    }
    r.predictedHz = +fr.toFixed(4)
    r.predictedCents = +cents(fr, r.target).toFixed(2)
  }

  const out = { sampleRate: sr, blockSize, controlDur, rows }
  await h.writeLog('06-waveguide-tuning.json', out)
  console.log({ sampleRate: sr, blockSize, controlDur })
  for (const r of rows) {
    console.log(
      `${r.label.padEnd(32)} target ${String(r.target).padEnd(5)} acf ${r.acfHz} Hz (${r.centsAcf}¢, halves ${r.centsHalves.join('/')}) fft ${r.fftF1} Hz (${r.centsFft}¢) repo ${r.repoAnalyzerF0?.toFixed?.(2)} peak ${r.peak} r+ ${r.acfPosR} r- ${r.acfNegR}${r.predictedCents !== undefined ? ` predicted ${r.predictedCents}¢` : ''} h2/h1 ${r.fftF2overF1}`,
    )
  }
})
