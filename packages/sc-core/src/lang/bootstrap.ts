import { escapeScString } from './eval-protocol.js'

/**
 * The sclang side of every protocol in the system. Written to a .scd file and
 * passed to sclang as its file argument — sclang executes it after the class
 * library compiles and stays resident. SC 3.14's terminal client ignores piped
 * stdin entirely (verified empirically), so ALL control flows over OSC to
 * sclang's own UDP port, authenticated by a per-session token — in BOTH
 * directions. Node accepts a reply only from loopback, from the port sclang
 * proved it holds, with the token first (lang-auth.ts); meters come from
 * scsynth and are accepted from the scsynth port only (ScServer):
 *
 *   → sclang: /usyn/evalfile [token, id]              interpret the scratch eval file
 *   → sclang: /usyn/record   [token, id, path, dur]   record master output to WAV
 *   → sclang: /usyn/shutdown [token]                  graceful quit
 *   ← Node:   /usyn/ready    [token, scsynthPort, scsynthPid, masterNodeId]
 *   ← Node:   /usyn/eval     [token, id, ok, text]
 *   ← Node:   /usyn/master   [token, nodeId]          master respawned (boot + after CmdPeriod)
 *   ← Node:   /usyn/recdone  [token, id, path]
 *   ← Node:   /usyn/serverdied [token]
 *   ← Node:   /usyn/meter    [nodeId, replyId, peak/rms pairs]  (scsynth → notified client)
 *
 * Eval code travels via the scratch file (not OSC args): no UDP size ceiling,
 * and incoming OSC strings intern as sclang Symbols forever — a fixed file
 * path interns exactly once. Syntax errors don't raise in sclang (`.compile`
 * returns nil), so the wrapper reports them explicitly.
 */
export interface BootstrapParams {
  readonly nodePort: number
  readonly scsynthPort: number
  readonly numOutputChannels: number
  readonly token: string
  readonly evalFilePath: string
}

export function buildBootstrap(params: BootstrapParams): string {
  const { nodePort, scsynthPort, numOutputChannels } = params
  const token = escapeScString(params.token)
  const evalFilePath = escapeScString(params.evalFilePath)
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
        nodeAddr.sendMsg('/usyn/eval', token, id, 0, "syntax error — see the post log for details");
      } {
        result = func.value;
        nodeAddr.sendMsg('/usyn/eval', token, id, 1, result.asString.keep(8000));
      };
    } { |err|
      emsg = if(err.respondsTo(\\errorString)) { err.errorString } { err.asString };
      nodeAddr.sendMsg('/usyn/eval', token, id, 0, emsg.asString.keep(8000));
    };
  };
}, '/usyn/evalfile').permanent_(true);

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
        0.05.wait; startWait = startWait + 0.05;
      };
      while { Server.default.recorder.isRecording and: { stopWait < (dur + 10) } } {
        0.1.wait; stopWait = stopWait + 0.1;
      };
      0.3.wait;
      nodeAddr.sendMsg('/usyn/recdone', token, id, path);
    };
  };
}, '/usyn/record').permanent_(true);

OSCdef(\\usynShutdown, { |msg|
  if(~usynGuard.value(msg)) {
    fork {
      Server.quitAll;
      0.3.wait;
      0.exit;
    };
  };
}, '/usyn/shutdown').permanent_(true);

~usynSpawnMaster = {
  ~usynMaster = Synth.tail(RootNode(Server.default), "usyn-master", [\\volumeDb, ~usynVolumeDb]);
  nodeAddr.sendMsg('/usyn/master', token, ~usynMaster.nodeID);
};

opts = ServerOptions.new;
opts.numOutputBusChannels = numOut;
opts.numInputBusChannels = 0;
opts.maxLogins = 4;
opts.bindAddress = "127.0.0.1";
Server.default = Server(\\usyn, NetAddr("127.0.0.1", ${scsynthPort}), opts);
s = Server.default;
s.recHeaderFormat = "wav";
s.recSampleFormat = "float";

ServerQuit.add({ nodeAddr.sendMsg('/usyn/serverdied', token) });

s.waitForBoot({
  fork {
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
    s.sync;
    ~usynSpawnMaster.value;
    ServerTree.add(~usynSpawnMaster);
    nodeAddr.sendMsg('/usyn/ready', token, s.addr.port, s.pid ? -1, ~usynMaster.nodeID);
  };
});
)`
}

/** Minimal sclang_conf.yaml: default class library only — the user's quarks and
 * startup can't change workstation behavior (combined with the -D flag). */
export function buildSclangConf(): string {
  return 'includePaths: []\nexcludePaths: []\npostInlineWarnings: false\n'
}
