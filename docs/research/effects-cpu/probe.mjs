// Throwaway CPU probe for issue #85 (map #83): what each insert, return and
// modulator costs scsynth. Research only; never merged to main.
//
// Run from the repo root after `npm run build:libs`:
//   node docs/research/effects-cpu/probe.mjs
//
// Boots ONE scsynth through the repo's own ScSession (never Server.boot), pinned to
// BlackHole 16ch like the integration setup, in hermetic temp dirs. Every probe def
// reads a private audio bus (300, stereo) fed by one quiet PinkNoise source, writes to a
// private sink bus (310) that is never a hardware output, and reads scsynth's
// /status.reply through the session's status event. Results go to results.json beside
// this file.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listAudioOutputs } from '../../../packages/sc-core/dist/audio/devices.js'
import { ScSession } from '../../../packages/sc-core/dist/index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEVICE = 'BlackHole 16ch'
const IN_BUS = 300 // private audio bus (stereo 300-301), fed by the source
const OUT_BUS = 310 // private sink (stereo), never a hardware output
const KR_BUS = 600 // private control bus for the LFO / envelope follower
const SAMPLES = 6 // scsynth polls /status every 500 ms: 6 polls ~ 3 s
const SETTLE_POLLS = 1 // the first poll after /s_new is the instantiation spike; dropped from steady state

// ---- probe SynthDefs (core UGens only, per CLAUDE.md) --------------------------------
// Every audio def: In.ar(inBus, 2) -> effect -> Out.ar(outBus, stereo).
const audioDef = (name, body) => ({
  name,
  kind: 'audio',
  code: `SynthDef(\\${name}, { |inBus = ${IN_BUS}, outBus = ${OUT_BUS}|
    var sig = In.ar(inBus, 2);
    var out;
    ${body}
    Out.ar(outBus, out);
  }).add`,
})

const DEFS = {
  drive: audioDef('probe_drive', 'out = (sig * 6).tanh * 0.5;'),
  eq3: audioDef(
    'probe_eq3',
    `out = BLowShelf.ar(sig, 120, 1, 4);
     out = MidEQ.ar(out, 1000, 1, -3);
     out = BHiShelf.ar(out, 6000, 1, 3);`,
  ),
  compressor: audioDef('probe_comp', 'out = Compander.ar(sig, sig, 0.2, 1, 0.3, 0.01, 0.1);'),
  chorus: audioDef(
    'probe_chorus',
    `var mod = SinOsc.kr([0.4, 0.45], [0, pi], 0.003, 0.012);
     out = (sig + DelayC.ar(sig, 0.05, mod)) * 0.5;`,
  ),
  bitcrusher: audioDef(
    'probe_crush',
    'out = Latch.ar(sig, Impulse.ar(8000)).round(0.0078125);',
  ),
  phaser: audioDef(
    'probe_phaser',
    `var mod = SinOsc.kr(0.3, [0, pi], 0.002, 0.004);
     out = sig;
     4.do { out = AllpassC.ar(out, 0.02, mod, 0) };
     out = (sig + out) * 0.5;`,
  ),
  autofilter: audioDef(
    'probe_autofilt',
    'out = RLPF.ar(sig, LinExp.kr(LFSaw.kr(0.5, 0, 0.5, 0.5), 0, 1, 200, 4000), 0.3);',
  ),
  tape: audioDef(
    'probe_tape',
    `var wow = DelayL.ar(sig, 0.05, SinOsc.kr(0.6, 0, 0.0008, 0.0015));
     out = LPF.ar((wow * 2).tanh, 9000) * 0.6;`,
  ),
  gate: audioDef('probe_gate', 'out = Compander.ar(sig, sig, 0.05, 2, 1, 0.005, 0.1);'),
  freeverb: audioDef('probe_freeverb', 'out = FreeVerb2.ar(sig[0], sig[1], 0.3, 0.8, 0.5);'),
  gverb: audioDef(
    'probe_gverb',
    'out = GVerb.ar(sig.sum * 0.5, 30, 3, 0.5, 0.5, 15, 0, 0.7, 0.5, 300);',
  ),
  pingpong: audioDef(
    'probe_pingpong',
    `var fb, l, r;
     fb = LocalIn.ar(2);
     l = DelayC.ar(sig[0] + (fb[1] * 0.4), 1, 0.3);
     r = DelayC.ar(sig[1] + (fb[0] * 0.4), 1, 0.3);
     LocalOut.ar([l, r]);
     out = [l, r];`,
  ),
  lfo: {
    name: 'probe_lfo',
    kind: 'kr',
    code: `SynthDef(\\probe_lfo, { Out.kr(${KR_BUS}, SinOsc.kr(0.5, 0, 0.5, 0.5)) }).add`,
  },
  envfollow: {
    name: 'probe_env',
    kind: 'env',
    code: `SynthDef(\\probe_env, { |inBus = ${IN_BUS}|
      Out.kr(${KR_BUS + 1}, Amplitude.kr(In.ar(inBus, 2), 0.01, 0.1));
    }).add`,
  },
}

const SOURCE = {
  name: 'probe_src',
  code: `SynthDef(\\probe_src, { Out.ar(${IN_BUS}, PinkNoise.ar(0.01 ! 2)) }).add`,
}

// ---- helpers ---------------------------------------------------------------------------
const log = (...a) => console.error('[effects-cpu]', ...a)

/** Resolve after `n` /status events (reply-driven: one per scsynth poll). */
function collect(session, n) {
  return new Promise((resolve) => {
    const got = []
    const onStatus = (s) => {
      got.push(s)
      if (got.length === n) {
        session.off('status', onStatus)
        resolve(got)
      }
    }
    session.on('status', onStatus)
  })
}

async function evalOk(session, code) {
  const r = await session.eval(code, 30_000)
  if (!r.ok) throw new Error(`sclang eval failed: ${r.error}\n${code}`)
  return r.result
}

async function installDef(session, def) {
  const bytes = await evalOk(session, `${def.code}.asBytes.size`)
  return Number(bytes)
}

/** Spawn n instances of a def (inputs and output wired as the probe needs). */
async function spawn(session, def, n) {
  const args =
    def.kind === 'audio'
      ? `[\\inBus, ${IN_BUS}, \\outBus, ${OUT_BUS}]`
      : def.kind === 'env'
        ? `[\\inBus, ${IN_BUS}]`
        : '[]'
  await evalOk(
    session,
    `~usynInst = Array.fill(${n}, { Synth(\\${def.name}, ${args}) }); ~usynInst.size`,
  )
}

async function freeInstances(session) {
  await evalOk(session, '~usynInst !? { ~usynInst.do(_.free) }; ~usynInst = nil; 1')
  await collect(session, 2) // let scsynth retire the nodes before the next probe
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length
const round2 = (x) => Math.round(x * 100) / 100

/** Steady-state measurement of the instances currently running. */
async function measureSteady(session) {
  const polls = await collect(session, SETTLE_POLLS + SAMPLES)
  const steady = polls.slice(SETTLE_POLLS)
  return {
    avg: round2(mean(steady.map((s) => s.avgCpu))),
    peak: round2(Math.max(...steady.map((s) => s.peakCpu))),
    sampleRate: steady.at(-1).actualSampleRate,
    nominalRate: steady.at(-1).sampleRate,
    synths: steady.at(-1).numSynths,
  }
}

// ---- main ------------------------------------------------------------------------------
async function main() {
  const outputs = await listAudioOutputs()
  if (!outputs.some((o) => o.name === DEVICE)) {
    throw new Error(`${DEVICE} is not installed (brew install blackhole-16ch); refusing to run`)
  }

  const dir = await mkdtemp(join(tmpdir(), 'usyn-effects-cpu-'))
  log('hermetic dir', dir)
  let session = null
  const results = {
    machine: null,
    device: DEVICE,
    sampleRate: null,
    blockSize: null,
    defs: {},
    baseline: null,
    gvernSpike: [],
    worst: null,
  }

  try {
    results.machine = (await import('node:child_process'))
      .execFileSync('sysctl', ['-n', 'machdep.cpu.brand_string'])
      .toString()
      .trim()

    session = await ScSession.create({
      outputDevice: DEVICE,
      runDir: join(dir, 'run'),
      audioDir: join(dir, 'audio'),
      stateDir: join(dir, 'state'),
      portLeaseDir: join(dir, 'leases'),
    })
    log('booted', session.state)

    results.blockSize = Number(await evalOk(session, 'Server.default.options.blockSize.asString'))
    const status0 = session.lastStatus() ?? (await collect(session, 1))[0]
    results.sampleRate = status0.actualSampleRate
    results.nominalSampleRate = status0.sampleRate
    log(`rate ${results.sampleRate} Hz, block ${results.blockSize}`)

    for (const def of [SOURCE, ...Object.values(DEFS)]) {
      await evalOk(session, def.code)
    }
    // A stable SC-side name per def so the worst-case spawn can reuse them.
    await evalOk(session, '~usynSrc = Synth(\\probe_src); 1')
    await collect(session, 2)

    // Baseline: the source alone.
    results.baseline = await measureSteady(session)
    log('baseline (source only)', results.baseline)

    for (const [key, def] of Object.entries(DEFS)) {
      const bytes = await installDef(session, def)
      const row = { defBytes: bytes, name: def.name }

      await spawn(session, def, 1)
      row.one = await measureSteady(session)
      await freeInstances(session)

      await spawn(session, def, 7)
      row.seven = await measureSteady(session)
      await freeInstances(session)

      results.defs[key] = row
      log(key, bytes, 'B', 'x1', row.one.avg, row.one.peak, 'x7', row.seven.avg, row.seven.peak)
    }

    // GVerb instantiation spike: the first poll after an /s_new, with the poll before it
    // as the reset point (scsynth's peak is since the last /status).
    for (const n of [1, 7]) {
      for (let trial = 0; trial < 3; trial++) {
        await collect(session, 1) // reset the peak window
        await spawn(session, DEFS.gverb, n)
        const [first] = await collect(session, 1)
        results.gvernSpike.push({ instances: n, trial, peakCpu: round2(first.peakCpu), avgCpu: round2(first.avgCpu) })
        await freeInstances(session)
      }
    }
    log('gverb spike', results.gvernSpike)

    // Worst case: 7 strips x 4 inserts of the four heaviest insert defs measured at x7,
    // plus 2 returns (GVerb, ping-pong delay) and a master EQ + Compander.
    const insertKeys = ['drive', 'eq3', 'compressor', 'chorus', 'bitcrusher', 'phaser', 'autofilter', 'tape', 'gate']
    const heaviest = insertKeys
      .map((k) => ({ k, avg: results.defs[k].seven.avg }))
      .sort((a, b) => b.avg - a.avg)
      .slice(0, 4)
      .map((x) => x.k)
    log('worst-case inserts', heaviest)

    const worstSpawns = []
    for (const k of heaviest) worstSpawns.push({ def: DEFS[k], n: 7 })
    worstSpawns.push({ def: DEFS.gverb, n: 1 })
    worstSpawns.push({ def: DEFS.pingpong, n: 1 })
    worstSpawns.push({ def: DEFS.eq3, n: 1 })
    worstSpawns.push({ def: DEFS.compressor, n: 1 })

    // Spawn every group, keeping the handles so they all free together.
    await evalOk(session, '~usynWorst = List.new; 1')
    for (const { def, n } of worstSpawns) {
      const args =
        def.kind === 'audio'
          ? `[\\inBus, ${IN_BUS}, \\outBus, ${OUT_BUS}]`
          : '[]'
      await evalOk(
        session,
        `~usynWorst.addAll(Array.fill(${n}, { Synth(\\${def.name}, ${args}) })); 1`,
      )
    }
    const worstStats = await measureSteady(session)
    results.worst = {
      heaviestInserts: heaviest,
      instances: 1 + worstSpawns.reduce((a, w) => a + w.n, 0),
      ...worstStats,
    }
    log('worst case', results.worst)
    await evalOk(session, '~usynWorst !? { ~usynWorst.do(_.free) }; ~usynWorst = nil; 1')
    await collect(session, 2)

    // Cleanup of the source and the release of the probe node.
    await evalOk(session, '~usynSrc.free; 1')
  } finally {
    if (session) await session.dispose()
    await writeFile(join(HERE, 'results.json'), `${JSON.stringify(results, null, 2)}\n`)
    await rm(dir, { recursive: true, force: true })
    log('disposed; results in', join(HERE, 'results.json'))
  }
}

main().catch((err) => {
  console.error('[effects-cpu] failed:', err)
  process.exitCode = 1
})
