import { describe, expect, it } from 'vitest'
import { ENGINE_IDS } from '../engines/catalog.js'
import { MASTER_LIMITER_DUR } from '../engines/mix/limiter.js'
import { DEFAULT_MASTER_SECTION } from '../engines/mix/master.js'
import { engineBusFor, MAX_LOGINS, returnBusFor } from '../server/allocators.js'
import {
  BENCH_GROUP,
  BOOT_INPUT_CHANNELS,
  CLICK_GROUP,
  ENGINES_GROUP,
  engineGroupIds,
  MASTER_INSERTS_GROUP,
  MODULATION_GROUP,
  RECORDER_GROUP,
  RETURN_INSERTS_GROUP,
  RETURNS_GROUP,
  STRIPS_GROUP,
  stripNodeIds,
} from '../server/layout.js'
import { buildBootstrap, buildDeviceBlock, buildSclangConf } from './bootstrap.js'
import { EVAL_REPLY_STATUS, escapeScString } from './eval-protocol.js'

/** The body of an `~name = { … };` assignment in the generated bootstrap. */
function sclangFunction(code: string, name: string): string {
  const start = code.indexOf(`${name} = {`)
  if (start === -1) throw new Error(`${name} not found`)
  let depth = 0
  for (let i = code.indexOf('{', start); i < code.length; i++) {
    if (code[i] === '{') depth++
    else if (code[i] === '}' && --depth === 0) return code.slice(start, i + 1)
  }
  throw new Error(`${name} is unterminated`)
}

/** A SynthDef's source in the generated sclang, from `SynthDef("name"` to its `}).add;`. */
function defOf(code: string, name: string): string {
  const start = code.indexOf(`SynthDef("${name}"`)
  expect(start).toBeGreaterThan(-1)
  return code.slice(start, code.indexOf('}).add;', start))
}

describe('buildBootstrap', () => {
  const code = buildBootstrap({
    nodePort: 50123,
    scsynthPort: 57117,
    numOutputChannels: 2,
    token: 'test-token-123',
    evalFilePath: '/tmp/usyn run/eval.scd',
    restrictedDir: '/tmp/usyn support/audio',
    ugenPluginsDir: '/Applications/SuperCollider.app/Contents/Resources/plugins',
    outputDevice: 'Test Out',
  })

  it('injects the node port, scsynth port, and channel count', () => {
    expect(code).toContain('NetAddr("127.0.0.1", 50123)')
    expect(code).toContain('NetAddr("127.0.0.1", 57117)')
    expect(code).toContain('var numOut = 2;')
  })

  it('injects the auth token and eval file path as escaped string literals', () => {
    expect(code).toContain('var token = "test-token-123";')
    expect(code).toContain('var evalPath = "/tmp/usyn run/eval.scd";')
  })

  it('registers every OSC entry point the Node side sends to', () => {
    for (const address of ['/usyn/evalfile', '/usyn/record', '/usyn/shutdown']) {
      expect(code).toContain(`'${address}'`)
    }
  })

  it('guards every entry point with the token', () => {
    const guardCount = code.split('~usynGuard.value(msg)').length - 1
    expect(guardCount).toBe(3)
  })

  it('accepts control only from Node’s own socket: each OSCdef has nodeAddr as srcID and stays permanent', () => {
    // OSCdef(key, func, path, srcID): sclang drops a datagram whose source isn't
    // 127.0.0.1:<nodePort> before the token is even compared.
    for (const address of ['/usyn/evalfile', '/usyn/record', '/usyn/shutdown']) {
      expect(code).toContain(`}, '${address}', nodeAddr).permanent_(true);`)
    }
    expect(code.split('OSCdef(').length - 1).toBe(3)
  })

  it('sends every OSC address the Node side listens for', () => {
    for (const address of [
      '/usyn/ready',
      '/usyn/eval',
      '/usyn/master',
      '/usyn/recstarted',
      '/usyn/recdone',
      '/usyn/serverdied',
      '/usyn/bootfailed',
      '/usyn/scsynthpid',
      '/usyn/nodevice',
      '/usyn/degraded',
    ]) {
      expect(code).toContain(`'${address}'`)
    }
  })

  it('sends the token as the first argument of every reply to Node', () => {
    const sends = code.match(/nodeAddr\.sendMsg\([^\n]*/g) ?? []
    // degraded, nodevice, scsynthpid, ready, bootfailed, master, cmdperiod, recstarted, recdone, serverdied, and eval's ok / error / syntax-error replies
    expect(sends).toHaveLength(13)
    for (const send of sends) {
      expect(send).toMatch(/^nodeAddr\.sendMsg\('\/usyn\/[a-z]+', token[,)]/)
    }
  })

  it('compiles user code before running it (syntax errors do not raise in sclang)', () => {
    expect(code).toContain('code.compile')
    expect(code).toContain('func.isNil')
  })

  it('replies to a syntax error with its own status, so Node never matches the text', () => {
    const syntaxBranch =
      /if\(func\.isNil\) \{\s*nodeAddr\.sendMsg\('\/usyn\/eval', token, id, (\d+),/.exec(code)
    expect(Number(syntaxBranch?.[1])).toBe(EVAL_REPLY_STATUS.syntaxError)
    const statuses = [...code.matchAll(/sendMsg\('\/usyn\/eval', token, id, (\d+),/g)].map((m) =>
      Number(m[1]),
    )
    expect(statuses).toEqual([
      EVAL_REPLY_STATUS.syntaxError,
      EVAL_REPLY_STATUS.ok,
      EVAL_REPLY_STATUS.error,
    ])
  })

  it('forces WAV float recording (SC defaults to AIFF, which the analyzer rejects)', () => {
    expect(code).toContain('s.recHeaderFormat = "wav"')
    expect(code).toContain('s.recSampleFormat = "float"')
  })

  it('rebuilds the node tree via ServerTree so CmdPeriod cannot kill the engines or metering', () => {
    expect(code).toContain('ServerTree.add(~usynSpawnTree)')
    expect(code).not.toContain('~usynSpawnMaster')
    // Spawned by hand first, then registered: boot runs ServerTree too, so the
    // other order would spawn the tree twice.
    expect(code.indexOf('~usynSpawnTree.value;')).toBeGreaterThan(-1)
    expect(code.indexOf('~usynSpawnTree.value;')).toBeLessThan(
      code.indexOf('ServerTree.add(~usynSpawnTree)'),
    )
  })

  it('tells Node when a CmdPeriod begins, before its /clearSched, with the era it ends (#54 review)', () => {
    // CmdPeriod.run calls its objects before Server.freeAll's /clearSched.
    expect(code).toContain(
      "CmdPeriod.add({ nodeAddr.sendMsg('/usyn/cmdperiod', token, CmdPeriod.era + 1) });",
    )
    // Registered once per boot, beside the tree rebuild.
    expect(code.split("'/usyn/cmdperiod'")).toHaveLength(2)
    expect(code.indexOf("'/usyn/cmdperiod'")).toBeGreaterThan(
      code.indexOf('ServerTree.add(~usynSpawnTree)'),
    )
  })

  it('spawns the engines parent after group 1 and the engine groups inside it, in rail order; the returns’ insert group at the head of the returns and the master’s right after them (#190)', () => {
    const children = engineGroupIds()
      .map((id) => `, ${id}, 1, ${ENGINES_GROUP}`)
      .join('')
    expect(sclangFunction(code, '~usynSpawnTree')).toContain(
      `server.sendMsg('/g_new', ${ENGINES_GROUP}, 3, 1${children}, ${STRIPS_GROUP}, 3, ${ENGINES_GROUP}, ${RETURNS_GROUP}, 3, ${STRIPS_GROUP}, ${RETURN_INSERTS_GROUP}, 0, ${RETURNS_GROUP}, ${MASTER_INSERTS_GROUP}, 3, ${RETURNS_GROUP}, ${MODULATION_GROUP}, 2, ${ENGINES_GROUP}, ${BENCH_GROUP}, 3, ${STRIPS_GROUP});`,
    )
  })

  it('routes each engine’s private bus to the mix through its channel strip node in the strips group, in rail order (#87, #88)', () => {
    const tree = sclangFunction(code, '~usynSpawnTree')
    const nodes = stripNodeIds()
    ENGINE_IDS.forEach((_, i) => {
      const bus = engineBusFor({ numOut: 2, numIn: BOOT_INPUT_CHANNELS }, i)
      expect(tree).toContain(
        `server.sendMsg('/s_new', "usyn-strip", ${nodes[i]}, 1, ${STRIPS_GROUP}, \\bus, ${bus}, \\on, 0, \\meterId, ${i});`,
      )
    })
    const order = stripNodeIds().map((id) => tree.indexOf(`"usyn-strip", ${id},`))
    expect(order).toEqual([...order].sort((a, b) => a - b))
    // The strips exist, silent until the rack sends their state, before /usyn/master says the tree is built.
    expect(Math.max(...order)).toBeLessThan(tree.indexOf('server.sync;'))
    expect(tree.indexOf("server.sendMsg('/g_new'")).toBeLessThan(Math.min(...order))
  })

  it('a strip reads its engine bus and adds it to bus 0 with Out (summing the engines), never ReplaceOut (#87, #88)', () => {
    const def = defOf(code, 'usyn-strip')
    expect(def).toContain(
      '|bus = 0, levelDb = 0, pan = 0, on = 1, sendReverb = 0, sendDelay = 0, sendDrive = 0, toBench = 0, meterId = 0|',
    )
    // Its meter (#96): the post-fader signal, its replyID the strip's meter id.
    expect(def).toContain("SendPeakRMS.kr(sig, 20, 3, '/usyn/meter/strip', meterId)")
    expect(def).toContain('In.ar(bus, 2)')
    expect(def).toContain('Out.ar(0, sig)')
    // The Bench's share (#237) leaves the mix and goes onto the Bench's bus.
    expect(def).toContain('var feed = toBench.clip(0, 1).lag(0.02);')
    expect(def).toMatch(
      /Out\.ar\(\d+, sig \* feed\);\s+sig = sig \* \(1 - feed\);\s+Out\.ar\(0, sig\)/,
    )
    expect(def).not.toContain('ReplaceOut')
    expect(code).not.toContain('usyn-pass')
    expect(code.indexOf('SynthDef("usyn-strip"')).toBeLessThan(
      code.indexOf('~usynSpawnTree.value;'),
    )
  })

  it('a strip balances (unity at the centre, the far side fading out) and scales by its level and on, both lagged (#88)', () => {
    const def = defOf(code, 'usyn-strip')
    expect(def).toContain('var balance = pan.lag(0.02);')
    expect(def).toContain('[(1 - balance).min(1), (1 + balance).min(1)]')
    expect(def).toContain('(levelDb.dbamp * on).lag(0.02)')
  })

  it('a strip sends post-fader to the reverb and delay return buses, stereo on any output (#91)', () => {
    const def = defOf(code, 'usyn-strip')
    const layout = { numOut: 2, numIn: BOOT_INPUT_CHANNELS }
    const reverb = returnBusFor(layout, ENGINE_IDS.length, 0)
    const delay = returnBusFor(layout, ENGINE_IDS.length, 1)
    // Node's audio buses start at 257 (2 out, 2 in, sclang's share), two per engine.
    expect(reverb).toBe(257 + ENGINE_IDS.length * 2)
    expect(def).toContain(`Out.ar(${reverb}, sig * sendReverb.lag(0.02));`)
    expect(def).toContain(`Out.ar(${delay}, sig * sendDelay.lag(0.02));`)
    expect(def.indexOf('sendReverb.lag')).toBeLessThan(def.indexOf('Out.ar(0, sig)'))
  })

  it('on a mono output, a strip sums to bus 0 and never writes bus 1 (sclang’s first private bus) (#87 review)', () => {
    const mono = buildBootstrap({
      nodePort: 50123,
      scsynthPort: 57117,
      numOutputChannels: 1,
      token: 't',
      evalFilePath: '/tmp/e.scd',
      restrictedDir: '/tmp/a',
      ugenPluginsDir: '/Applications/SuperCollider.app/Contents/Resources/plugins',
      outputDevice: null,
    })
    expect(defOf(mono, 'usyn-strip')).toContain('Out.ar(0, Mix(sig))')
  })

  it('loudness is K-weighted with the standard’s two stages, their coefficients from the device’s rate (#184)', () => {
    const def = defOf(code, 'usyn-master')
    // The shelf's and the high-pass's corners, as BS.1770 gives them.
    expect(def).toContain('(pi * 1681.974450955533 / SampleRate.ir).tan')
    expect(def).toContain('(pi * 38.13547087602444 / SampleRate.ir).tan')
    expect(def).toContain('10 ** (3.999843853973347 / 20)')
    // Two SOS stages, the high-pass's numerator 1, −2, 1; no stock shelf (it is a different curve).
    expect(def).toContain('SOS.ar(shelf, 1, -2, 1, ')
    expect(def).not.toContain('BHiShelf.ar(sig, 1681')
    // In JS, the same formulas at 48 kHz give the standard's published coefficients.
    const k = Math.tan((Math.PI * 1681.974450955533) / 48000)
    const q = 0.7071752369554196
    const vh = 10 ** (3.999843853973347 / 20)
    const vb = vh ** 0.4996667741545416
    const a0 = 1 + k / q + k * k
    expect((vh + (vb * k) / q + k * k) / a0).toBeCloseTo(1.53512485958697, 9)
    expect((2 * (k * k - vh)) / a0).toBeCloseTo(-2.69169618940638, 9)
    expect((vh - (vb * k) / q + k * k) / a0).toBeCloseTo(1.19839281085285, 9)
    expect((2 * (k * k - 1)) / a0).toBeCloseTo(-1.69065929318241, 9)
    expect((1 - k / q + k * k) / a0).toBeCloseTo(0.73248077421585, 9)
    const k2 = Math.tan((Math.PI * 38.13547087602444) / 48000)
    const q2 = 0.5003270373238773
    const c0 = 1 + k2 / q2 + k2 * k2
    expect((2 * (k2 * k2 - 1)) / c0).toBeCloseTo(-1.99004745483398, 9)
    expect((1 - k2 / q2 + k2 * k2) / c0).toBeCloseTo(0.99007225036621, 9)
  })

  it('the master’s width scales the side of the first two channels, and the mono check takes it out, before the limiter (#188)', () => {
    const def = defOf(code, 'usyn-master')
    // `width` comes with the master section's controls; `mono` is the session's, not the section's.
    expect(def).toMatch(/\|volumeDb = 0, mono = 0, .*width = 1\|/)
    expect(def).toContain(
      'side = (sig[0] - sig[1]) * 0.5 * width.lag(0.05) * (1 - mono.lag(0.02));',
    )
    expect(def).toContain('sig = [mid + side, mid - side] ++ sig.copyToEnd(2);')
    // A mono boot has no side: the block is skipped.
    expect(def).toContain('if(sig.size >= 2) {')
    expect(def.indexOf('width.lag(0.05)')).toBeGreaterThan(def.indexOf('volumeDb.dbamp'))
    expect(def.indexOf('width.lag(0.05)')).toBeLessThan(def.indexOf('Limiter.ar('))
  })

  it('the master section runs EQ, compressor, volume, limiter, then meters and replaces bus 0 (#89)', () => {
    const def = defOf(code, 'usyn-master')
    const order = [
      'In.ar(0, numOut)',
      'BLowShelf.ar(',
      'BPeakEQ.ar(',
      'BHiShelf.ar(',
      'Compander.ar(',
      'volumeDb.dbamp',
      // The tap before the limiter (#183), then the limiter, then the master's own meter.
      "SendPeakRMS.kr(sig, 20, 0.1, '/usyn/meter/pre')",
      `Limiter.ar(sig, 0.99, ${MASTER_LIMITER_DUR})`,
      // Loudness (#184) reads what the limiter lets through, K-weighted, and replies before the meter.
      'loudPower = loudWeight.(sig).squared.sum',
      "SendReply.kr(Impulse.kr(20), '/usyn/meter/loud', [loudOver.(0.4), loudOver.(3)])",
      "SendPeakRMS.kr(sig, 20, 3, '/usyn/meter')",
      'ReplaceOut.ar(0, sig)',
    ].map((part) => def.indexOf(part))
    expect(order.every((at) => at > -1)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('every master section setting is a control of the master node, at its transparent default (#89)', () => {
    const def = defOf(code, 'usyn-master')
    const head = def.slice(def.indexOf('|'), def.indexOf('|', def.indexOf('|') + 1) + 1)
    expect(head).toContain('volumeDb = 0')
    for (const [key, value] of Object.entries(DEFAULT_MASTER_SECTION)) {
      expect(head).toContain(`${key} = ${value}`)
    }
  })

  it('the compressor is stereo-linked: one gain from the louder channel (#89)', () => {
    const def = defOf(code, 'usyn-master')
    expect(def).toContain('sig.abs.reduce(\\max)')
  })

  it('boots with the input and login counts Node derives its bus range from (#87)', () => {
    expect(code).toContain(`opts.numInputBusChannels = ${BOOT_INPUT_CHANNELS};`)
    expect(code).toContain(`opts.maxLogins = ${MAX_LOGINS};`)
  })

  it('reports the tree only after scsynth has it: groups, master at the root tail, sync, /usyn/master', () => {
    const tree = sclangFunction(code, '~usynSpawnTree')
    const order = [
      "server.sendMsg('/g_new'",
      'Synth.tail(RootNode(server), "usyn-master"',
      'server.sync;',
      "nodeAddr.sendMsg('/usyn/master', token, ~usynMaster.nodeID, era)",
    ].map((step) => tree.indexOf(step))
    expect(order.every((index) => index > -1)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('stamps /usyn/master with the CmdPeriod era it was built in, read before anything is sent', () => {
    const tree = sclangFunction(code, '~usynSpawnTree')
    expect(tree).toContain('var era = CmdPeriod.era;')
    expect(tree.indexOf('var era = CmdPeriod.era;')).toBeLessThan(
      tree.indexOf("server.sendMsg('/g_new'"),
    )
  })

  it('sizes the server for the engines: 256 wire buffers, 64 MB real-time memory', () => {
    expect(code).toContain('opts.numWireBufs = 256;')
    expect(code).toContain('opts.memSize = 65536;')
  })

  it('reports the resource dir (home of the default sample) in /usyn/ready', () => {
    expect(code).toContain(
      "nodeAddr.sendMsg('/usyn/ready', token, s.addr.port, s.pid, ~usynMaster.nodeID, Platform.resourceDir);",
    )
  })

  it('builds the recorder’s group and then the click’s at the root tail, after the master and before the tree is announced (#133)', () => {
    const tree = sclangFunction(code, '~usynSpawnTree')
    const master = tree.indexOf('~usynMaster = Synth.tail(RootNode(server), "usyn-master"')
    const groups = tree.indexOf(
      `server.sendMsg('/g_new', ${RECORDER_GROUP}, 1, 0, ${CLICK_GROUP}, 1, 0);`,
    )
    expect(master).toBeGreaterThan(-1)
    expect(groups).toBeGreaterThan(master)
    expect(groups).toBeLessThan(tree.indexOf('server.sync;'))
    expect(groups).toBeLessThan(tree.indexOf("'/usyn/master'"))
  })

  it('puts the recorder in its group, so a click added to the click group after it is never recorded (#133)', () => {
    const record = code.slice(code.indexOf('OSCdef(\\usynRecord'), code.indexOf("'/usyn/record')"))
    expect(record).toContain(`Server.default.record(path, 0, numOut, ${RECORDER_GROUP}, dur);`)
  })

  it('tells Node the recording has started, before it can report done', () => {
    const record = code.slice(code.indexOf('OSCdef(\\usynRecord'), code.indexOf("'/usyn/record')"))
    const started = record.indexOf("nodeAddr.sendMsg('/usyn/recstarted', token, id)")
    expect(started).toBeGreaterThan(-1)
    expect(started).toBeLessThan(record.indexOf("nodeAddr.sendMsg('/usyn/recdone'"))
  })

  it('escapes special characters in injected strings', () => {
    const tricky = buildBootstrap({
      nodePort: 1,
      scsynthPort: 2,
      numOutputChannels: 2,
      token: 'quote"back\\slash',
      evalFilePath: '/tmp/eval.scd',
      restrictedDir: '/tmp/audio',
      ugenPluginsDir: '/tmp/plugins',
      outputDevice: 'Test Out',
    })
    expect(tricky).toContain('var token = "quote\\"back\\\\slash";')
  })

  it('has balanced parens, braces, and brackets', () => {
    const counts = { '(': 0, ')': 0, '{': 0, '}': 0, '[': 0, ']': 0 }
    // Strings in the template contain no brackets, so raw counting is sound here.
    for (const ch of code) {
      if (ch in counts) counts[ch as keyof typeof counts]++
    }
    expect(counts['(']).toBe(counts[')'])
    expect(counts['{']).toBe(counts['}'])
    expect(counts['[']).toBe(counts[']'])
  })
})

describe('buildBootstrap: never quits or adopts a scsynth it did not start (#39)', () => {
  const code = buildBootstrap({
    nodePort: 1,
    scsynthPort: 57117,
    numOutputChannels: 2,
    token: 't',
    evalFilePath: '/tmp/eval.scd',
    restrictedDir: '/tmp/audio',
    ugenPluginsDir: '/tmp/plugins',
    outputDevice: 'Test Out',
  })
  const statements = code.replace(/\/\/[^\n]*/g, '')

  it('boots its own scsynth without Server.boot, whose ping /quits whatever answers on the port', () => {
    // Server.boot → prPingApp: anything answering /sync on the port within 0.25 s
    // gets /quit, and the boot starts over — another session's scsynth (#39).
    expect(statements).not.toMatch(/\.boot\b|waitForBoot|prPingApp|\.reboot\b/)
    expect(statements).toContain('s.bootServerApp(')
    expect(statements.indexOf('s.bootServerApp(')).toBeGreaterThan(
      statements.indexOf('Server.default = Server('),
    )
  })

  it('reports a scsynth that ended before it booted as /usyn/bootfailed, and never /quits the port after', () => {
    const failed = sclangFunction(statements, '~usynBootFailed')
    expect(failed).toContain("nodeAddr.sendMsg('/usyn/bootfailed', token)")
    expect(failed).toContain('s.sendQuit = false')
    // Our process ended: sclang cleared its pid (Server:prOnServerProcessExit).
    const watch = /s\.addDependant\([^\n]*/.exec(statements)?.[0] ?? ''
    for (const part of ['\\serverRunning', 's.pid.isNil', '~usynBootFailed.value']) {
      expect(watch).toContain(part)
    }
  })

  it('sends /usyn/ready only while the scsynth it started still runs — never for one that answered in its place', () => {
    const ready = statements.indexOf("nodeAddr.sendMsg('/usyn/ready'")
    const guard = statements.lastIndexOf('if(s.pid.isNil) { ~usynBootFailed.value }', ready)
    expect(guard).toBeGreaterThan(-1)
    expect(statements.slice(guard, ready)).not.toContain('~usynSpawnTree')
    expect(statements.slice(ready)).toMatch(
      /^nodeAddr\.sendMsg\('\/usyn\/ready', token, s\.addr\.port, s\.pid,/,
    )
  })

  it('asks the port nothing until its own scsynth holds it, and fails the boot if that scsynth ends first (#40)', () => {
    // The status watcher is the one thing that asks the port; it starts from the gate alone.
    expect(statements).toContain('s.bootServerApp(~usynWatchOwnPort);')
    expect(statements.split('startAliveThread').length - 1).toBe(2)
    const gate = sclangFunction(statements, '~usynWatchOwnPort')
    expect(gate).toMatch(
      /while \{ s\.pid\.notNil and: \{ ~usynHoldsPort\.value\.not \} \} \{ 0\.1\.wait \};\s*if\(s\.pid\.isNil\) \{ ~usynBootFailed\.value \} \{ s\.statusWatcher\.startAliveThread \};/,
    )
    // Without a working lsof it can't be told: the watcher starts at once, and says so.
    expect(gate).toMatch(
      /if\(~usynLsofWorks\.value\.not\) \{[^}]*\.warn;\s*s\.statusWatcher\.startAliveThread;/,
    )
    // "Holds it": the port open in our scsynth's own process, not in any process.
    expect(sclangFunction(statements, '~usynHoldsPort')).toContain(
      '("% -nP -w -a -p % -iUDP:% >/dev/null 2>&1".format(~usynLsof, s.pid, s.addr.port)).systemCmd == 0',
    )
    expect(statements).toContain(
      '~usynLsof = ["/usr/sbin/lsof", "/usr/bin/lsof"].detect { |path| File.exists(path) };',
    )
  })

  it('probes lsof once against sclang’s own lang port before trusting it: an lsof that runs but can’t list sockets is treated as missing, never waited on for 90 s (#40 review)', () => {
    // A blocked lsof exits non-zero for every query: read as "not held yet",
    // the gate would wait out the boot timeout. sclang's own pid and its
    // bound lang port must match, so a failed probe means lsof can't tell.
    const works = sclangFunction(statements, '~usynLsofWorks')
    expect(works).toContain('~usynLsof.notNil and: {')
    expect(works).toContain(
      '("% -nP -w -a -p % -iUDP:% >/dev/null 2>&1".format(~usynLsof, thisProcess.pid, NetAddr.langPort)).systemCmd == 0',
    )
    const gate = sclangFunction(statements, '~usynWatchOwnPort')
    // Probed once, before the wait; failing it takes the no-lsof path.
    expect(gate).toMatch(
      /^~usynWatchOwnPort = \{\s*if\(~usynLsofWorks\.value\.not\) \{[^}]*\.warn;\s*s\.statusWatcher\.startAliveThread;\s*\} \{\s*fork \{\s*while/,
    )
    expect(gate.split('~usynLsofWorks').length - 1).toBe(1)
    expect(statements.split('startAliveThread').length - 1).toBe(2)
  })

  it('reports the pid of the scsynth it started right after starting it — before anything answers (#40)', () => {
    const started = statements.indexOf('s.bootServerApp(')
    const report = statements.indexOf(
      "if(s.pid.notNil) { nodeAddr.sendMsg('/usyn/scsynthpid', token, s.pid) };",
    )
    expect(report).toBeGreaterThan(started)
    expect(statements.slice(started, report)).not.toContain('doWhenBooted')
  })

  it('stops /quitting the port once its own scsynth has exited: neither its shutdown nor sclang’s own may reach the next holder', () => {
    // Server.quitAll (its own and Main:shutdown's) quits only a server whose sendQuit is true.
    expect(statements).toMatch(
      /ServerQuit\.add\(\{\s*if\(s\.pid\.isNil\) \{ s\.sendQuit = false \};/,
    )
  })
})

describe('buildBootstrap: scsynth file access (#37)', () => {
  const boot = (restrictedDir: string) =>
    buildBootstrap({
      nodePort: 1,
      scsynthPort: 2,
      numOutputChannels: 2,
      token: 't',
      evalFilePath: '/tmp/eval.scd',
      restrictedDir,
      ugenPluginsDir: '/tmp/plugins',
      outputDevice: 'Test Out',
    })

  it('confines scsynth to the dir and everything under it: the path ends in a slash', () => {
    // scsynth's -P check is a plain string prefix: without the slash, `…/audio-x/` would pass.
    expect(boot('/tmp/usyn support/audio')).toContain(
      'opts.restrictedPath = "/tmp/usyn support/audio/".shellQuote;',
    )
    expect(boot('/tmp/usyn support/audio/')).toContain(
      'opts.restrictedPath = "/tmp/usyn support/audio/".shellQuote;',
    )
  })

  it('shell-quotes the dir: sclang splices -P into scsynth’s shell command line as is', () => {
    expect(boot(`/a/it's "here"/audio`)).toContain(
      String.raw`opts.restrictedPath = "/a/it's \"here\"/audio/".shellQuote;`,
    )
  })

  it('sets the restriction before the server is created and booted', () => {
    const code = boot('/tmp/audio')
    expect(code.indexOf('opts.restrictedPath')).toBeGreaterThan(-1)
    expect(code.indexOf('opts.restrictedPath')).toBeLessThan(
      code.indexOf('Server.default = Server('),
    )
  })
})

describe('buildBootstrap: scsynth loads the core UGen plugins only (#37)', () => {
  const CORE = '/Applications/SuperCollider.app/Contents/Resources/plugins'
  const boot = (ugenPluginsDir: string) =>
    buildBootstrap({
      nodePort: 1,
      scsynthPort: 2,
      numOutputChannels: 2,
      token: 't',
      evalFilePath: '/tmp/eval.scd',
      restrictedDir: '/tmp/audio',
      ugenPluginsDir,
      outputDevice: 'Test Out',
    })

  it('names the core plugins dir as scsynth’s one plugin dir (-U, exclusive)', () => {
    expect(boot(CORE)).toContain(`opts.ugenPluginsPath = ["${CORE}"];`)
  })

  it('sets it before the server is created and booted', () => {
    const code = boot(CORE)
    expect(code.indexOf('opts.ugenPluginsPath')).toBeGreaterThan(-1)
    expect(code.indexOf('opts.ugenPluginsPath')).toBeLessThan(
      code.indexOf('Server.default = Server('),
    )
  })

  it('leaves spaces as they are: SuperCollider escapes those itself (formatPathForCmdLine)', () => {
    // Quoting the path as well would leave SuperCollider's backslashes inside the quotes.
    expect(boot('/Users/me/My Apps/SC.app/Contents/Resources/plugins')).toContain(
      'opts.ugenPluginsPath = ["/Users/me/My Apps/SC.app/Contents/Resources/plugins"];',
    )
  })

  it('backslash-escapes every other ASCII character the shell could read as syntax', () => {
    // sclang splices the path into scsynth's shell command line after
    // formatPathForCmdLine, which escapes spaces only. Out of quotes, sh reads `\x` as x.
    const dir = '/a/it\'s "b" $c `d` ~e;f&(g)|h\\i/plugins'
    const forTheShell = '/a/it\\\'s \\"b\\" \\$c \\`d\\` \\~e\\;f\\&\\(g\\)\\|h\\\\i/plugins'
    expect(boot(dir)).toContain(`opts.ugenPluginsPath = ["${escapeScString(forTheShell)}"];`)
  })

  it('leaves letters, digits, / . _ - and non-ASCII characters unescaped', () => {
    expect(boot('/Users/jón/Tónlist_2-x.y/plugins')).toContain(
      'opts.ugenPluginsPath = ["/Users/jón/Tónlist_2-x.y/plugins"];',
    )
  })

  it.each([
    ['a colon: scsynth splits -U into dirs at each one', '/a:b/plugins'],
    ['a newline: the shell would join the two lines', '/a\nb/plugins'],
  ])('refuses a dir with %s', (_why, dir) => {
    expect(() => boot(dir)).toThrow(/UGen plugins dir/)
  })
})

describe('buildSclangConf', () => {
  const conf = buildSclangConf('/Applications/SuperCollider.app/Contents/Resources/SCClassLibrary')

  it('drops the default class paths (both Extensions dirs) and compiles only the core library', () => {
    expect(conf).toContain('excludeDefaultPaths: true\n')
    expect(conf).toContain(
      'includePaths:\n  - "/Applications/SuperCollider.app/Contents/Resources/SCClassLibrary"\n',
    )
    expect(conf).toContain('excludePaths: []\n')
  })

  it('writes the class library path as a YAML double-quoted scalar', () => {
    expect(buildSclangConf('/x/a "b" \\c/SCClassLibrary')).toContain(
      `${String.raw`  - "/x/a \"b\" \\c/SCClassLibrary"`}\n`,
    )
  })
})

describe('buildDeviceBlock: scsynth never opens the default input, the mic (#65)', () => {
  /** The spike's hostile name: every character sh treats specially inside double quotes. */
  const HOSTILE = 'Spike "Q" $HOME \'x\' `echo INJ` \\ end'
  /** sclang's `"name".escapeChar(...)` chain: the shell escape of a name assigned into options. */
  const SHELL_ESCAPE = '.escapeChar($\\\\).escapeChar($").escapeChar($$).escapeChar($`)'
  const defaultMode = buildDeviceBlock(null)
  const pinned = buildDeviceBlock('X')
  /** The block's statements (comments dropped), one per `;`-terminated line. */
  const statements = (block: string) => block.replace(/\/\/[^\n]*/g, '')

  it('holds a pinned name as an escaped sclang string literal, raw for comparisons', () => {
    expect(buildDeviceBlock(HOSTILE)).toContain(
      // sclang's string literal: \" and \\ escaped, $ ' and backtick as they are.
      '~usynWant = "Spike \\"Q\\" $HOME \'x\' `echo INJ` \\\\ end";',
    )
    expect(buildDeviceBlock('Owner’s AirPods Max')).toContain('~usynWant = "Owner’s AirPods Max";')
  })

  it('asks for no device in default mode, and says whether a pinned one is macOS’s default output', () => {
    expect(defaultMode).toContain('~usynWant = nil;')
    expect(defaultMode).toContain('~usynWantIsDefault = false;')
    expect(pinned).toContain('~usynWantIsDefault = false;')
    expect(buildDeviceBlock('X', true)).toContain('~usynWantIsDefault = true;')
  })

  it('picks from what scsynth itself lists, afresh at every bootstrap', () => {
    expect(defaultMode).toContain(
      '~usynPick = ~usynPickDevices.value(~usynWant, ~usynWantIsDefault, ServerOptions.devices, ServerOptions.inDevices, ServerOptions.outDevices);',
    )
  })

  it('compares names with == only (String identity would never match), and escapes no name it compares', () => {
    for (const fn of [
      '~usynHasName',
      '~usynCountName',
      '~usynPickDonor',
      '~usynResolvePin',
      '~usynPickDevices',
    ]) {
      const body = sclangFunction(defaultMode, fn)
      expect(body).not.toMatch(/\.(includes|indexOf|occurrencesOf)\(/)
      expect(body).not.toContain('escapeChar')
    }
  })

  it('donor: output-only, uniquely named, built-in or wired first, never virtual, a unique BlackHole last', () => {
    const donor = sclangFunction(defaultMode, '~usynPickDonor')
    expect(donor).toContain('~usynCountName.value(devices, d) == 1')
    expect(donor).toContain('~usynHasName.value(ins, d).not')
    for (const word of [
      'BlackHole',
      'Loopback',
      'Soundflower',
      'Aggregate',
      'Multi-Output',
      'ZoomAudio',
      'Teams',
      'Background Music',
    ]) {
      expect(donor).toContain(`"${word}"`)
    }
    for (const word of ['Speakers', 'Built-in', 'Headphones', 'Line Out']) {
      expect(donor).toContain(`"${word}"`)
    }
    // The BlackHole fallback has inputs (it is a loopback): only its name must be unique.
    expect(donor).toMatch(/unique\.detect \{ \|d\| d\.find\("BlackHole", true\)\.notNil \}/)
  })

  it('pin: an exact name, else the one distinct name it begins with (legacy names are truncated)', () => {
    const resolve = sclangFunction(defaultMode, '~usynResolvePin')
    expect(resolve).toContain('devices.any { |d| d == want }')
    expect(resolve).toContain('want.beginsWith(d)')
    // Distinct names: a headset's twins are one name, listed twice.
    expect(resolve).toContain('distinct.any { |x| x == d }.not')
    expect(resolve).toContain('if(distinct.size == 1) { distinct[0] } { nil }')
  })

  it('pin outcomes: missing, one device, a duplicate that is the default (→ default mode), a duplicate that is not', () => {
    const pick = sclangFunction(defaultMode, '~usynPickDevices')
    expect(pick).toContain('[\\nodevice, "missing"]')
    expect(pick).toContain('~usynHasName.value(outs, name).not')
    expect(pick).toContain('~usynCountName.value(devices, name) == 1 } } { [\\device, name] }')
    expect(pick).toContain('wantIsDefault.not } } { [\\nodevice, "notSelectable"] }')
    expect(pick).toContain('[\\default, donor]')
    expect(pick).toMatch(/\[\\degraded, "[^"]+"\]/)
  })

  it('pinned single device: opts.device, shell-escaped, then boots', () => {
    expect(pinned).toContain(
      `\\device, { opts.device = ~usynPick[1]${SHELL_ESCAPE}; ~usynBootServer.value },`,
    )
  })

  it('default mode: the donor in, the default output out — two separate statements, then boots', () => {
    expect(pinned).toContain(
      `\\default, { opts.inDevice = ~usynPick[1]${SHELL_ESCAPE}; opts.outDevice = nil; ~usynBootServer.value },`,
    )
  })

  it('never chains setters: `a = b = x` hands scsynth the ServerOptions itself', () => {
    for (const block of [defaultMode, pinned]) {
      for (const line of statements(block).split(';')) {
        expect(line).not.toMatch(/(device|Device)\s*=[^=]*(device|Device)\s*=/)
      }
    }
  })

  it('degraded: no device lines at all, a loud warning, /usyn/degraded to Node, and still boots', () => {
    const branch = /\\degraded, \{([^}]*)\},/.exec(pinned)?.[1] ?? ''
    expect(branch).toContain('.warn;')
    expect(branch).toContain("nodeAddr.sendMsg('/usyn/degraded', token, ~usynPick[1]);")
    expect(branch).toContain('~usynBootServer.value')
    expect(branch).not.toMatch(/Device|device =/)
  })

  it('no usable device: /usyn/nodevice with the reason, and boots nothing', () => {
    const nodevice = /\n {2}\{ "\[usyn\] no usable output device[^\n]*/.exec(pinned)?.[0] ?? ''
    expect(nodevice).toContain(
      'nodeAddr.sendMsg(\'/usyn/nodevice\', token, ~usynWant ? "", ~usynPick[1])',
    )
    expect(nodevice).not.toContain('~usynBootServer')
    expect(pinned.match(/~usynBootServer\.value/g)).toHaveLength(3)
  })

  it('is what the bootstrap runs: scsynth is created and started inside ~usynBootServer only', () => {
    const code = buildBootstrap({
      nodePort: 1,
      scsynthPort: 2,
      numOutputChannels: 2,
      token: 't',
      evalFilePath: '/tmp/eval.scd',
      restrictedDir: '/tmp/audio',
      ugenPluginsDir: '/tmp/plugins',
      outputDevice: HOSTILE,
      outputDeviceIsDefault: true,
    })
    expect(code).toContain(buildDeviceBlock(HOSTILE, true))
    const boot = sclangFunction(code, '~usynBootServer')
    for (const step of ['Server.default = Server(', 's.bootServerApp(', 's.doWhenBooted(']) {
      expect(code.split(step)).toHaveLength(2)
      expect(boot).toContain(step)
    }
    // Defined before the device block that calls it; the device block ends the bootstrap.
    expect(code.indexOf('~usynBootServer = {')).toBeLessThan(code.indexOf('~usynWant = '))
    expect(code.trimEnd().endsWith(`${buildDeviceBlock(HOSTILE, true)}\n)`)).toBe(true)
  })

  it('default mode in the bootstrap: outputDevice null', () => {
    const code = buildBootstrap({
      nodePort: 1,
      scsynthPort: 2,
      numOutputChannels: 2,
      token: 't',
      evalFilePath: '/tmp/eval.scd',
      restrictedDir: '/tmp/audio',
      ugenPluginsDir: '/tmp/plugins',
      outputDevice: null,
    })
    expect(code).toContain(buildDeviceBlock(null))
  })
})
