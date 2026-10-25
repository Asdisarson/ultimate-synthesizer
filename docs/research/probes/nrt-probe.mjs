// #44 non-realtime probe: renders OSC scores with `scsynth -N` to a WAV FILE (nothing is played;
// the voices' amp is 0.05 but it only goes to disk). NRT runs the same bundle scheduling loop as
// the realtime driver (SC_World.cpp NRT loop vs SC_CoreAudio.cpp Run: both set mSampleOffset from
// the timetag), so onset and control-timing results carry over; the realtime-only parts are in rt-probe.mjs.
//   A. Onset: Out.ar vs OffsetOut.ar, /s_new at timetags that fall at varied sample offsets.
//   B. /n_set freq at a timetag: plain SinOsc freq vs Lag.kr(freq, 0.2); second set mid-glide.
// usage: node nrt-probe.mjs
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLUGINS, SCSYNTH, bundle, defNrt, msg, scgf } from './osc-lib.mjs'

const SR = 48000
const dir = join(tmpdir(), `p44-nrt-${process.pid}`) // our own dir, removed at the end
mkdirSync(dir, { recursive: true })
const tt = (sec) => BigInt(Math.round(sec * 2 ** 32)) // NRT score time: seconds in 32.32, from 0

function render(name, elements) {
  const cmd = join(dir, `${name}.osc`)
  const wav = join(dir, `${name}.wav`)
  const parts = []
  for (const b of elements) {
    const l = Buffer.alloc(4)
    l.writeInt32BE(b.length)
    parts.push(l, b)
  }
  writeFileSync(cmd, Buffer.concat(parts))
  const r = spawnSync(SCSYNTH, ['-N', cmd, '_', wav, String(SR), 'WAV', 'float', '-o', '1', '-i', '0', '-D', '0', '-U', PLUGINS, '-R', '0'], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`scsynth -N failed: ${r.stdout}${r.stderr}`)
  const buf = readFileSync(wav)
  let p = 12
  while (p < buf.length) {
    const id = buf.toString('latin1', p, p + 4)
    const size = buf.readUInt32LE(p + 4)
    if (id === 'data') {
      const n = size / 4
      const x = new Float32Array(n)
      for (let i = 0; i < n; i++) x[i] = buf.readFloatLE(p + 8 + i * 4)
      return x
    }
    p += 8 + size + (size & 1)
  }
  throw new Error('no data chunk')
}

const out = {}
const defs = scgf(defNrt('nOut'), defNrt('nOff', { offset: true }), defNrt('nLag', { lag: 0.2 }))
const load = bundle(0n, msg('/d_recv', defs))

// ---- A. onset quantization
const notes = 10
const onsetFor = (def) => {
  const els = [load]
  const ideal = []
  for (let k = 0; k < notes; k++) {
    // 0.2 s apart; each start shifted by k*7 samples so offsets within a 64-sample block vary
    const sample = Math.round(0.2 * SR) * (k + 1) + k * 7
    ideal.push(sample)
    els.push(bundle(tt(sample / SR), msg('/s_new', def, 100 + k, 0, 0)))
    els.push(bundle(tt((sample + 0.05 * SR) / SR), msg('/n_free', 100 + k)))
  }
  const x = render(`onset-${def}`, els)
  return ideal.map((s) => {
    let i = Math.max(0, s - 200)
    while (i < s + 2000 && Math.abs(x[i]) < 1e-7) i++
    return { idealSample: s, idealMod64: s % 64, firstNonzero: i, delta: i - s, onsetMod64: (i - 1) % 64 }
  })
}
out.onsetOut = onsetFor('nOut')
out.onsetOffsetOut = onsetFor('nOff')
out.onsetSummary = {
  Out_delta_samples: out.onsetOut.map((r) => r.delta),
  OffsetOut_delta_samples: out.onsetOffsetOut.map((r) => r.delta),
  note: 'delta = first nonzero sample - ideal start sample (SinOsc starts at sin(0)=0, so a delta of +1 is an exact start)',
}

// ---- B. /n_set freq timing, plain vs Lag
function instFreq(x, from, to) {
  // rising zero crossings -> [(timeSec, Hz)]
  const pts = []
  let prev = null
  for (let i = Math.max(1, Math.floor(from * SR)); i < Math.min(x.length, Math.floor(to * SR)); i++) {
    if (x[i - 1] < 0 && x[i] >= 0) {
      const t = (i - 1 + -x[i - 1] / (x[i] - x[i - 1])) / SR
      if (prev !== null) pts.push([t, 1 / (t - prev)])
      prev = t
    }
  }
  return pts
}
const els = [
  load,
  // plain voice: 440 Hz from 0.1; freq -> 880 at exactly 0.5 s; freed at 0.9
  bundle(tt(0.1), msg('/s_new', 'nOut', 200, 0, 0)),
  bundle(tt(0.5), msg('/n_set', 200, 'freq', 880)),
  bundle(tt(0.9), msg('/n_free', 200)),
  // lag voice: 440 Hz from 1.1; ->880 at 1.5; ->660 at 1.7 (mid-glide); freed at 2.4
  bundle(tt(1.1), msg('/s_new', 'nLag', 201, 0, 0)),
  bundle(tt(1.5), msg('/n_set', 201, 'freq', 880)),
  bundle(tt(1.7), msg('/n_set', 201, 'freq', 660)),
  bundle(tt(2.4), msg('/n_free', 201)),
]
const x = render('freq', els)
const plain = instFreq(x, 0.1, 0.9)
const firstHigh = plain.find(([, f]) => f > 660)
const lastLow = [...plain].reverse().find(([, f]) => f < 550)
const lag = instFreq(x, 1.1, 2.4)
const at = (t) => {
  const p = lag.find(([tt2]) => tt2 >= t)
  return p ? +p[1].toFixed(1) : null
}
out.nSetPlain = {
  setAt_s: 0.5,
  lastCycleAtOldFreq_s: lastLow && +lastLow[0].toFixed(5),
  firstCycleAtNewFreq_s: firstHigh && +firstHigh[0].toFixed(5),
  note: 'cycle timestamps are the END of a cycle; the set lands within the 64-sample block (1.33 ms at 48 kHz) at/after 0.5 s',
}
out.nSetLag = {
  freqAfterFirstSet_Hz: Object.fromEntries([1.5, 1.505, 1.52, 1.55, 1.6, 1.65, 1.69].map((t) => [t, at(t)])),
  freqAfterSecondSetAt1_7_Hz: Object.fromEntries([1.7, 1.705, 1.72, 1.75, 1.8, 1.9, 2.0, 2.2].map((t) => [t, at(t)])),
  note: 'Lag.kr(freq, 0.2): the glide begins at the set time and runs from the CURRENT lagged value (continuity), also when interrupted mid-glide',
}
rmSync(dir, { recursive: true, force: true })
console.log(JSON.stringify(out, null, 2))
