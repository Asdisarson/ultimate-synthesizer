// Fact 1: which UDP source port do sclang's replies to Node come from?
import { execFileSync } from 'node:child_process'
import { run, sleep } from './harness.mjs'

await run('rinfo', async (h) => {
  const langPortBound = Number((await h.evalOk('NetAddr.langPort')).result)
  await h.evalOk('1 + 1')
  await h.session.eval('Error("probe-error").throw') // ok=false reply is still a /usyn/eval
  await h.session.eval('1 +') // syntax-error path
  await h.session.stopAll() // CmdPeriod → ServerTree → /usyn/master
  await h.waitFor((e) => e.address === '/usyn/master', 5000, '/usyn/master').catch(() => null)
  await h.session.record({ seconds: 0.3, name: 'rinfo-silence' }) // → /usyn/recdone (nothing playing)
  await sleep(500) // meters (scsynth SendPeakRMS) + /status.reply polling keep flowing

  let lsofLang = ''
  let lsofSynth = ''
  try {
    lsofLang = execFileSync('lsof', ['-nP', '-a', '-p', String(h.pids.sclang), '-iUDP'], {
      encoding: 'utf8',
    })
    lsofSynth = execFileSync('lsof', ['-nP', '-a', '-p', String(h.pids.scsynth), '-iUDP'], {
      encoding: 'utf8',
    })
  } catch (e) {
    lsofLang += String(e)
  }

  const byAddress = {}
  for (const e of h.state.events) {
    const k = e.address
    byAddress[k] ??= { count: 0, fromPorts: new Set(), fromAddrs: new Set() }
    byAddress[k].count++
    byAddress[k].fromPorts.add(e.fromPort)
    byAddress[k].fromAddrs.add(e.fromAddr)
  }
  const summary = Object.fromEntries(
    Object.entries(byAddress).map(([k, v]) => [
      k,
      { count: v.count, fromPorts: [...v.fromPorts], fromAddrs: [...v.fromAddrs] },
    ]),
  )
  const evalTargets = [
    ...new Set(h.state.sends.filter((s) => s.address.startsWith('/usyn/')).map((s) => s.toPort)),
  ]
  const out = {
    sclangArgs: h.sclangArgs,
    langPortRequested_dashU: h.langPortRequested,
    langPortBound_NetAddr_langPort: langPortBound,
    nodeSendsToLangOn: evalTargets,
    scsynthPort: h.scsynthPort,
    nodePort: h.nodePort,
    summaryByAddress: summary,
    lsofSclangUDP: lsofLang.trim().split('\n'),
    lsofScsynthUDP: lsofSynth.trim().split('\n'),
    usynEvents: h.state.events.filter(
      (e) => e.address.startsWith('/usyn/') && e.address !== '/usyn/meter',
    ),
    firstMeterEvents: h.state.events.filter((e) => e.address === '/usyn/meter').slice(0, 2),
  }
  await h.writeLog('01-rinfo.json', out)
  console.log(
    JSON.stringify({ ...out, usynEvents: undefined, firstMeterEvents: undefined }, null, 2),
  )
})
