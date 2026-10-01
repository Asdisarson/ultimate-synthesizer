// Fact 3: is a /sync sent from NODE a barrier for a /d_recv that SCLANG sent earlier (SynthDef.add)?
// A small .add installs so fast that a naive test can't discriminate, so every case first has
// sclang queue a deliberately slow async job (/b_gen sine1 on a 2M-frame buffer) and THEN .add.
//   A: /s_new right after the eval reply (no /sync)   → expect /fail "SynthDef not found"
//   B: /sync, then /s_new                              → expect /n_go (and /sync waits ≈ the slow job)
//   C: .add deferred inside fork{0.2.wait} ; /sync ; /s_new → expect /fail (/sync can't cover later sends)
import { run, sleep } from './harness.mjs'

const slowJob = 's.sendMsg(*([\\b_gen, 1000, \\sine1, 0] ++ Array.fill(64, 1)));'

await run('sync', async (h) => {
  const log = { baselineSyncMs: [], calibration: null, A: [], B: [], C: [] }
  await h.evalOk('s.sendMsg(\\b_alloc, 1000, 2 ** 21, 1); nil')
  await h.sync()
  for (let i = 0; i < 5; i++) log.baselineSyncMs.push(await h.sync())

  // Calibrate: how long does the sclang-sent slow job hold a Node /sync?
  await h.evalOk(`${slowJob} nil`)
  log.calibration = { syncMsAfterSlowJob: await h.sync() }

  let nodeId = 5000
  const trySNew = async (def) => {
    const id = nodeId++
    const go = h.maybe((e) => e.address === '/n_go' && e.args[0] === id, 1500, `/n_go ${id}`)
    const fail = h.maybe(
      (e) => e.address === '/fail' && e.args[0] === '/s_new',
      1500,
      '/fail /s_new',
    )
    const tSent = h.now()
    h.toServer('/s_new', [def, id, 1, 1])
    const [g, f] = await Promise.all([go, fail])
    if (g) h.toServer('/n_free', [id])
    return {
      nodeId: id,
      tSent,
      n_go: g ? { t: g.t, args: g.args } : null,
      fail: f ? { t: f.t, args: f.args, types: f.types } : null,
    }
  }
  const def = (name) => `SynthDef(\\${name}, { |amp = 0| Out.ar(0, DC.ar(0) * amp) }).add;`

  for (let k = 1; k <= 3; k++) {
    const name = `probeSyncA${k}`
    await h.evalOk(`${slowJob} ${def(name)} nil`)
    const tReply = h.now()
    const r = await trySNew(name)
    await h.sync() // drain the slow job before the next case
    const late = await trySNew(name) // proves the def DID arrive eventually
    log.A.push({ def: name, tEvalReply: tReply, immediate: r, afterDrainSync: late })
  }
  for (let k = 1; k <= 3; k++) {
    const name = `probeSyncB${k}`
    await h.evalOk(`${slowJob} ${def(name)} nil`)
    const syncMs = await h.sync()
    const r = await trySNew(name)
    log.B.push({ def: name, syncWaitMs: syncMs, afterSync: r })
  }
  for (let k = 1; k <= 3; k++) {
    const name = `probeSyncC${k}`
    await h.evalOk(`fork { 0.2.wait; ${def(name)} }; nil`)
    const syncMs = await h.sync()
    const r = await trySNew(name)
    await sleep(600)
    const late = await trySNew(name)
    log.C.push({ def: name, syncWaitMs: syncMs, afterSync: r, after600ms: late })
  }
  log.postFailLines = h.session
    .postLog(400)
    .filter((l) => /FAILURE|not found/i.test(l))
    .slice(0, 12)
  await h.writeLog('03-sync-barrier.json', log)
  const brief = (r) =>
    r.n_go ? 'n_go' : r.fail ? `FAIL ${JSON.stringify(r.fail.args)}` : 'nothing'
  console.log('baseline /sync ms:', log.baselineSyncMs, 'calibration:', log.calibration)
  for (const a of log.A)
    console.log(
      'A',
      a.def,
      'immediate:',
      brief(a.immediate),
      '| after drain:',
      brief(a.afterDrainSync),
    )
  for (const b of log.B)
    console.log('B', b.def, `sync ${b.syncWaitMs}ms`, 'then:', brief(b.afterSync))
  for (const c of log.C)
    console.log(
      'C',
      c.def,
      `sync ${c.syncWaitMs}ms`,
      'then:',
      brief(c.afterSync),
      '| +600ms:',
      brief(c.after600ms),
    )
  console.log(log.postFailLines)
})
