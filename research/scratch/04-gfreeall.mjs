// Fact 4: does /g_freeAll 0 (what CmdPeriod sends) emit /n_end for EVERY node, with /notify 1 on?
// The session socket is already registered (ScServer.notify() at boot). Builds the design's tree
// (group 1 → ENGINES parent → 7 engine groups × 16 silent voices), runs session.stopAll()
// (= CmdPeriod.run → Server.freeAll → /g_freeAll 0), and set-compares /n_end against what existed.
// Then a stress run with ~1000 nodes (maxNodes defaults to 1024; the n_end FIFO holds 1023).
import { run, sleep } from './harness.mjs'

const ENGINES = 999_990_000

await run('gfreeall', async (h) => {
  await h.evalOk('SynthDef(\\probeSilent, { |amp = 0| Out.ar(0, DC.ar(0) * amp) }).add; nil')
  await h.sync()
  const masterBefore = h.state.events.filter((e) => e.address === '/usyn/master').at(-1)?.args[0]

  async function build(spec) {
    const expectIds = new Set()
    const goSeen = new Set()
    const onGo = (e) => {
      if (e.address === '/n_go') goSeen.add(e.args[0])
    }
    h.state.listeners.add(onGo)
    for (const [address, args] of spec) {
      h.toServer(address, args)
      expectIds.add(args[address === '/g_new' ? 0 : 1])
    }
    const t0 = Date.now()
    while ([...expectIds].some((id) => !goSeen.has(id)) && Date.now() - t0 < 8000) await sleep(50)
    h.state.listeners.delete(onGo)
    const missingGo = [...expectIds].filter((id) => !goSeen.has(id))
    return { expectIds, missingGo }
  }

  async function freeAllAndCollect(label, created) {
    const status = await h.session.status()
    const ends = []
    const gos = []
    const l = (e) => {
      if (e.address === '/n_end') ends.push(e)
      if (e.address === '/n_go') gos.push(e)
    }
    h.state.listeners.add(l)
    const tStop = h.now()
    await h.session.stopAll()
    await sleep(2500)
    h.state.listeners.delete(l)
    const endIds = new Set(ends.map((e) => e.args[0]))
    const expected = new Set([1, ...created])
    const masterId =
      h.state.events.filter((e) => e.address === '/usyn/master' && e.t < tStop).at(-1)?.args[0] ??
      masterBefore
    expected.add(masterId)
    const missing = [...expected].filter((id) => !endIds.has(id))
    const extra = [...endIds].filter((id) => !expected.has(id))
    const fieldPatterns = {}
    for (const e of ends) {
      const [id, parent, prev, next, isGroup, head, tail] = e.args
      const k = JSON.stringify({ parent, prev, next, isGroup, head, tail })
      fieldPatterns[k] = (fieldPatterns[k] ?? 0) + 1
      void id
    }
    // Ordering: does every child end before the group that contained it?
    const pos = new Map(ends.map((e, i) => [e.args[0], i]))
    return {
      label,
      statusBefore: { numSynths: status.numSynths, numGroups: status.numGroups },
      nodesExpectedToEnd: expected.size,
      nEndReceived: ends.length,
      uniqueEnded: endIds.size,
      missing,
      extra,
      endArgFieldPatterns: fieldPatterns,
      orderSample: ends
        .slice(0, 5)
        .map((e) => e.args)
        .concat(
          [['...']],
          ends.slice(-4).map((e) => e.args),
        ),
      pos,
      nGoAfterStop: gos.map((e) => e.args),
      firstEndAfterMs: ends.length ? +(ends[0].t - tStop).toFixed(1) : null,
      lastEndAfterMs: ends.length ? +(ends.at(-1).t - tStop).toFixed(1) : null,
    }
  }

  // --- 1) design tree ---
  const spec = [['/g_new', [ENGINES, 0, 1]]]
  const groups = []
  for (let k = 1; k <= 7; k++) {
    spec.push(['/g_new', [ENGINES + k, 1, ENGINES]])
    groups.push(ENGINES + k)
  }
  let id = 10_000
  const voicesByGroup = {}
  for (const g of groups) {
    voicesByGroup[g] = []
    for (let v = 0; v < 16; v++) {
      spec.push(['/s_new', ['probeSilent', id, 1, g]])
      voicesByGroup[g].push(id++)
    }
  }
  const built = await build(spec)
  const r1 = await freeAllAndCollect(
    'design tree: 1 parent + 7 groups + 112 voices',
    built.expectIds,
  )
  const childBeforeGroup = groups.every((g) =>
    voicesByGroup[g].every((v) => r1.pos.get(v) < r1.pos.get(g)),
  )
  const groupsBeforeParent = groups.every((g) => r1.pos.get(g) < r1.pos.get(ENGINES))
  r1.childrenEndBeforeTheirGroup = childBeforeGroup
  r1.engineGroupsEndBeforeParent = groupsBeforeParent
  r1.buildMissingGo = built.missingGo
  delete r1.pos

  // --- 2) stress: 1000 voices in group 1 (created in 4 batches so /n_go bursts stay small) ---
  await sleep(500)
  const stressSpec = []
  for (let i = 0; i < 1000; i++) stressSpec.push(['/s_new', ['probeSilent', 20_000 + i, 1, 1]])
  const builtStress = { expectIds: new Set(), missingGo: [] }
  for (let b = 0; b < 4; b++) {
    const part = await build(stressSpec.slice(b * 250, (b + 1) * 250))
    for (const x of part.expectIds) builtStress.expectIds.add(x)
    builtStress.missingGo.push(...part.missingGo)
  }
  const r2 = await freeAllAndCollect('stress: 1000 voices in group 1', builtStress.expectIds)
  r2.buildMissingGoCount = builtStress.missingGo.length
  delete r2.pos
  r2.orderSample = r2.orderSample.slice(0, 3)
  r2.nGoAfterStop = r2.nGoAfterStop.slice(0, 6)

  const maxNodes = (await h.evalOk('s.options.maxNodes')).result
  const out = { maxNodes, masterBefore, designTree: r1, stress: r2 }
  await h.writeLog('04-gfreeall.json', out)
  console.log(JSON.stringify(out, null, 2))
})
