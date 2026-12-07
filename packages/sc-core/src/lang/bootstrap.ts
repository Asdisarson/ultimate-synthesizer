import { ENGINE_IDS } from '../engines/catalog.js'
import { LIMITER_CEILING, MASTER_LIMITER_DUR } from '../engines/mix/limiter.js'
import { DEFAULT_MASTER_SECTION } from '../engines/mix/master.js'
import { DELAY_RETURN, DRIVE_RETURN, REVERB_RETURN } from '../engines/mix/returns.js'
import {
  benchBusFor,
  ENGINE_BUS_CHANNELS,
  engineBusFor,
  MAX_LOGINS,
  returnBusFor,
} from '../server/allocators.js'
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
import {
  LOUDNESS_METER_ADDRESS,
  PRE_LIMITER_METER_ADDRESS,
  STRIP_METER_ADDRESS,
} from '../server/sc-server.js'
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
 *   ← Node:   /usyn/nodevice [token, want, reason]  no usable output device (missing | notSelectable); nothing booted (#65)
 *   ← Node:   /usyn/degraded [token, reason]      no donor device: booting on the system defaults (#65)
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
 * tail, then the recorder's and the click's groups behind it (#133) — on boot and, via ServerTree, after every CmdPeriod. It syncs before it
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
   * The output device pinned for this boot, or null for macOS's default
   * output. Either way scsynth never opens the default input — the mic
   * (`buildDeviceBlock`, #65).
   */
  readonly outputDevice: string | null
  /** Whether the pinned device is macOS's default output now (Node asks system_profiler). */
  readonly outputDeviceIsDefault?: boolean
}

/** Names of virtual devices: never a donor of the first choice (a BlackHole is the last resort). */
export const VIRTUAL_DEVICE_WORDS: readonly string[] = [
  'BlackHole',
  'Loopback',
  'Soundflower',
  'Aggregate',
  'Multi-Output',
  'ZoomAudio',
  'Teams',
  'Background Music',
]
/** Names of built-in or wired outputs: the donors tried first. */
export const WIRED_DEVICE_WORDS: readonly string[] = [
  'Speakers',
  'Built-in',
  'Headphones',
  'Line Out',
]

const scWords = (words: readonly string[]) =>
  `[${words.map((word) => `"${escapeScString(word)}"`).join(', ')}]`

/**
 * The sclang that picks scsynth's audio devices and boots (#65).
 *
 * scsynth opens the default input — the mic — whenever its input device is
 * unset, `numInputBusChannels` 0 or not, and a Bluetooth headset's mic drops
 * it into 24 kHz call mode. So the input side is always named:
 *
 * - **Default mode** (`device` null): `inDevice` = a *donor*, an output-only
 *   device with a unique name (it opens with no input streams), and
 *   `outDevice` = nil, which scsynth resolves to macOS's default output by its
 *   HAL id — immune to a headset listing two devices under one name. Donors:
 *   a built-in or wired output first, then any other non-virtual one, then a
 *   uniquely named BlackHole (it has inputs, but virtual ones). None: the
 *   degraded boot, no device lines at all (the mic may open), a loud warning
 *   and /usyn/degraded to Node.
 * - **Pinned mode**: the name is resolved against `ServerOptions.devices` —
 *   exactly, else the one distinct name it begins with (the legacy names
 *   scsynth matches by are truncated by the UTF-8 bytes of `’`). One device
 *   of that name: `opts.device`, both directions. Two (a Bluetooth headset's
 *   input and output twins): scsynth would take whichever it lists first, so
 *   default mode when that headset is macOS's default output (`isDefault`,
 *   Node's knowledge), else /usyn/nodevice `notSelectable`. No output of that
 *   name: /usyn/nodevice `missing`. Nothing boots on /usyn/nodevice.
 *
 * Never `a = b = x` setters (a setter returns its receiver, so `a` gets the
 * ServerOptions): every assignment is its own statement. Names are compared
 * raw, with `==` (String identity never matches); the one assigned into
 * options is shell-escaped last: sclang wraps it in double quotes for `-H`
 * (String.quote, no escaping) and runs scsynth through sh, so `\ " $` and
 * backtick would be shell syntax — a device name is whatever a Bluetooth or
 * USB device advertises.
 *
 * The pick is a set of `~` functions over lists passed in, so a booted session
 * can run them on any device list (session.device.integration.test.ts).
 * Runs at the bootstrap's end, where `opts`, `nodeAddr`, `token` and
 * `~usynBootServer` exist; no `var` here (only a block's start may declare one).
 */
export function buildDeviceBlock(device: string | null, isDefault = false): string {
  const want = device === null ? 'nil' : `"${escapeScString(device)}"`
  return `~usynHasName = { |list, name| list.any { |d| d == name } };
~usynCountName = { |list, name| list.count { |d| d == name } };
~usynPickDonor = { |devices, ins, outs|
  var unique = outs.select { |d| d.size > 0 and: { ~usynCountName.value(devices, d) == 1 } };
  var real = unique.select { |d| ~usynHasName.value(ins, d).not and: { ${scWords(VIRTUAL_DEVICE_WORDS)}.any { |v| d.find(v, true).notNil }.not } };
  real.detect { |d| ${scWords(WIRED_DEVICE_WORDS)}.any { |w| d.find(w, true).notNil } } ?? { real.first } ?? { unique.detect { |d| d.find("BlackHole", true).notNil } }
};
~usynResolvePin = { |want, devices|
  var distinct = [];
  if(devices.any { |d| d == want }) { want } {
    devices.do { |d| if(d.size > 0 and: { want.beginsWith(d) } and: { distinct.any { |x| x == d }.not }) { distinct = distinct.add(d) } };
    if(distinct.size == 1) { distinct[0] } { nil }
  }
};
~usynPickDevices = { |want, wantIsDefault, devices, ins, outs|
  var name = if(want.isNil) { nil } { ~usynResolvePin.value(want, devices) };
  var donor;
  case
  { want.notNil and: { name.isNil or: { ~usynHasName.value(outs, name).not } } } { [\\nodevice, "missing"] }
  { want.notNil and: { ~usynCountName.value(devices, name) == 1 } } { [\\device, name] }
  { want.notNil and: { wantIsDefault.not } } { [\\nodevice, "notSelectable"] }
  { donor = ~usynPickDonor.value(devices, ins, outs); donor.notNil } { [\\default, donor] }
  { true } { [\\degraded, "no output-only device to hold scsynth's input side"] }
};
~usynWant = ${want};
~usynWantIsDefault = ${isDefault ? 'true' : 'false'};
~usynPick = ~usynPickDevices.value(~usynWant, ~usynWantIsDefault, ServerOptions.devices, ServerOptions.inDevices, ServerOptions.outDevices);
"[usyn] audio devices: %; pick: %".format(ServerOptions.devices, ~usynPick).postln;
switch(~usynPick[0],
  \\device, { opts.device = ~usynPick[1].escapeChar($\\\\).escapeChar($").escapeChar($$).escapeChar($\`); ~usynBootServer.value },
  \\default, { opts.inDevice = ~usynPick[1].escapeChar($\\\\).escapeChar($").escapeChar($$).escapeChar($\`); opts.outDevice = nil; ~usynBootServer.value },
  \\degraded, { "[usyn] % — scsynth boots on the system defaults and may open the default input (the mic)".format(~usynPick[1]).warn; nodeAddr.sendMsg('/usyn/degraded', token, ~usynPick[1]); ~usynBootServer.value },
  { "[usyn] no usable output device for % (%); scsynth not booted. Devices: %".format(~usynWant.asString.quote, ~usynPick[1], ServerOptions.devices).warn; nodeAddr.sendMsg('/usyn/nodevice', token, ~usynWant ? "", ~usynPick[1]) }
);`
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
  // One /g_new: the parent after group 1 (addAfter = 3), each engine group at
  // its tail (1), the strips' and returns' groups after it (#87, #91), and the
  // modulation group right before it (addBefore = 2, #92).
  const treeGroups = [
    `${ENGINES_GROUP}, 3, 1`,
    ...engineGroupIds().map((id) => `${id}, 1, ${ENGINES_GROUP}`),
    `${STRIPS_GROUP}, 3, ${ENGINES_GROUP}`,
    `${RETURNS_GROUP}, 3, ${STRIPS_GROUP}`,
    // The returns' insert chains at the head of RETURNS, the master's right after it (#190).
    `${RETURN_INSERTS_GROUP}, 0, ${RETURNS_GROUP}`,
    `${MASTER_INSERTS_GROUP}, 3, ${RETURNS_GROUP}`,
    `${MODULATION_GROUP}, 2, ${ENGINES_GROUP}`,
    // The Bench's group right after STRIPS (#231): placed last, so the returns' group, also
    // added after STRIPS above, ends up behind it.
    `${BENCH_GROUP}, 3, ${STRIPS_GROUP}`,
  ].join(', ')
  // Each engine's channel strip, one node per engine at the strips' tail, in
  // rail order, reading the bus Node sends as every voice's `out`. A strip
  // starts silent (on 0): the rack sends every strip its state once the tree
  // is built, so a muted one never sounds on a rebuilt tree (#88).
  const layout = { numOut: numOutputChannels, numIn: BOOT_INPUT_CHANNELS }
  const strips = stripNodeIds()
    .map(
      (id, i) =>
        `  server.sendMsg('/s_new', "usyn-strip", ${id}, 1, ${STRIPS_GROUP}, \\bus, ${engineBusFor(layout, i)}, \\on, 0, \\meterId, ${i});`,
    )
    .join('\n')
  const stripOut = numOutputChannels < ENGINE_BUS_CHANNELS ? 'Mix(sig)' : 'sig'
  // The returns' buses (#91), constants of the strip def like numOut.
  const reverbBus = returnBusFor(layout, ENGINE_IDS.length, REVERB_RETURN)
  const delayBus = returnBusFor(layout, ENGINE_IDS.length, DELAY_RETURN)
  const driveBus = returnBusFor(layout, ENGINE_IDS.length, DRIVE_RETURN)
  // The Bench's bus (#237): each strip's `toBench` moves its engine from the mix onto it.
  const benchBus = benchBusFor(layout, ENGINE_IDS.length)
  const masterControls = Object.entries(DEFAULT_MASTER_SECTION)
    .map(([name, value]) => `${name} = ${value}`)
    .join(', ')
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
      Server.default.record(path, 0, numOut, ${RECORDER_GROUP}, dur);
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
${strips}
  ~usynMaster = Synth.tail(RootNode(server), "usyn-master", [\\volumeDb, ~usynVolumeDb]);
  // The recorder's group, then the click's (#133): the recording reads bus 0 before the click is added to it.
  server.sendMsg('/g_new', ${RECORDER_GROUP}, 1, 0, ${CLICK_GROUP}, 1, 0);
  server.sync;
  nodeAddr.sendMsg('/usyn/master', token, ~usynMaster.nodeID, era);
};

opts = ServerOptions.new;
opts.numOutputBusChannels = numOut;
opts.numInputBusChannels = ${BOOT_INPUT_CHANNELS};
opts.maxLogins = ${MAX_LOGINS};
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
    // The master section (#89): a 3-band EQ and a glue compressor, stereo-linked
    // (one gain, from the louder channel), then the volume and the limiter. The
    // meter reads after all of it: what is heard and recorded. Every setting
    // starts transparent (flat EQ, ratio 1); Node sends the rest on each tree.
    SynthDef("usyn-master", { |volumeDb = 0, mono = 0, ${masterControls}|
      var sig = In.ar(0, numOut).asArray;
      // A corner never nears Nyquist, whatever rate the device runs at.
      var maxHz = SampleRate.ir * 0.45;
      var loudBlock, loudWeight, loudPower, loudMean, loudOver;
      var mid, side;
      sig = BLowShelf.ar(sig, lowHz.lag(0.05).min(maxHz), 1, lowDb.lag(0.05));
      sig = BPeakEQ.ar(sig, midHz.lag(0.05).min(maxHz), 1, midDb.lag(0.05));
      sig = BHiShelf.ar(sig, highHz.lag(0.05).min(maxHz), 1, highDb.lag(0.05));
      sig = Compander.ar(sig, sig.abs.reduce(\\max), compThresholdDb.lag(0.05).dbamp, 1,
        compRatio.lag(0.05).reciprocal, compAttackMs * 0.001, compReleaseMs * 0.001)
        * compMakeupDb.lag(0.05).dbamp;
      sig = sig * volumeDb.dbamp;
      // Width (#188): the side signal scaled, 0 to 2, on the first two
      // channels. The mono check takes the side out whatever the width: a
      // listening aid the session switches, never a stored setting. Before
      // the limiter, so the ceiling holds at any width.
      if(sig.size >= 2) {
        mid = (sig[0] + sig[1]) * 0.5;
        side = (sig[0] - sig[1]) * 0.5 * width.lag(0.05) * (1 - mono.lag(0.02));
        sig = [mid + side, mid - side] ++ sig.copyToEnd(2);
      };
      // Speaker/ear protection. Ceiling 0.99 sits below the analyzer's clip
      // threshold, so master-path recordings never report clipped — by design.
      // The tap before it (#183): a peak over the ceiling is the limiter working.
      // Sent before the master's own reply, so Node folds it into that frame.
      // Its peak falls fast (0.1, not the meters' 3): the light goes out when
      // the limiting does, not seconds after.
      SendPeakRMS.kr(sig, 20, 0.1, '${PRE_LIMITER_METER_ADDRESS}');
      sig = Limiter.ar(sig, ${LIMITER_CEILING}, ${MASTER_LIMITER_DUR});
      // Loudness (#184) of what is heard: BS.1770's K-weighting (a +4 dB high
      // shelf at 1682 Hz, then a 38 Hz high-pass), the channels' mean squares
      // summed, over the last 400 ms and the last 3 s, as 10·log10 − 0.691.
      // The two stages are the standard's own, their coefficients worked out
      // from its analogue prototypes for the rate the device runs at (SOS: the
      // feedback terms are negated, as SOS adds them). A BHiShelf is close but
      // not the same curve: it reads 0.25 dB low at 1 kHz.
      // The mean square is taken a control block at a time (a running sum of
      // one block of samples, read once a block), so the windows are sums of
      // a few hundred control values, not of 144 000 samples. Sent before the
      // master's own reply, like the tap above.
      loudBlock = s.options.blockSize;
      loudWeight = { |in|
        var k = (pi * 1681.974450955533 / SampleRate.ir).tan;
        var q = 0.7071752369554196;
        var vh = 10 ** (3.999843853973347 / 20);
        var vb = vh ** 0.4996667741545416;
        var a0 = 1 + (k / q) + (k * k);
        var shelf = SOS.ar(in,
          (vh + (vb * k / q) + (k * k)) / a0,
          (2 * ((k * k) - vh)) / a0,
          (vh - (vb * k / q) + (k * k)) / a0,
          (2 * (1 - (k * k))) / a0,
          ((k / q) - 1 - (k * k)) / a0);
        var k2 = (pi * 38.13547087602444 / SampleRate.ir).tan;
        var q2 = 0.5003270373238773;
        var c0 = 1 + (k2 / q2) + (k2 * k2);
        SOS.ar(shelf, 1, -2, 1, (2 * (1 - (k2 * k2))) / c0, ((k2 / q2) - 1 - (k2 * k2)) / c0)
      };
      loudPower = loudWeight.(sig).squared.sum;
      loudMean = A2K.kr(RunningSum.ar(loudPower, loudBlock)) / loudBlock;
      loudOver = { |seconds|
        var blocks = (ControlRate.ir * seconds).round.max(1);
        ((RunningSum.kr(loudMean, blocks) / blocks).max(1e-10).log10 * 10) - 0.691
      };
      SendReply.kr(Impulse.kr(20), '${LOUDNESS_METER_ADDRESS}', [loudOver.(0.4), loudOver.(3)]);
      SendPeakRMS.kr(sig, 20, 3, '/usyn/meter');
      ReplaceOut.ar(0, sig);
    }).add;
    // A channel strip (#87, #88): an engine's private bus into the mix. Out,
    // not ReplaceOut, so the engines sum on bus 0. It runs after every voice
    // (STRIPS after ENGINES), so the voices' OffsetOut onsets reach the mix
    // sample-exact. An unwritten bus reads as silence: In.ar zeroes data from
    // the previous block. Pan is a balance: unity on both sides at the centre,
    // the far side fading out. on is 0 for a muted strip (or one silenced by
    // another's solo). Level, balance and on are lagged so a change never
    // clicks. On a mono output it sums to bus 0: bus 1 is then sclang's first
    // private bus, never the speakers.
    // Its sends (#91) are post-fader: what the mix hears, times each send, onto
    // that return's bus (Out sums the strips there), stereo whatever the output.
    // Its meter (#96) reads the same post-fader signal, its replyID the strip's
    // meter id (the engine's rail index), folded by Node into the master's frame.
    // toBench (#237) moves the engine from the mix into the Bench's chain: that
    // much of it goes onto the Bench's bus, and the rest stays in the mix. The
    // sends and the meter read the whole post-fader signal either way.
    SynthDef("usyn-strip", { |bus = 0, levelDb = 0, pan = 0, on = 1, sendReverb = 0, sendDelay = 0, sendDrive = 0, toBench = 0, meterId = 0|
      var balance = pan.lag(0.02);
      var feed = toBench.clip(0, 1).lag(0.02);
      var sig = In.ar(bus, ${ENGINE_BUS_CHANNELS}) * [(1 - balance).min(1), (1 + balance).min(1)]
        * (levelDb.dbamp * on).lag(0.02);
      SendPeakRMS.kr(sig, 20, 3, '${STRIP_METER_ADDRESS}', meterId);
      Out.ar(${reverbBus}, sig * sendReverb.lag(0.02));
      Out.ar(${delayBus}, sig * sendDelay.lag(0.02));
      Out.ar(${driveBus}, sig * sendDrive.lag(0.02));
      Out.ar(${benchBus}, sig * feed);
      sig = sig * (1 - feed);
      Out.ar(0, ${stripOut});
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
    // The same ring from one engine's private stereo bus (the Scope view's
    // engine source): placed at the head of STRIPS, so it reads the voices
    // before any insert has replaced them.
    SynthDef("usyn-scope-tap-bus", { |buf = 0, bus = 0|
      var frames = BufFrames.kr(buf) - 1;
      var sig = Mix(In.ar(bus, 2)) / 2;
      var phase = Phasor.ar(0, 1, 0, frames);
      BufWr.ar(sig, buf, phase, 1);
      BufWr.ar(phase, buf, K2A.ar(frames), 1);
    }).add;
    // The two sides for the Scope view's stereo picture: the same ring, the left
    // in its first half and the right in its second, one phase for both in the
    // last slot. bus is 0 for the output (after the master) or an engine bus.
    // mono 1: the bus is one channel wide (a mono output device), and both sides read it;
    // the bus after it is someone else's.
    SynthDef("usyn-scope-tap-stereo", { |buf = 0, bus = 0, mono = 0|
      var half = (BufFrames.kr(buf) - 1) / 2;
      var pair = In.ar(bus, 2);
      var sig = [pair[0], Select.ar(mono, [pair[1], pair[0]])];
      var phase = Phasor.ar(0, 1, 0, half);
      BufWr.ar(sig[0], buf, phase, 1);
      BufWr.ar(sig[1], buf, phase + half, 1);
      BufWr.ar(phase, buf, K2A.ar(half * 2), 1);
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

${buildDeviceBlock(params.outputDevice, params.outputDeviceIsDefault ?? false)}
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
