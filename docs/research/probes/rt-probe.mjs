// #44 realtime probe. Boots its OWN scsynth (port scanned from 57117, no mic, core plugins),
// talks to it with node:dgram, quits it. SILENT: the test voice's amp default is 0 and is
// never raised, so no sound is made at all (the limit was <= 0.05).
// usage: node rt-probe.mjs [lead lifecycle clearsched queue size chord ...]   (default: all)
import { bootScsynth, bundle, defTone, msg, ntp, scgf, sleep, stats, wallMs } from './osc-lib.mjs'

const want = new Set(process.argv.slice(2))
const run = (n) => want.size === 0 || want.has(n)
const out = {}
const sc = await bootScsynth({ extra: ['-n', '4096'] })
// /status.reply args: [unused, ugens, synths, groups, defs, avgCPU, peakCPU, nominalSR, actualSR]
out.boot = { port: sc.port, args: sc.args.join(' '), status: sc.status, stdout: sc.log.map((l) => l.line) }
await sc.send(msg('/notify', 1))
await sc.waitFor((m) => m.address === '/done')
await sc.send(msg('/d_recv', scgf(defTone('p44tone', 0))))
await sc.waitFor((m) => m.address === '/done')

const events = [] // every /n_go /n_end /fail /late with its receipt time
sc.listeners.push((m, t) => {
  if (['/n_go', '/n_end', '/fail', '/late'].includes(m.address)) events.push({ t, address: m.address, args: m.args })
})
let nextId = 10_000
const newId = () => nextId++
const sNew = (id) => msg('/s_new', 'p44tone', id, 1, 0)
const stdoutSince = (i) => sc.log.slice(i).map((l) => l.line)
const has = (address, id) => events.some((e) => e.address === address && e.args[0] === id)

try {
  if (run('lead')) {
    // E1/E2: /n_go arrival minus timetag at several lead times, plus stdout "late" lines.
    const res = {}
    for (const lead of [-100, 0, 5, 10, 15, 20, 25, 30, 40, 50, 100, 300]) {
      const trials = []
      const logMark = sc.log.length
      const lateOscBefore = events.filter((e) => e.address === '/late').length
      for (let k = 0; k < 60; k++) {
        // random phase against the ~10.7 ms audio callback grid (a fixed cadence samples one phase only)
        await sleep(Math.random() * 11)
        const id = newId()
        const T = wallMs() + lead
        const sentAt = wallMs()
        const w = sc.waitFor((m) => m.address === '/n_go' && m.args[0] === id, 2000)
        await sc.send(bundle(ntp(T), sNew(id)))
        const { t } = await w
        trials.push({ goMinusT: t - T, goMinusSent: t - sentAt })
        await sleep(30)
      }
      await sc.send(msg('/g_freeAll', 0))
      await sleep(150)
      const late = stdoutSince(logMark).filter((l) => l.startsWith('late'))
      res[`lead${lead}ms`] = {
        arrivalMinusTimetag_ms: stats(trials.map((x) => x.goMinusT)),
        arrivalMinusSend_ms: stats(trials.map((x) => x.goMinusSent)),
        lateLines: late.length,
        lateOscMessages: events.filter((e) => e.address === '/late').length - lateOscBefore,
        firstLate: late.slice(0, 3),
      }
    }
    out.lead = res
  }

  if (run('lifecycle')) {
    // E3: /s_new at T1, /n_set gate 0 at T2 in separate bundles.
    events.length = 0
    const id = newId()
    const T1 = wallMs() + 400
    const T2 = T1 + 500
    await sc.send(bundle(ntp(T1), sNew(id)))
    await sc.send(bundle(ntp(T2), msg('/n_set', id, 'gate', 0)))
    await sleep(1400)
    const go = events.find((e) => e.address === '/n_go' && e.args[0] === id)
    const end = events.find((e) => e.address === '/n_end' && e.args[0] === id)
    out.lifecycle = {
      n_go_args: go?.args,
      n_end_args: end?.args,
      goMinusT1_ms: go && +(go.t - T1).toFixed(2),
      endMinusT2_ms: end && +(end.t - T2).toFixed(2),
      note: 'Linen release is 100 ms, so n_end is expected ~T2+100 ms (minus output latency)',
      fails: events.filter((e) => e.address === '/fail').map((e) => e.args),
    }

    // E3b: immediate release of a node whose /s_new is still scheduled.
    events.length = 0
    const id2 = newId()
    const mark = sc.log.length
    await sc.send(bundle(ntp(wallMs() + 400), sNew(id2)))
    await sc.send(msg('/n_set', id2, 'gate', 0)) // immediate, before the node exists
    await sleep(900)
    out.releaseBeforeStart = {
      fails: events.filter((e) => e.address === '/fail').map((e) => e.args),
      n_go: has('/n_go', id2),
      n_end: has('/n_end', id2),
      stdout: stdoutSince(mark),
    }
    await sc.send(msg('/g_freeAll', 0))
    await sleep(100)

    // E3c: same-bundle /s_new + /n_set gate 0, and equal-timetag FIFO across two bundles.
    events.length = 0
    const id3 = newId()
    const id4 = newId()
    const T4 = wallMs() + 300
    await sc.send(bundle(ntp(T4), sNew(id3), msg('/n_set', id3, 'gate', 0)))
    await sc.send(bundle(ntp(T4 + 100), sNew(id4)))
    await sc.send(bundle(ntp(T4 + 100), msg('/n_set', id4, 'gate', 0))) // equal timetag, later arrival
    await sleep(900)
    out.sameBundleAndFifo = {
      sameBundle: { go: has('/n_go', id3), end: has('/n_end', id3) },
      equalTimetagTwoBundles: { go: has('/n_go', id4), end: has('/n_end', id4) },
      fails: events.filter((e) => e.address === '/fail').map((e) => e.args),
    }
    await sc.send(msg('/g_freeAll', 0))
    await sleep(100)
  }

  if (run('clearsched')) {
    // E5: what cancels a scheduled bundle?
    const trial = async (label, cancel) => {
      events.length = 0
      const id = newId()
      await sc.send(bundle(ntp(wallMs() + 700), sNew(id)))
      await sleep(100)
      for (const c of cancel) await sc.send(c)
      await sleep(900)
      const r = { label, n_go: has('/n_go', id), n_end: has('/n_end', id) }
      await sc.send(msg('/g_freeAll', 0))
      await sleep(100)
      return r
    }
    out.clearSched = [
      await trial('nothing', []),
      await trial('/g_freeAll 0 only', [msg('/g_freeAll', 0)]),
      await trial('/clearSched', [msg('/clearSched')]),
      await trial('/g_freeAll 0 + /clearSched (what Server.freeAll sends)', [msg('/g_freeAll', 0), msg('/clearSched')]),
    ]
  }

  if (run('queue')) {
    // E6: the scheduler holds 2048 events. 2100 future bundles of /sync -> count /synced replies.
    const got = new Set()
    const fn = (m) => m.address === '/synced' && got.add(m.args[0])
    sc.listeners.push(fn)
    const mark = sc.log.length
    const T = wallMs() + 3500
    for (let i = 0; i < 2100; i++) await sc.send(bundle(ntp(T), msg('/sync', 100_000 + i)))
    await sleep(5000)
    sc.listeners.splice(sc.listeners.indexOf(fn), 1)
    out.queue = { sent: 2100, executed: got.size, stdout: stdoutSince(mark).slice(0, 5) }
  }

  if (run('size')) {
    // E7: datagram ceiling from node:dgram on this Mac, and whether scsynth executes the bundle.
    const res = []
    for (const target of [1000, 4000, 8000, 9000, 9200, 9216, 9250, 12000, 16000, 32000, 60000, 65000]) {
      const els = []
      let size = 16
      while (size < target - 100) {
        const e = msg('/c_set', 0, 0.5)
        els.push(e)
        size += 4 + e.length
      }
      const id = 500_000 + target
      els.push(msg('/sync', id))
      const b = bundle(1n, ...els)
      let sendError = null
      const w = sc.waitFor((m) => m.address === '/synced' && m.args[0] === id, 800).then(
        () => true,
        () => false,
      )
      try {
        await sc.send(b)
      } catch (e) {
        sendError = e.code || String(e)
      }
      res.push({ bytes: b.length, messages: els.length, sendError, executed: await w })
    }
    out.size = res
  }

  if (run('size2')) {
    // Where exactly does node:dgram refuse? Raw payloads around net.inet.udp.maxdgram (9216 here).
    // (Garbage payloads: scsynth drops them; only sendError matters for this one.)
    const res = {}
    for (const n of [9214, 9215, 9216, 9217, 9220, 9300]) {
      try {
        await sc.send(Buffer.alloc(n))
        res[n] = 'sent'
      } catch (e) {
        res[n] = e.code
      }
    }
    out.size2 = res
  }

  if (run('drift')) {
    // Does scsynth's clock walk away from Node's? One /sync bundle per second, 100 ms ahead, for 75 s
    // (scsynth re-syncs to gettimeofday every 20 s). Replies arrive ~output-latency BEFORE the timetag.
    const rows = []
    for (let s = 0; s < 75; s++) {
      const id = 700_000 + s
      const T = wallMs() + 100
      const w = sc.waitFor((m) => m.address === '/synced' && m.args[0] === id, 1000)
      await sc.send(bundle(ntp(T), msg('/sync', id)))
      const { t } = await w
      rows.push({ s, d: t - T })
      await sleep(1000 - ((wallMs() - T + 100) % 1000))
    }
    const bucket = (a, b) => stats(rows.filter((r) => r.s >= a && r.s < b).map((r) => r.d))
    out.drift = { '0-25s': bucket(0, 25), '25-50s': bucket(25, 50), '50-75s': bucket(50, 75), first5: rows.slice(0, 5).map((r) => +r.d.toFixed(2)), last5: rows.slice(-5).map((r) => +r.d.toFixed(2)) }
  }

  if (run('chord')) {
    // 8 notes x (/s_new with a full param set + /n_set gate 0) in one bundle.
    // Worst case from engines/catalog.ts: 14 params (subtractive) + freq amp bend mod = 18; longest name 11.
    const names = ['cutoff', 'resonance', 'attack', 'decay', 'sustain', 'release', 'detune', 'level', 'pan', 'drive', 'subLevel', 'noiseLevel', 'lfoRate', 'lfoDepth', 'freq', 'amp', 'bend', 'mod']
    const noteMsgs = []
    for (let i = 0; i < 8; i++) {
      noteMsgs.push(msg('/s_new', 'subtractive', 1_500_000_000 + i, 1, 999_990_001, ...names.flatMap((n, k) => [n, 0.1 * k])))
      noteMsgs.push(msg('/n_set', 1_500_000_000 + i, 'gate', 0))
    }
    out.chord = {
      params: names.length,
      s_newBytes: noteMsgs[0].length,
      n_setBytes: noteMsgs[1].length,
      bundleBytes_8x2: bundle(ntp(wallMs()), ...noteMsgs).length,
    }
  }
} finally {
  await sc.quit()
}
out.stdoutTail = sc.log.slice(-8).map((l) => l.line)
console.log(JSON.stringify(out, null, 2))
