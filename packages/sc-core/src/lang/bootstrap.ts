import { ENGINES_GROUP, engineGroupIds } from '../server/layout.js'
import { EVAL_REPLY_STATUS, escapeScString } from './eval-protocol.js'

/**
 * The sclang side of every protocol in the system. Written to a .scd file and
 * passed to sclang as its file argument — sclang executes it after the class
 * library compiles and stays resident. SC 3.14's terminal client ignores piped
 * stdin entirely (verified empirically), so ALL control flows over OSC to
 * sclang's own UDP port, authenticated by a token drawn afresh on every boot —
 * in BOTH directions. sclang's control OSCdefs also take Node's socket as their
 * srcID, so a datagram from any other address or port is dropped before the
 * token is compared. Node accepts a reply only from loopback, from the port
 * sclang proved it holds, with the token first (lang-auth.ts); meters come from
 * scsynth and are accepted from the scsynth port only (ScServer), until
 * /usyn/serverdied says that port is free for anyone. What this does not stop —
 * same-user co-binds, and scsynth's own command port, which takes any command
 * from any local process (its file commands confined to the audio dir by `-P`,
 * see `restrictedDir`, and its UGen plugins to the core ones by `-U`, see
 * `ugenPluginsDir`) — is in the README's Security notes:
 *
 *   → sclang: /usyn/evalfile [token, id]              interpret the scratch eval file
 *   → sclang: /usyn/record   [token, id, path, dur]   record master output to WAV
 *   → sclang: /usyn/shutdown [token]                  graceful quit
 *   ← Node:   /usyn/scsynthpid [token, pid]          the scsynth this boot just started (#40)
 *   ← Node:   /usyn/ready    [token, scsynthPort, scsynthPid, masterNodeId, resourceDir]
 *   ← Node:   /usyn/bootfailed [token]          the scsynth this boot started ended before it booted
 *   ← Node:   /usyn/nodevice [token, want]        no output device matches the one asked for; nothing booted (#65)
 *   ← Node:   /usyn/eval     [token, id, status, text]  status: EVAL_REPLY_STATUS (eval-protocol.ts)
 *   ← Node:   /usyn/master   [token, nodeId, era]     node tree (re)built: boot + after CmdPeriod
 *   ← Node:   /usyn/cmdperiod [token, era]           a CmdPeriod began (before its /clearSched); era: the one its rebuild reports
 *   ← Node:   /usyn/recstarted [token, id]            the recorder is running
 *   ← Node:   /usyn/recdone  [token, id, path]
 *   ← Node:   /usyn/serverdied [token]          scsynth quit or died (ServerQuit); session → crashed
 *   ← Node:   /usyn/meter    [nodeId, replyId, peak/rms pairs]  (scsynth → notified client)
 *
 * Eval code travels via the scratch file (not OSC args): no UDP size ceiling,
 * and incoming OSC strings intern as sclang Symbols forever — a fixed file
 * path interns exactly once. Syntax errors don't raise in sclang (`.compile`
 * returns nil), so the wrapper reports them explicitly.
 *
 * `~usynSpawnTree` builds the node tree of server/layout.ts — the engines
 * parent after group 1, one child group per engine, `usyn-master` at the root
 * tail — on boot and, via ServerTree, after every CmdPeriod. It syncs before it
 * sends `/usyn/master`, so that message means "the tree is on the server"; its
 * `era` is CmdPeriod.era as the rebuild began, so Node can tell the rebuild
 * that follows a given CmdPeriod from an earlier one still in flight (a Node
 * `/sync` can't: ServerTree runs in an AppClock fork).
 *
 * Other sessions on the machine (#39): sclang boots the scsynth on the port
 * the session leased, and touches no other. It skips Server:boot's ping — which
 * /quits any scsynth already answering on the port — and never adopts one: it
 * asks the port nothing until the scsynth it started holds it (#40), and if
 * that scsynth ends before the boot is done (it can't bind a port someone
 * holds), it sends /usyn/bootfailed instead of /usyn/ready, and once that
 * process is gone nothing sends /quit to the port again.
 */
export interface BootstrapParams {
  readonly nodePort: number
  readonly scsynthPort: number
  readonly numOutputChannels: number
  readonly token: string
  readonly evalFilePath: string
  /**
   * scsynth's whole file world (`-P`): every file command — /b_write (recording),
   * /b_read*, /b_allocRead*, /d_load* — is confined under it. scsynth does not
   * refuse a path outside it; it re-roots it inside and drops `..`, so it then
   * names nothing. Nothing in it may be read as code or config by anyone.
   */
  readonly restrictedDir: string
  /**
   * The one dir scsynth loads UGen plugins from (`-U`, which is exclusive): the
   * install's core plugins dir (`ugenPluginsDirFor`). scsynth then loads none
   * from the system or user Extensions dir or SC_PLUGIN_PATH. Their native code
   * would run inside scsynth and could open files without `-P`'s check (README,
   * Security notes).
   */
  readonly ugenPluginsDir: string
  /**
   * The one device scsynth opens, for output and (with no channels) input:
   * never the default input — the mic — which scsynth opens otherwise
   * (`buildDeviceBlock`, #65).
   */
  readonly outputDevice: string
}

/**
 * The sclang that picks scsynth's audio device and boots (#65). One explicit
 * device for both directions — `opts.device` — or scsynth opens the default
 * input, the mic, whenever the in and out devices differ, `numInputBusChannels`
 * 0 or not; a Bluetooth headset's mic forces it into 24 kHz call mode. Never
 * `opts.inDevice = opts.outDevice = x`: a setter returns its receiver, so the
 * first one gets the ServerOptions.
 *
 * The name is matched against `ServerOptions.outDevices` in sclang: exactly,
 * else the one device the name begins with (macOS truncates the legacy name
 * scsynth matches by UTF-8 bytes: "Owner’s iPhone Micropho"). scsynth falls
 * back to the default devices, mic included, on a name it can't find, so
 * nothing boots then: /usyn/nodevice tells Node. The matched name is
 * shell-escaped last: sclang wraps it in double quotes for `-H` (String.quote,
 * no escaping) and runs scsynth through sh, so `\ " $` and backtick would
 * otherwise be shell syntax — a device name is whatever a Bluetooth or USB
 * device advertises.
 *
 * Runs at the bootstrap's end, where `opts`, `nodeAddr`, `token` and
 * `~usynBootServer` exist. One pure function, so the match can change alone.
 */
export function buildDeviceBlock(device: string): string {
  return `~usynWant = "${escapeScString(device)}";
~usynDev = ServerOptions.outDevices.detect { |d| d == ~usynWant } ?? {
  var candidates = ServerOptions.outDevices.select { |d| d.size > 0 and: { ~usynWant.beginsWith(d) } };
  if(candidates.size == 1) { candidates[0] } { nil }
};
if(~usynDev.isNil) {
  "[usyn] no output device matches %; scsynth not booted. Output devices: %".format(~usynWant.quote, ServerOptions.outDevices).warn;
  nodeAddr.sendMsg('/usyn/nodevice', token, ~usynWant);
} {
  opts.device = ~usynDev.escapeChar($\\\\).escapeChar($").escapeChar($$).escapeChar($\`);
  ~usynBootServer.value;
};`
}

/**
 * `dir` as sclang must hold it for `ServerOptions.ugenPluginsPath`. sclang
 * splices it into scsynth's shell command line after
 * `Platform.formatPathForCmdLine`, which escapes spaces and nothing else
 * (3.14.1, Unix: `path.escapeChar($ )`); so every other ASCII character but a
 * letter, digit, `/`, `.`, `_` or `-` gets a backslash here, which out of quotes
 * makes sh read it as itself. Non-ASCII characters are no shell syntax and stay
 * as they are. A colon can't be passed at all — scsynth splits
 * `-U` into dirs at each one — and neither can a newline, which a backslash
 * would only join to the next line.
 */
function ugenPluginsPathForSclang(dir: string): string {
  if (/[:\n]/.test(dir)) {
    throw new Error(`UGen plugins dir ${JSON.stringify(dir)} has a colon or newline in it`)
  }
  return dir.replace(/[^A-Za-z0-9 /._\-\u0080-\uffff]/g, '\\$&')
}

export function buildBootstrap(params: BootstrapParams): string {
  const { nodePort, scsynthPort, numOutputChannels } = params
  const token = escapeScString(params.token)
  const evalFilePath = escapeScString(params.evalFilePath)
  // scsynth's -P check is a plain string prefix: without the slash, a sibling
  // such as `<dir>-x/` would pass too.
  const restrictedPath = escapeScString(
    params.restrictedDir.endsWith('/') ? params.restrictedDir : `${params.restrictedDir}/`,
  )
  const ugenPluginsPath = escapeScString(ugenPluginsPathForSclang(params.ugenPluginsDir))
  // One /g_new: the parent after group 1 (addAfter = 3), each engine group at its tail (1).
  const treeGroups = [
    `${ENGINES_GROUP}, 3, 1`,
    ...engineGroupIds().map((id) => `${id}, 1, ${ENGINES_GROUP}`),
  ].join(', ')
  return `(
var nodeAddr = NetAddr("127.0.0.1", ${nodePort});
var token = "${token}";
var evalPath = "${evalFilePath}";
var numOut = ${numOutputChannels};
var opts;

~usynAddr = nodeAddr;
~usynVolumeDb = 0.0;
~usynGuard = { |msg| msg[1].asString == token };

OSCdef(\\usynEvalFile, { |msg|
  var id, code, func, result, emsg;
  if(~usynGuard.value(msg)) {
    id = msg[2].asString;
    try {
      code = File.readAllString(evalPath);
      func = code.compile;
      if(func.isNil) {
        nodeAddr.sendMsg('/usyn/eval', token, id, ${EVAL_REPLY_STATUS.syntaxError}, "syntax error — see the post log for details");
      } {
        result = func.value;
        nodeAddr.sendMsg('/usyn/eval', token, id, ${EVAL_REPLY_STATUS.ok}, result.asString.keep(8000));
      };
    } { |err|
      emsg = if(err.respondsTo(\\errorString)) { err.errorString } { err.asString };
      nodeAddr.sendMsg('/usyn/eval', token, id, ${EVAL_REPLY_STATUS.error}, emsg.asString.keep(8000));
    };
  };
}, '/usyn/evalfile', nodeAddr).permanent_(true);

OSCdef(\\usynRecord, { |msg|
  var id, path, dur;
  if(~usynGuard.value(msg)) {
    id = msg[2].asString;
    path = msg[3].asString;
    dur = msg[4].asFloat;
    fork {
      var startWait = 0, stopWait = 0;
      Server.default.record(path, 0, numOut, duration: dur);
      // Anchor on the recorder's actual state: prepareForRecord (buffer alloc +
      // def sync) can take time under load, and reporting done before the WAV
      // is closed hands the analyzer a half-written file.
      while { Server.default.recorder.isRecording.not and: { startWait < 10 } } {
        0.01.wait; startWait = startWait + 0.01;
      };
      if(Server.default.recorder.isRecording) {
        nodeAddr.sendMsg('/usyn/recstarted', token, id);
      };
      while { Server.default.recorder.isRecording and: { stopWait < (dur + 10) } } {
        0.1.wait; stopWait = stopWait + 0.1;
      };
      0.3.wait;
      nodeAddr.sendMsg('/usyn/recdone', token, id, path);
    };
  };
}, '/usyn/record', nodeAddr).permanent_(true);

OSCdef(\\usynShutdown, { |msg|
  if(~usynGuard.value(msg)) {
    fork {
      Server.quitAll;
      0.3.wait;
      0.exit;
    };
  };
}, '/usyn/shutdown', nodeAddr).permanent_(true);

~usynSpawnTree = {
  var era = CmdPeriod.era;
  var server = Server.default;
  server.sendMsg('/g_new', ${treeGroups});
  ~usynMaster = Synth.tail(RootNode(server), "usyn-master", [\\volumeDb, ~usynVolumeDb]);
  server.sync;
  nodeAddr.sendMsg('/usyn/master', token, ~usynMaster.nodeID, era);
};

opts = ServerOptions.new;
opts.numOutputBusChannels = numOut;
opts.numInputBusChannels = 0;
opts.maxLogins = 4;
// Additive's 32 partials outgrow the default 64 wire buffers; delay lines need RT memory (KB).
opts.numWireBufs = 256;
opts.memSize = 65536;
opts.bindAddress = "127.0.0.1";
// sclang splices this into scsynth's shell command line unquoted.
opts.restrictedPath = "${restrictedPath}".shellQuote;
// The core UGen plugins and no others (-U is exclusive). Escaped for the shell already.
opts.ugenPluginsPath = ["${ugenPluginsPath}"];

// Creates and boots scsynth; run by the device block at the end, once the device is set.
~usynBootServer = {
Server.default = Server(\\usyn, NetAddr("127.0.0.1", ${scsynthPort}), opts);
s = Server.default;
s.recHeaderFormat = "wav";
s.recSampleFormat = "float";

ServerQuit.add({
  // Our scsynth's process has exited (Server:prOnServerProcessExit cleared its
  // pid): the port is anyone's now. Server.quitAll — /usyn/shutdown's, and
  // sclang's own on exit (Main:shutdown) — /quits only a server whose
  // sendQuit is true, so it must not reach whoever holds the port next.
  if(s.pid.isNil) { s.sendQuit = false };
  nodeAddr.sendMsg('/usyn/serverdied', token);
});

// The scsynth this boot started ended before the boot was done: it never binds
// a port another process holds (it exits), or it failed to start. Say so, so
// Node fails the boot now; go no further, and adopt nothing that answers on
// the port in its place.
~usynBootDone = false;
~usynBootFailed = {
  if(~usynBootDone.not) {
    ~usynBootDone = true;
    s.sendQuit = false;
    nodeAddr.sendMsg('/usyn/bootfailed', token);
  };
};
s.addDependant({ |server, what| if(what == \\serverRunning and: { ~usynStarted == true } and: { s.pid.isNil }) { ~usynBootFailed.value } });

// Server:boot without its prPingApp: that sends /sync to the port first and,
// if anything answers within 0.25 s, /quits it and boots again — another
// session's scsynth (#39). This boots our own scsynth and nothing else.
s.statusWatcher.serverBooting = true;
s.statusWatcher.doWhenBooted({ s.statusWatcher.serverBooting = false; s.bootInit }, onFailure: false);

// Only our own scsynth's answers boot this server (#40). It binds the port
// only once its plugins are loaded, and anything that took the port meanwhile
// answers /status just as well — sclang would hand it its boot (the default
// defs, the node tree, ours), then report it ready. So nothing is sent to the
// port — the status watcher, the one thing that asks it, doesn't start — until
// lsof finds the port open in our scsynth's own process; if that process ends
// first, the boot failed. With no lsof installed this can't be told: that is
// posted, and the watcher starts at once, as before. An lsof that runs but
// can't list sockets (a sandbox, a policy) fails every query, which would read
// as "not yet" until the boot timed out (#40 review): so it is first asked for
// the one socket it must find — sclang's own lang port, in sclang's own
// process — and, failing that, treated as missing.
~usynLsof = ["/usr/sbin/lsof", "/usr/bin/lsof"].detect { |path| File.exists(path) };
~usynHoldsPort = {
  ("% -nP -w -a -p % -iUDP:% >/dev/null 2>&1".format(~usynLsof, s.pid, s.addr.port)).systemCmd == 0
};
~usynLsofWorks = {
  ~usynLsof.notNil and: {
    ("% -nP -w -a -p % -iUDP:% >/dev/null 2>&1".format(~usynLsof, thisProcess.pid, NetAddr.langPort)).systemCmd == 0
  }
};
~usynWatchOwnPort = {
  if(~usynLsofWorks.value.not) {
    "[usyn] lsof missing or unable to list sockets: can't confirm the scsynth on port % is the one this boot started".format(s.addr.port).warn;
    s.statusWatcher.startAliveThread;
  } {
    fork {
      while { s.pid.notNil and: { ~usynHoldsPort.value.not } } { 0.1.wait };
      if(s.pid.isNil) { ~usynBootFailed.value } { s.statusWatcher.startAliveThread };
    };
  };
};
s.bootServerApp(~usynWatchOwnPort);
~usynStarted = true;
// On record in Node before the boot is done: a sclang that dies before ready
// must not leave this scsynth running unrecorded (#40).
if(s.pid.notNil) { nodeAddr.sendMsg('/usyn/scsynthpid', token, s.pid) };

s.doWhenBooted({
  if(s.pid.isNil) { ~usynBootFailed.value } { fork {
    SynthDef("usyn-master", { |volumeDb = 0|
      var sig = In.ar(0, numOut);
      sig = sig * volumeDb.dbamp;
      // Speaker/ear protection. Ceiling 0.99 sits below the analyzer's clip
      // threshold, so master-path recordings never report clipped — by design.
      sig = Limiter.ar(sig, 0.99);
      SendPeakRMS.kr(sig, 20, 3, '/usyn/meter');
      ReplaceOut.ar(0, sig);
    }).add;
    SynthDef("usyn-test-tone", { |freq = 440, amp = 0.2, gate = 1, pan = 0|
      var env = EnvGen.kr(Env.asr(0.01, 1, 0.3), gate, doneAction: 2);
      var sig = SinOsc.ar(freq) * amp * env;
      Out.ar(0, Pan2.ar(sig, pan));
    }).add;
    // The live display's tap (#38, server/scope-tap.ts), placed right after the
    // master: the mono mix of what the speakers get, into a ring of
    // BufFrames - 1 samples, and the index of the newest one into the last
    // frame — so one /b_getn of the buffer (served between two blocks) unrolls
    // without a seam. Audio-rate phase on both writes: the slot holds the index
    // of the block's last sample, not its first.
    SynthDef("usyn-scope-tap", { |buf = 0|
      var frames = BufFrames.kr(buf) - 1;
      var sig = Mix(In.ar(0, numOut)) / numOut;
      var phase = Phasor.ar(0, 1, 0, frames);
      BufWr.ar(sig, buf, phase, 1);
      BufWr.ar(phase, buf, K2A.ar(frames), 1);
    }).add;
    s.sync;
    ~usynSpawnTree.value;
    ServerTree.add(~usynSpawnTree);
    // CmdPeriod.run calls its objects before Server.freeAll sends /clearSched:
    // Node marks which scheduled notes that /clearSched will drop (#54 review).
    CmdPeriod.add({ nodeAddr.sendMsg('/usyn/cmdperiod', token, CmdPeriod.era + 1) });
    // Ready names the scsynth this boot started, so it must still be running.
    if(s.pid.isNil) { ~usynBootFailed.value } {
      ~usynBootDone = true;
      nodeAddr.sendMsg('/usyn/ready', token, s.addr.port, s.pid, ~usynMaster.nodeID, Platform.resourceDir);
    };
  } };
});
};

${buildDeviceBlock(params.outputDevice)}
)`
}

/**
 * Minimal sclang_conf.yaml: the core class library and nothing else.
 * `excludeDefaultPaths` drops SuperCollider's default class paths — the core
 * library and the system and user Extensions dirs — so the core library comes
 * back by name (`classLibraryDir`, see find-sc.ts). The user's quarks, listed
 * in their own conf, stay out too. The startup files are another matter: the
 * session gives sclang a HOME of its own and no XDG dirs (README, Security
 * notes; #37).
 */
export function buildSclangConf(classLibraryDir: string): string {
  // A JSON string is a valid YAML double-quoted scalar.
  return [
    'includePaths:',
    `  - ${JSON.stringify(classLibraryDir)}`,
    'excludePaths: []',
    'excludeDefaultPaths: true',
    'postInlineWarnings: false',
    '',
  ].join('\n')
}
