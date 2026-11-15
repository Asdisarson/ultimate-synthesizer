// Throwaway probe for issue #124 (map #120, the step sequencer): what scsynth does
// with a step's notes and locks. Research only; never merged to main.
//
// Run from the repo root after `npm run build:libs`:
//   node docs/research/sequencer-measure/probe.mjs [results.json]
//
// Boots ONE scsynth through the repo's own ScSession, pinned to BlackHole 16ch, in
// hermetic temp dirs, and plays quietly (velocity 12). Three parts:
//   1. order   — a timed /n_set for a voice against that voice's /s_new: same bundle,
//                two datagrams with equal timetags in either arrival order, and a set
//                timetagged 1 ms later but sent first. Read back by /s_get; /fail counted.
//   2. density — the densest pattern the map allows (seven tracks, thirty-second notes,
//                eight notes and eight locks per step) through the real rack's
//                scheduleNoteOn / scheduleNoteOff, counting datagrams queued ahead.
//   3. cpu     — scsynth's /status with a four-note chord held on all seven engines.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ENGINE_IDS } from '../../../packages/sc-core/dist/engines/catalog.js'
import {
  EngineRack,
  LOOKAHEAD_MS,
  listAudioOutputs,
  nSetMessage,
  ntpTimetag,
  ntpToUnixMs,
  OscUdpPort,
  ScServer,
  ScSession,
  sNewMessage,
  wallClockMs,
} from '../../../packages/sc-core/dist/index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = process.argv[2] ?? join(HERE, 'results.json')
const DEVICE = 'BlackHole 16ch'
const VELOCITY = 12
const log = (...a) => console.error('[seq-measure]', ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
const round2 = (x) => Math.round(x * 100) / 100

function statusPolls(session, count) {
  return new Promise((resolve) => {
    const polls = []
    const onStatus = (s) => {
      polls.push(s)
      if (polls.length < count) return
      session.off('status', onStatus)
      resolve(polls)
    }
    session.on('status', onStatus)
  })
}

/** CPU over `count` polls after one settling poll. */
async function cpu(session, count = 6) {
  const polls = (await statusPolls(session, count + 1)).slice(1)
  return {
    avg: round2(mean(polls.map((s) => s.avgCpu))),
    peak: round2(Math.max(...polls.map((s) => s.peakCpu))),
    synths: Math.max(...polls.map((s) => s.numSynths)),
  }
}

// ---- part 1: a timed set against its voice's /s_new -----------------------------------
const PROBE_DEF = 'probe_lock'
const PROBE_BUS = 300 // a private audio bus; the def writes silence there

async function orderPart(session, probe, fails, goes) {
  const r = await session.eval(
    `SynthDef(\\${PROBE_DEF}, { |val = 0, gate = 1|
       var e = EnvGen.kr(Env.asr(0.001, 1, 0.001), gate, doneAction: 2);
       Out.ar(${PROBE_BUS}, DC.ar(0) * e * val);
     }).add; 1`,
    30_000,
  )
  if (!r.ok) throw new Error(`def install failed: ${r.error}`)
  await probe.sync()
  await sleep(300)
  await probe.sync()

  const TRIALS = 100
  const SPACING_MS = 5 // 200 trials a second
  const cases = {
    sameBundle: (id, at) => {
      probe.sendBundle(ntpTimetag(at), [
        sNewMessage(PROBE_DEF, id, 0, 0, { val: 1 }),
        nSetMessage(id, { val: 2 }),
      ])
    },
    newThenSet: (id, at) => {
      probe.sendBundle(ntpTimetag(at), [sNewMessage(PROBE_DEF, id, 0, 0, { val: 1 })])
      probe.sendBundle(ntpTimetag(at), [nSetMessage(id, { val: 2 })])
    },
    setThenNew: (id, at) => {
      probe.sendBundle(ntpTimetag(at), [nSetMessage(id, { val: 2 })])
      probe.sendBundle(ntpTimetag(at), [sNewMessage(PROBE_DEF, id, 0, 0, { val: 1 })])
    },
    laterSetSentFirst: (id, at) => {
      probe.sendBundle(ntpTimetag(at + 1), [nSetMessage(id, { val: 2 })])
      probe.sendBundle(ntpTimetag(at), [sNewMessage(PROBE_DEF, id, 0, 0, { val: 1 })])
    },
  }
  const out = {}
  let base = 500_000_000
  for (const [name, send] of Object.entries(cases)) {
    const ids = []
    const failsBefore = fails.length
    for (let i = 0; i < TRIALS; i++) {
      const id = base++
      ids.push(id)
      send(id, wallClockMs() + 40)
      await sleep(SPACING_MS)
    }
    await sleep(200)
    await probe.sync()
    let started = 0
    let setApplied = 0
    let unread = 0
    for (const id of ids) {
      if (goes.has(id)) started++
      try {
        const reply = await probe.request(
          { address: '/s_get', args: [id, 'val'] },
          '/n_set',
          1000,
          (m) => m.args[0]?.value === id,
        )
        if (reply.args[2]?.value === 2) setApplied++
      } catch {
        unread++
      }
    }
    const caseFails = fails.slice(failsBefore)
    probe.sendBundle(1n, ids.map((id) => nSetMessage(id, { gate: 0 })))
    await sleep(100)
    out[name] = {
      trials: TRIALS,
      started,
      setApplied,
      unread,
      fails: caseFails.length,
      failSample: caseFails[0] ?? null,
    }
    log('order', name, out[name])
  }
  return out
}

// ---- part 2: the densest pattern through the real rack ----------------------------------
async function densityPart(session, rack, probe, sent, fails, goes, bpm, seconds) {
  const stepMs = 60_000 / bpm / 8 // a thirty-second note
  const NOTES = 8
  const LOCKS = 8
  const params = rack.snapshot().params
  const lockParams = Object.fromEntries(
    ENGINE_IDS.map((engine) => [
      engine,
      Object.fromEntries(Object.entries(params[engine]).slice(0, LOCKS)),
    ]),
  )
  const sentBefore = sent.length
  const failsBefore = fails.length
  const spawned = []
  let refused = 0
  let errors = 0
  let firstError = null
  let lockDatagrams = 0
  let lateSchedules = 0
  const cpuRun = cpu(session, Math.max(2, Math.floor(seconds * 2) - 2))

  const start = wallClockMs() + 100
  const steps = Math.floor((seconds * 1000) / stepMs)
  let next = 0
  await new Promise((resolve) => {
    const tick = () => {
      const now = wallClockMs()
      while (next < steps && start + next * stepMs <= now + LOOKAHEAD_MS) {
        const at = start + next * stepMs
        if (at < now) lateSchedules++
        for (const engine of ENGINE_IDS) {
          const source = `probe-track-${engine}`
          const ids = []
          try {
            for (let n = 0; n < NOTES; n++) {
              const note = 48 + n + (next % 2) * 12
              const id = rack.scheduleNoteOn(engine, note, VELOCITY, source, at)
              if (id === null) refused++
              else ids.push(id)
              rack.scheduleNoteOff(engine, note, source, at + stepMs / 2)
            }
            if (ids.length > 0) {
              // The locks: one timed per-voice set each, in one bundle, after their /s_new.
              // Sent from the probe's own socket, so a /fail for a lock comes back here.
              const lockMessages = ids.map((id) => nSetMessage(id, lockParams[engine]))
              const n = probe.sendBundle(ntpTimetag(at), lockMessages)
              sent.push({ sentAt: wallClockMs(), timeMs: at, datagrams: n, messages: lockMessages.length })
              lockDatagrams += n
            }
          } catch (err) {
            errors++
            firstError ??= String(err?.message ?? err)
          }
          spawned.push(...ids)
        }
        next++
      }
      if (next >= steps) resolve()
      else setTimeout(tick, 5)
    }
    tick()
  })
  const cpuResult = await cpuRun
  await sleep(1500)
  await probe.sync()

  const mine = sent.slice(sentBefore)
  // Datagrams still queued in scsynth at each send: those whose time is after that send.
  let maxInFlight = 0
  let minLeadMs = Infinity
  for (let i = 0; i < mine.length; i++) {
    const now = mine[i].sentAt
    minLeadMs = Math.min(minLeadMs, mine[i].timeMs - now)
    let q = 0
    for (let j = Math.max(0, i - 4000); j <= i; j++) if (mine[j].timeMs > now) q += mine[j].datagrams
    maxInFlight = Math.max(maxInFlight, q)
  }
  const datagrams = mine.reduce((a, b) => a + b.datagrams, 0)
  const result = {
    bpm,
    stepMs: round2(stepMs),
    seconds,
    steps,
    notesAsked: steps * ENGINE_IDS.length * NOTES,
    spawned: spawned.length,
    refused,
    started: spawned.filter((id) => goes.has(id)).length,
    scheduleErrors: errors,
    firstError,
    lateSchedules,
    bundlesSent: mine.length,
    datagrams,
    datagramsPerSecond: round2(datagrams / seconds),
    splitBundles: mine.filter((b) => b.datagrams > 1).length,
    maxMessagesInBundle: Math.max(...mine.map((b) => b.messages)),
    lockDatagrams,
    maxInFlight,
    minLeadMs: round2(minLeadMs),
    lockFails: fails.length - failsBefore,
    failsSample: fails.slice(failsBefore)[0] ?? null,
    cpu: cpuResult,
  }
  log('density', result)
  return result
}

// ---- part 3: seven engines holding a chord ----------------------------------------------
async function cpuPart(session, rack) {
  const idle = await cpu(session)
  const at = wallClockMs() + 30
  const chord = [48, 55, 60, 64]
  let voices = 0
  for (const engine of ENGINE_IDS) {
    for (const note of chord) {
      if (rack.scheduleNoteOn(engine, note, VELOCITY, `probe-chord-${engine}`, at) !== null) voices++
    }
  }
  const held = await cpu(session)
  const off = wallClockMs() + 30
  for (const engine of ENGINE_IDS) {
    for (const note of chord) rack.scheduleNoteOff(engine, note, `probe-chord-${engine}`, off)
  }
  await sleep(1500)
  const result = { idle, held, voices }
  log('cpu', result)
  return result
}

async function main() {
  const outputs = await listAudioOutputs()
  if (!outputs.some((o) => o.name === DEVICE)) {
    throw new Error(`${DEVICE} is not installed (brew install blackhole-16ch); refusing to run`)
  }
  const dir = await mkdtemp(join(tmpdir(), 'usyn-seq-measure-'))
  let session = null
  let probe = null
  let probeSocket = null
  const rack = new EngineRack()
  const results = { device: DEVICE, lookaheadMs: LOOKAHEAD_MS, engines: ENGINE_IDS }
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

    // Every bundle the rack (or this probe) sends through the session, with its time.
    const sent = []
    const send = session.sendBundle.bind(session)
    session.sendBundle = (timetag, messages) => {
      const datagrams = send(timetag, messages)
      sent.push({
        sentAt: wallClockMs(),
        timeMs: timetag === 1n ? 0 : ntpToUnixMs(timetag),
        datagrams,
        messages: messages.length,
      })
      return datagrams
    }

    const fails = []
    const goes = new Set()
    session.on('nodeGo', (id) => goes.add(id))
    probeSocket = new OscUdpPort()
    await probeSocket.open()
    probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
    probeSocket.on('message', (packet) => {
      if (packet?.address === '/fail') {
        fails.push({ to: 'probe', args: packet.args.map((a) => a.value) })
      }
    })
    await probe.notify()
    probe.on('nodeGo', (id) => goes.add(id))

    rack.attach(session)
    const deadline = performance.now() + 30_000
    while (Object.keys(rack.snapshot().unavailable).length > 0) {
      if (performance.now() > deadline) {
        throw new Error(`engines never ready: ${JSON.stringify(rack.snapshot().unavailable)}`)
      }
      await sleep(100)
    }
    const status = session.lastStatus() ?? (await statusPolls(session, 1))[0]
    results.sampleRate = status.actualSampleRate
    log('rack ready at', results.sampleRate)

    results.order = await orderPart(session, probe, fails, goes)
    results.cpu = await cpuPart(session, rack)
    results.density = []
    for (const bpm of [120, 240]) {
      results.density.push(await densityPart(session, rack, probe, sent, fails, goes, bpm, 6))
      await sleep(2000)
    }
    results.finalSynths = (await statusPolls(session, 1))[0].numSynths
  } finally {
    await writeFile(OUT, `${JSON.stringify(results, null, 2)}\n`)
    rack.dispose()
    if (probe) probe.dispose()
    if (probeSocket) await probeSocket.close().catch(() => {})
    if (session) await session.dispose().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
  log('wrote', OUT)
}

main().then(
  () => process.exit(0),
  (err) => {
    log('FAILED', err)
    process.exit(1)
  },
)
