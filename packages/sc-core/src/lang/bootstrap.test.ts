import { describe, expect, it } from 'vitest'
import { ENGINES_GROUP, engineGroupIds } from '../server/layout.js'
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
    ]) {
      expect(code).toContain(`'${address}'`)
    }
  })

  it('sends the token as the first argument of every reply to Node', () => {
    const sends = code.match(/nodeAddr\.sendMsg\([^\n]*/g) ?? []
    // nodevice, scsynthpid, ready, bootfailed, master, cmdperiod, recstarted, recdone, serverdied, and eval's ok / error / syntax-error replies
    expect(sends).toHaveLength(12)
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

  it('spawns the engines parent after group 1 and the engine groups inside it, in rail order', () => {
    const children = engineGroupIds()
      .map((id) => `, ${id}, 1, ${ENGINES_GROUP}`)
      .join('')
    expect(sclangFunction(code, '~usynSpawnTree')).toContain(
      `server.sendMsg('/g_new', ${ENGINES_GROUP}, 3, 1${children});`,
    )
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

describe('buildDeviceBlock: scsynth opens one explicit output device and no mic (#65)', () => {
  /** The spike's hostile name: every character sh treats specially inside double quotes. */
  const HOSTILE = 'Spike "Q" $HOME \'x\' `echo INJ` \\ end'

  it('holds the wanted name as an escaped sclang string literal', () => {
    expect(buildDeviceBlock(HOSTILE)).toContain(
      // sclang's string literal: \" and \\ escaped, $ ' and backtick as they are.
      '~usynWant = "Spike \\"Q\\" $HOME \'x\' `echo INJ` \\\\ end";',
    )
  })

  it('passes a typographic apostrophe through untouched (macOS names it “Owner’s …”)', () => {
    expect(buildDeviceBlock('Owner’s AirPods Max')).toContain('~usynWant = "Owner’s AirPods Max";')
  })

  it('matches against scsynth’s output devices: the exact name first, else the one device the name begins with', () => {
    const block = buildDeviceBlock('X')
    expect(block).toContain(
      '~usynDev = ServerOptions.outDevices.detect { |d| d == ~usynWant } ?? {',
    )
    // macOS truncates the legacy device name by UTF-8 bytes: "Owner’s iPhone Micropho".
    expect(block).toContain(
      'var candidates = ServerOptions.outDevices.select { |d| d.size > 0 and: { ~usynWant.beginsWith(d) } };',
    )
    expect(block).toContain('if(candidates.size == 1) { candidates[0] } { nil }')
  })

  it('sets the device for both directions with opts.device, shell-escaped for scsynth’s sh command line', () => {
    // String.quote adds no escaping and unixCmd runs it through sh: escape \ first, then " $ `.
    expect(buildDeviceBlock('X')).toContain(
      'opts.device = ~usynDev.escapeChar($\\\\).escapeChar($").escapeChar($$).escapeChar($`);',
    )
  })

  it('never chains the per-direction setters: `a = b = x` hands scsynth the ServerOptions itself', () => {
    const block = buildDeviceBlock('X')
    expect(block).not.toMatch(/inDevice|outDevice\s*=/)
    expect(block.match(/opts\.device =/g)).toHaveLength(1)
  })

  it('reports a name no output device matches as /usyn/nodevice, and boots nothing then', () => {
    const block = buildDeviceBlock('X')
    const branch = /if\(~usynDev\.isNil\) \{([^}]*)\} \{([^}]*)\};/.exec(block)
    expect(branch).not.toBeNull()
    const [, missing, found] = branch as RegExpExecArray
    expect(missing).toContain("nodeAddr.sendMsg('/usyn/nodevice', token, ~usynWant);")
    expect(missing).not.toContain('~usynBootServer')
    expect(found).toContain('opts.device =')
    expect(found).toContain('~usynBootServer.value;')
    expect(found.indexOf('opts.device =')).toBeLessThan(found.indexOf('~usynBootServer.value;'))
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
    })
    expect(code).toContain(buildDeviceBlock(HOSTILE))
    const boot = sclangFunction(code, '~usynBootServer')
    for (const step of ['Server.default = Server(', 's.bootServerApp(', 's.doWhenBooted(']) {
      expect(code.split(step)).toHaveLength(2)
      expect(boot).toContain(step)
    }
    // Defined before the device block that calls it; the device block ends the bootstrap.
    expect(code.indexOf('~usynBootServer = {')).toBeLessThan(code.indexOf('~usynWant = '))
    expect(code.trimEnd().endsWith(`${buildDeviceBlock(HOSTILE)}\n)`)).toBe(true)
  })
})
