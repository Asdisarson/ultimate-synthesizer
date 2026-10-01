# SC reply facts (research for #3)

Resolves [#3 "SC reply facts"](https://github.com/Asdisarson/ultimate-synthesizer/issues/3) on map
[#1](https://github.com/Asdisarson/ultimate-synthesizer/issues/1). Six SuperCollider reply behaviours
that the OSC-auth, voice-manager, node-tree, sampler, wavetable and physical-model tickets build on,
each established **empirically** against SuperCollider **3.14.1** (`sclang 3.14.1 (Built from tag
'Version-3.14.1' [426edf6])`, `/Applications/SuperCollider.app`) and cross-checked against the
primary source.

## Method

- Every probe boots a **private headless `ScSession`** from the built sc-core
  (`packages/sc-core/dist/index.js`) with `mkdtemp` run + recordings dirs — exactly as
  `session.integration.test.ts` does. The user's app is never touched; UDP 57120 is never bound.
- `research/scratch/harness.mjs` patches `OscUdpPort.prototype.open/send` so the session's own
  socket is captured and **every inbound datagram is logged with its `rinfo`** (source address +
  port). Raw OSC probes are sent from that same socket (`/done` and `/fail` go only to the sender;
  the socket is already `/notify`-registered by the session).
- Each probe writes its raw observations to `research/scratch/logs/NN-*.json`; this document quotes
  those logs. Every teardown verified the session's own `sclang`/`scsynth` pids were gone
  (`teardown: {... "stillAlive":[]}`), and `pgrep -fl "sclang|scsynth"` was empty after every run.
- Sound: only fact 6 is audible (output `clip2(0.1)`, ≈1.5 s per case). Fact 5 is captured
  silently (`RecordBuf` → `/b_write`).
- Environment observed: sample rate 48000, block size 64, `maxNodes` 1024, `maxLogins` 4.
- Source citations are `supercollider/supercollider` at tag `Version-3.14.1` (file:line), plus the
  help files and class library shipped in the app bundle (`…/Contents/Resources/HelpSource/…`,
  `…/Contents/Resources/SCClassLibrary/…`, abbreviated `HelpSource/` and `SCClassLibrary/`).

Rerun any probe with `node research/scratch/NN-*.mjs` (needs a built sc-core and SC 3.14.1).

## Summary

| # | Question | Answer |
|---|---|---|
| 1 | Do sclang replies arrive from `rinfo.port == langPort`? | **Yes** — `/usyn/ready`, every `/usyn/eval` (ok, runtime error, syntax error), `/usyn/master`, `/usyn/recdone` all came from `127.0.0.1:57200` = `-u 57200` = `NetAddr.langPort`. **But** `/usyn/meter` comes from the **scsynth** port; sclang listens on **all interfaces**; and if the `-u` port is taken sclang **silently binds the next one** (and replies from it). |
| 2 | `/fail` shape for `/b_allocReadChannel`; `/done` with 0 frames? | `/fail` is `ssi`: `["/b_allocReadChannel", "<message>\n", bufnum]`. Missing → `"File '<path>' could not be opened: System error : No such file or directory.\n"`; text / random / 0-byte / directory → `"… could not be opened: Format not recognised.\n"`; bad channel → `"Channel index out of range.\n"`. **A `/done` with 0 frames does occur** (valid 0-frame WAV; startFrame past EOF) and `/b_query` then says `[b, 0, 0, 0]`. Reloading a 0-frame file into an **occupied** bufnum returns `/done` but leaves a **stale header** (and, per source, freed data). |
| 3 | Is a Node `/sync` a barrier for an earlier sclang `/d_recv`? | **Yes**, for everything sclang sent **before** the eval reply: `/synced` waited 460–497 ms for a slow sclang-queued job and the def was always present afterwards (3/3); without `/sync`, `/s_new` failed 3/3. **Not** for `.add` deferred inside `fork` (failed 3/3 even after `/sync`). |
| 4 | Does `/g_freeAll 0` (CmdPeriod) emit `/n_end` for every node? | **Yes, none missing**: 126/126 (design tree) and 1005/1005 (1000-voice stress). Every `/n_end` carries **parent = prev = next = −1** (groups also head = tail = −1); children end before their group. |
| 5 | `VOsc` usable upper bound with N tables at B? | Any bufpos **< B+N−1** reads only tables B…B+N−1 (incl. the largest float32 below it). At **bufpos ≥ B+N−1** it reads buffer **B+N**: silence if unallocated or a different size, the neighbour's content if same size. `numTables − 1.001` is safe. |
| 6 | Tuning error of the LocalIn/DelayC waveguide at 110/220/440 Hz? | **Bare loop: +0.02 / +0.12 / +0.13 cents** (essentially exact). Optional variants: a OnePole(0.5) loss filter makes it **−3.4 / −6.8 / −13.6 cents flat**; the grill table's **`− bore·0.9` sign inverts the loop → the pitch is an octave low (f/2)**. |

---

## Fact 1 — source port of sclang's replies to Node

**Question.** Do sclang's replies to Node arrive from `rinfo.port == langPort` (the explicit UDP
port sc-core passes with `-u`)? Both `/usyn/*` replies and eval results.

**Probe.** `research/scratch/01-rinfo.mjs` → `logs/01-rinfo.json`. Evals `NetAddr.langPort`,
`1 + 1`, a thrown `Error`, a syntax error, `CmdPeriod.run` (→ `/usyn/master`), a 0.3 s silent
`record` (→ `/usyn/recdone`), then waits for meters/status; groups every inbound datagram by
address and source; `lsof` on both pids.

**Observed** (`logs/01-rinfo.json`):

```
sclang args: sclang -D -u 57200 -l …/sclang_conf.yaml …/bootstrap.scd
-u 57200   NetAddr.langPort = 57200   Node sends /usyn/* to 57200   scsynth 57117
address              count  from
/usyn/ready              1  127.0.0.1:57200
/usyn/eval               5  127.0.0.1:57200   ← ok "57200", ok "2", "ERROR: probe-error", "syntax error …", ok "CmdPeriod"
/usyn/master             2  127.0.0.1:57200   ← boot (1000) and after CmdPeriod (1001)
/usyn/recdone            1  127.0.0.1:57200
/usyn/meter             23  127.0.0.1:57117   ← SendPeakRMS: scsynth, NOT sclang
/n_go /n_end /done /status.reply /recordingDuration /d_removed   all from 127.0.0.1:57117
lsof sclang : UDP *:57200                       ← all interfaces, not loopback
lsof scsynth: UDP 127.0.0.1:57117  and  UDP *:57200 (same DEVICE as sclang's socket — inherited fd)
```

Note `/usyn/master` (boot) arrived ~0.4 ms **before** `/usyn/ready` — both come from the same
bootstrap fork, master first.

**Port fallback** — `research/scratch/01b-langport-fallback.mjs` → `logs/01b-langport-fallback.json`.
A bare sclang (no server) was started with `-u 61694` while the probe held 61694:

```
heldPort 61694   sclang -u 61694   →  "LANGPORT_BOUND=61695"
datagram from that sclang arrived from port 61695
```

**Primary sources.**
- `lang/LangPrimSource/OSCData.cpp:364` (`netAddrSend`): every `NetAddr.sendMsg` goes out through
  the single `gUDPport` socket (`gUDPport->getSocket().send_to(...)`), so the source port is
  whatever that socket is bound to; `init_OSC(port)` (`:874`) creates it from `-u`.
- `lang/LangPrimSource/SC_ComPort.h:71` — `UDP(int inPortNum, HandlerType, int portsToCheck = 10)`;
  `SC_ComPort.cpp:190–206` — the bind loop tries `inPortNum + offset` for offset 0…9 on
  `ip::udp::endpoint(protocol, port)` (INADDR_ANY, hence `*:port`), throwing only after 10 failures.
- `/usyn/meter` is emitted by `SendPeakRMS` inside `usyn-master` (`packages/sc-core/src/lang/bootstrap.ts`),
  i.e. by scsynth to its notified clients.

**Answer.** Yes for every reply sclang itself sends (`/usyn/ready|eval|master|recdone`): the
source is `127.0.0.1:<the port sclang actually bound>`, which equals the `-u` port **when that port
was free**. Three caveats for authentication: `/usyn/meter` arrives from the scsynth port; sclang's
socket listens on all interfaces; and sclang silently falls back to `-u + 1…9` if the port is taken
(TOCTOU between sc-core's free-port probe and sclang's bind), in which case replies come from the
fallback port **and Node's control messages to the requested port go to whoever holds it**.
Side effect worth knowing: scsynth inherits the socket fd, so a surviving scsynth keeps langPort
bound after sclang dies.

## Fact 2 — `/b_allocReadChannel` failure shapes and 0-frame `/done`

**Question.** Exact `/fail` shape for `/b_allocReadChannel` on a missing file and a corrupt /
non-audio file; does a `/done` with 0 frames ever occur (check `/b_query`)?

**Probe.** `research/scratch/02-bufload.mjs` → `logs/02-bufload.json`. Each case sends
`/b_allocReadChannel [bufnum, path, startFrame, numFrames, ...channels]` to a fresh bufnum ≥ 300,
waits for `/done` or `/fail`, then `/b_query` → `/b_info [bufnum, frames, channels, sampleRate]`.

**Observed** (paths shortened to `…/`; every reply came from the scsynth port):

| Case | Reply (address, types, args) | `/b_info` |
|---|---|---|
| missing file, ch [0] | `/fail` `ssi` `["/b_allocReadChannel", "File '…/does-not-exist.wav' could not be opened: System error : No such file or directory.\n", 300]` | `[300,0,0,0]` |
| text file named .wav | `/fail` `ssi` `[…, "File '…/notes.wav' could not be opened: Format not recognised.\n", 301]` | `[301,0,0,0]` |
| 4096 random bytes .wav | `/fail` `ssi` `[…, "… could not be opened: Format not recognised.\n", 302]` | `[302,0,0,0]` |
| 0-byte file | `/fail` `ssi` `[…, "… could not be opened: Format not recognised.\n", 303]` | `[303,0,0,0]` |
| directory path | `/fail` `ssi` `[…, "… could not be opened: Format not recognised.\n", 304]` | `[304,0,0,0]` |
| valid WAV, 0 data frames, ch [0] | **`/done` `si` `["/b_allocReadChannel", 305]`** | **`[305,0,0,0]`** |
| valid WAV, 0 data frames, no channel list | **`/done` `["/b_allocReadChannel", 306]`** | **`[306,0,0,0]`** |
| truncated WAV (header 48000 frames, 1000 present) | `/done` `[…, 307]` | `[307,1000,1,44100]` |
| good 4800-frame WAV | `/done` `[…, 308]` | `[308,4800,1,44100]` |
| `a11wlk01.wav`, ch [0] | `/done` `[…, 309]` | `[309,188893,1,44100]` |
| `a11wlk01.wav`, startFrame 10 000 000 | **`/done` `[…, 310]`** | **`[310,0,0,0]`** |
| `a11wlk01.wav` (mono), ch [1] | `/fail` `ssi` `["/b_allocReadChannel", "Channel index out of range.\n", 311]` | `[311,0,0,0]` |
| reuse 1: `a11wlk01` into X=400 | `/done` `[…, 400]` | `[400,188893,1,44100]` |
| reuse 2: 0-frame WAV into the **same** X | **`/done` `[…, 400]`** | **`[400,188893,1,44100]` (stale)** |

The same message strings (without trailing `\n`) also appear in the post stream
(`relevantPostLines` in the log) — display only; the OSC `/fail` is the contract.

**Primary sources.**
- `HelpSource/Reference/Server-Command-Reference.schelp:591` (`/b_allocReadChannel`: replies
  `/done /b_allocReadChannel bufNum`), `:879` (`/done`), `:887` (`/fail`: command name, error
  message, optional extra info "for example a buffer index").
- `server/scsynth/SC_SequencedCommand.cpp:734` `BufAllocReadChannelCmd::Stage2`: on
  `sndfileOpenFromCStr` failure → `SendFailureWithIntValue(…, "/b_allocReadChannel", "File '%s' could
  not be opened: %s\n", mBufIndex)` (message = `sf_strerror`); bad channel →
  `"Channel index out of range.\n"`. `startFrame` is clipped to the file length and `numFrames`
  becomes `frames − offset`, i.e. **0** for an empty file or an offset at/after EOF.
- `server/scsynth/SC_World.cpp:1047` `bufAlloc`: `if (numSamples < 1) return kSCErr_Failed;` —
  and Stage2 handles that error with `goto leave; … return true;`, so the command **continues to
  `/done`** with the buffer header unchanged. `Stage4` (`SC_SequencedCommand.cpp:813`) then
  `zfree(mFreeData)` where `mFreeData` was set to the buffer's **previous** data.

**Answer.** `/fail` = `["/b_allocReadChannel", <sndfile message + "\n">, bufnum]` (types `ssi`),
for missing, non-audio, empty and directory paths alike (only the message text differs), and for an
out-of-range channel. A `/done` with **0 frames does occur** — for a valid audio file with no frames
and for `startFrame ≥ frames` — and `/b_query` then reports `[b, 0, 0, 0]`. If the target bufnum
already held data, that same path returns `/done` while `/b_query` still reports the **old**
header: per the source above, the old data has been freed while both the RT and NRT headers keep
the pointer (use-after-free; a later `/b_free`, re-alloc or `World_Cleanup` at `/quit`
(`SC_World.cpp:961–962`) frees it again). The use-after-free / double-free is **inferred from
source, not observed** — the probe SIGKILLed its own scsynth instead of letting `/quit` run.

## Fact 3 — `/sync` from Node as a barrier for sclang's `.add`

**Question.** If Node sends `/sync` to scsynth, does `/synced` wait for a `/d_recv` that sclang sent
earlier (is `/sync` a valid barrier for SynthDefs added via sclang `.add`)?

**Probe.** `research/scratch/03-sync-barrier.mjs` → `logs/03-sync-barrier.json`. A small `.add`
installs too fast for a naive test to discriminate, so every case first has sclang queue a slow
async job (`/b_gen 1000 sine1` with 64 partials on a 2 097 152-frame buffer) and **then** `.add`
a def, all inside one eval. After the eval reply, Node:
- **A** sends `/s_new` immediately (no `/sync`);
- **B** sends `/sync`, waits for `/synced`, then `/s_new`;
- **C** (def added inside `fork { 0.2.wait; … .add }`) sends `/sync`, then `/s_new`.

**Observed:**

```
baseline /sync round trip (nothing queued): 22.5, 20.0, 22.0, 20.6, 21.4 ms
/sync right after the sclang-sent slow job: 476 ms
A ×3: /s_new → /fail ["/s_new","SynthDef not found"] (types ss); same def after a drain /sync → /n_go
B ×3: /sync waited 459.9 / 497.3 / 468.5 ms, then /s_new → /n_go every time
C ×3: /sync returned in 12.8 / 20.6 / 11.3 ms, then /s_new → /fail "SynthDef not found";
      600 ms later the same /s_new → /n_go
post: "*** ERROR: SynthDef probeSyncA1 not found" / "FAILURE IN SERVER /s_new SynthDef not found"
```

Note in A the `/fail` itself arrived **445 ms** after the `/s_new` (`tSent 3838 → fail.t 4283`):
failure replies are queued behind the same async FIFO, so a missing def can take as long as the
pending async work to be reported.

**Primary sources.**
- `Server-Command-Reference.schelp:81` — `/sync`: "Replies with a /synced message when all
  asynchronous commands received before this one have completed." `:151` — `/d_recv` is
  asynchronous.
- `server/scsynth/SC_MiscCmds.cpp:716` — `meth_d_recv` → `CallSequencedCommand(RecvSynthDefCmd, …)`;
  `:98` — `meth_sync` → `CallSequencedCommand(SyncCmd, …)`.
- `server/scsynth/SC_SequencedCommand.cpp:185` `CallNextStage`: stages alternate RT→NRT→RT→NRT via
  `driver->SendMsgFromEngine` / `SendMsgToEngine` — one FIFO per direction **per World**, not per
  client; `:246–270` `SyncCmd` does nothing until Stage4 sends `/synced` to its sender.
  `server/scsynth/SC_CoreAudio.cpp:341–378` — one NRT thread performs `mFromEngine` in order.
- `SCClassLibrary/Common/Audio/SynthDef.sc:555` `add` → `doSend` (`:593`): defs under
  `65535 div: 4` = 16 383 bytes go as `/d_recv`; larger ones are written to `synthDefDir` and sent as
  a `/d_load` + `/sync` bundle — also async, so the same barrier applies (note that path writes into
  the user's SuperCollider synthdefs dir).
- `SCClassLibrary/Common/Control/Server.sc:459` `initTree` and `ServerTree.run` are `fork`ed on
  `AppClock` — so after CmdPeriod, anything `ServerTree` sends is **not** covered by a `/sync` sent
  when the CmdPeriod eval returns.

**Answer.** Yes: scsynth runs all asynchronous commands from all clients through one ordered
pipeline, so a `/sync` sent by Node after receiving the eval reply is a valid barrier for any
`/d_recv` (or `/d_load`) sclang sent **synchronously during that eval**. It is **not** a barrier
for sends sclang makes later (`fork`, `defer`, `ServerTree`, `s.sync`-gated routines). `/fail
/s_new` carries no node id.

## Fact 4 — `/n_end` for every node on `/g_freeAll 0`

**Question.** Does `/g_freeAll 0` (what CmdPeriod does) emit `/n_end` for every node when
notifications are on (`/notify 1`)?

**Probe.** `research/scratch/04-gfreeall.mjs` → `logs/04-gfreeall.json`. The session socket is
already `/notify 1`-registered. (1) Build the design tree — parent `999990000` at head of group 1,
seven engine groups `999990001…7` inside it, 16 silent voices (`Out.ar(0, DC.ar(0) * 0)`) in each;
confirm all 120 `/n_go`; then `session.stopAll()` (= `CmdPeriod.run` → `Server.freeAll` →
`/g_freeAll 0`). (2) Stress: 1000 voices in group 1, then `stopAll()`. Every `/n_end` is
set-compared with the nodes that existed.

**Observed:**

```
maxNodes 1024
design tree   numSynths 113, numGroups 14 before → /n_end received 126, unique 126, missing []
              (112 voices + parent + 7 engine groups + master 1000 + default groups 1, 67108865,
               134217729, 201326593 + Volume group 2)
              childrenEndBeforeTheirGroup: true   engineGroupsEndBeforeParent: true
              arrived 10.5–12.1 ms after stopAll() was called
stress        numSynths 1001, numGroups 5 before  → /n_end received 1005, unique 1005, missing []
              arrived 10.3–24.7 ms after stopAll()
/n_end field patterns (both runs):
  synths: [id, -1, -1, -1, 0]          groups: [id, -1, -1, -1, 1, -1, -1]
after stop: /n_go for groups 1, 67108865, 134217729, 201326593, then the new master (1001 / 1002)
```

The four default groups exist because the bootstrap sets `maxLogins = 4` and sclang creates one
default group per possible client (`Server.sc:874` `makeDefaultGroups`, `:883`
`sendDefaultGroups`: IDs `(1 << 26) · clientID + 1`). Group **2** belongs to sclang's `Volume`
(`SCClassLibrary/Common/Control/Volume.sc:17` `Group.basicNew(server, 2)`) and is **not** recreated
by CmdPeriod. Boot-time tree from `logs/05-vosc-bounds.json` → `bootTree`:
`[0,0,6, 201326593,…, 134217729,…, 67108865,…, 1,…, 2,…, 1000,-1,"usyn-master"]`.

**Primary sources.**
- `Server-Command-Reference.schelp:493` (`/g_freeAll`), `:907` (node notifications: args
  `nodeID, parent, prev, next, isGroup[, head, tail]`), `:927` (`/n_end`: "sent to all registered
  clients when a node ends and is deallocated").
- `SCClassLibrary/Common/Control/SystemActions.sc:42` `CmdPeriod.run` → `Server.freeAll`;
  `Server.sc:1186` `freeAll` → `/g_freeAll 0`, `/clearSched`, `initTree`.
- `server/scsynth/SC_Group.cpp:365` `Group_DeleteAll` sets each child's `mPrev = mNext = mParent =
  nullptr` **before** `Node_Delete`; `:37` `Group_Dtor` deletes the children first, then the group.
  `server/scsynth/SC_Node.cpp:77` `Node_Dtor` → `Node_StateMsg(kNode_End)`; `:349–374` fills parent /
  prev / next from those (now null) links → `-1`, and writes to `mNodeEnds`.
- `server/scsynth/SC_HiddenWorld.h:93` `MsgFifoNoFree<NodeEndMsg, 1024> NodeEndsFifo` (shared by
  `/n_go`, `/n_end`, …); `common/MsgFifo.h:95` drops silently when full ("fifo is full"); drained
  once per audio callback (`SC_CoreAudio.cpp:369`). With the default `maxNodes` 1024 a single
  `/g_freeAll 0` can end at most 1023 nodes, which just fits the FIFO's 1023 usable slots — raising
  `maxNodes` above 1024 would make silent `/n_end` loss possible.

**Answer.** Yes — every node, including nested groups, the master and sclang's default/Volume
groups, produced exactly one `/n_end`, with zero loss up to 1005 nodes. But `/n_end` after
`/g_freeAll` always says parent = −1 (and prev/next = −1), so it cannot be attributed to an engine
from the message itself; children end before their group.

## Fact 5 — `VOsc` usable upper bound

**Question.** With N consecutive wavetable buffers starting at bufnum B, what is the max fractional
index before VOsc reads past the last table / produces garbage?

**Probe.** `research/scratch/05-vosc-bounds.mjs` → `logs/05-vosc-bounds.json` (silent). N = 8
tables of 1024 samples at B = 256, `b_gen sine1` flags 7, table k = **only harmonic k+1** — so the
harmonic content of `VOsc.ar(pos, 110)` says which tables were read. Output captured with
`RecordBuf` → `/b_write` → decoded; amplitudes by Hann-windowed DFT at 110·h. Buffer B+N = 264 in
three states.

**Observed** (RMS, harmonics with amplitude > 0.01):

| bufpos | B+N **unallocated** | B+N **2048 samples** (harm. 9) | B+N **1024 samples** (harm. 9) |
|---|---|---|---|
| 256 (B) | 0.708 `h1:1` | same | same |
| 259.5 | 0.499 `h4:.5 h5:.5` | same | same |
| 262.99899 (B+N−1.001, design max) | 0.706 `h8:.998` | same | same |
| 262.99997 (largest float32 < B+N−1) | 0.707 `h8:.999` | same | same |
| **263 (B+N−1 exact)** | **0 (silent)** | **0** | 0.707 `h8:.999` |
| 263.001 | 0 | 0 | 0.706 `h8:.998` |
| 263.5 | 0 | 0 | 0.498 **`h8:.5 h9:.5`** |
| 263.999 | 0 | 0 | 0.706 **`h9:.998`** |

**Primary sources.**
- `HelpSource/Classes/VOsc.schelp:42` — `bufpos`: "Can be swept continuously among adjacent
  wavetable buffers of the same size." The help example itself uses
  `MouseX.kr(0, ~bufs.size - 1) + bufoffset` (`:103`), whose right edge is exactly B+N−1.
- `server/plugins/OscUGens.cpp:1798` `VOsc_next_ikk` (and `_ika`): `bufnum = floor(bufpos)`,
  `level = bufpos − floor`, reads `bufs[0]` **and `bufs[1]`** (= bufnum+1) even when `level == 0`;
  if either table is null or its size differs from the table size latched in `VOsc_Ctor`
  (`:1766`) → `ClearUnitOutputs` (silence for the block) (`:1825–1830`).
- `OscUGens.cpp:1744` `VOscGetBuf`: if `bufnum + 1 >= numBuffers` it switches to the synth's
  **local** buffers with index `bufnum − numBuffers` (negative when `bufnum = numBuffers − 1`) —
  never let `floor(bufpos)` reach `numBuffers − 1` (1023 with defaults).

**Answer.** The usable range is **B ≤ bufpos < B+N−1** (strictly); for float32 bufpos around 263
the last safe value is 262.99997. At **bufpos ≥ B+N−1** VOsc reads buffer B+N: silent if it is
unallocated or a different size, and the **neighbour's waveform** if it happens to be a same-size
buffer. The grill's `tableBase + pos.clip(0,1)·(numTables − 1.001)` stays inside the range (max
B+N−1.001, reads the last table at 99.9 %).

## Fact 6 — LocalIn/DelayC waveguide tuning error

**Question.** Tuning error of `DelayC.ar(in, 0.05, 1/f − ControlDur.ir)` in a `LocalIn`/`LocalOut`
loop at 110, 220, 440 Hz — measured f0 vs target.

**Probe.** `research/scratch/06-waveguide-tuning.mjs` + estimators `research/scratch/f0.mjs` →
`logs/06-waveguide-tuning.json`. Recorded through the real session path (synth → `usyn-master` →
`session.record` → WAV), 1.0 s per case. Excitation: 3 ms LPF'd noise bursts retriggered at 4 Hz;
between bursts the loop rings on its own. Loop (`probeWg`):

```
fb = LocalIn.ar(1); bore = OnePole.ar(DelayC.ar(fb, 0.05, freq.reciprocal - ControlDur.ir), coef);
y = exc + (bore * g * sign); y = Select.ar(useTanh, [y, y.tanh]); LocalOut.ar(y);
Out.ar(0, (LeakDC.ar(y) * outAmp).clip2(0.1) ! 2)
```

- **A — spec-literal:** `g 0.998, sign +1, coef 0` (no loss filter).
- **B — OPTIONAL:** A + `OnePole` coef 0.5 as a loss filter.
- **C — OPTIONAL, design-literal sign:** `y = tanh(exc − 0.9·bore)` (the grill table's
  `(… − bore·0.9).tanh`), no loss filter.

sc-core's `estimateF0` picks an **integer** autocorrelation lag (≈16 cents per lag step at 440 Hz /
48 kHz), too coarse here. `f0.mjs` uses (1) normalized autocorrelation with parabolic peak
interpolation (primary) and (2) a Hann-windowed, 2^20-point zero-padded FFT peak (cross-check).

**Observed** (SR 48000, block 64, `ControlDur` 0.001333 s; cents vs target):

| Case | Target | ACF f0 | ACF ¢ (1st / 2nd half) | FFT f1 ¢ | repo `f0Hz` | ACF period / expected (samples) |
|---|---|---|---|---|---|---|
| REF SinOsc | 440 | 440.0000 | 0.00 (0 / 0) | 0.00 | 440.37 | 109.091 / 109.091 |
| REF SinOsc | 110 | 55 (octave error) | −1200 | 0.00 | 110.09 | — |
| **A spec-literal** | **110** | **110.0013** | **+0.02** (0.04 / 0.01) | −2.57 | 110.09 | 436.359 / 436.364 |
| **A spec-literal** | **220** | **220.0156** | **+0.12** (0.10 / 0.14) | +0.53 | 220.18 | 218.166 / 218.182 |
| **A spec-literal** | **440** | **440.0323** | **+0.13** (0.12 / 0.13) | −0.39 | 440.37 | 109.083 / 109.091 |
| B +OnePole(0.5) | 110 | 109.7829 | −3.42 (predicted −3.96) | −4.10 | 109.84 | 437.226 / 436.364 |
| B +OnePole(0.5) | 220 | 219.1379 | −6.80 (predicted −7.91) | −5.56 | 219.18 | 219.040 / 218.182 |
| B +OnePole(0.5) | 440 | 436.5540 | −13.61 (predicted −15.75) | −15.89 | 436.36 | 109.952 / 109.091 |
| C inverted, f = 110 | **55** (f/2) | 55.0002 | +0.01 vs f/2 | −20.08 | 54.98 | 872.723 / 872.727 |
| C inverted, f = 220 | **110** (f/2) | 110.0068 | +0.11 vs f/2 | −3.83 | 110.09 | 436.337 / 436.364 |
| C inverted, f = 440 | **220** (f/2) | 220.0207 | +0.16 vs f/2 | +7.04 | 220.18 | 218.161 / 218.182 |

C's autocorrelation is **−0.886 / −0.896 / −0.900 at lag T = 1/f** and +0.80 at 2T — the waveform
inverts every trip round the loop, so the period is 2T. Peak levels were 0.011–0.025 (REF 0.05).

Estimator notes: the ACF is validated by REF 440 (fractional period 109.091 samples → 0.00 ¢) and
by the two half-recording estimates agreeing within 0.04 ¢; its only failure is the octave
ambiguity on a **pure** sine (REF 110, where r(T) ≈ r(2T) ≈ 1) — the loop signals are harmonic-rich
(r(T) 0.98 vs r(2T) lower) so it does not apply. The FFT f1 is noise-limited by the random
excitation (±0.1–0.3 Hz → up to ±2.6 ¢ at 110 Hz) and is a coarse cross-check only. The repo's
`f0Hz` shows the integer-lag quantization (440.37 for a perfect 440).

Predicted B flat: the loop's phase delay is `SR/f + τ(ω)` with the OnePole's phase delay
`τ(ω) = atan(c·sin ω / (1 − c·cos ω)) / ω` samples (≈ c/(1−c) = 1 sample at low ω for c = 0.5);
the ACF measures a broadband average (τ falls with frequency), so it sits slightly sharper than the
fundamental-only prediction, which the FFT f1 at 440 Hz (−15.89 ¢ vs −15.75 ¢) matches.

**Primary sources.**
- `HelpSource/Classes/LocalIn.schelp:16–22` — LocalOut is read "until the next cycle, i.e. one block
  size of samples later"; `:117` — "Resonator, must subtract blockSize for correct tuning",
  `DelayC.ar(imp + (in * 0.995), 1, 440.reciprocal - ControlRate.ir.reciprocal)`.
- `server/plugins/IOUGens.cpp:1504` `LocalIn_next_a` copies the bus written in the previous cycle.
- `server/plugins/DelayUGens.cpp:3456` `CalcDelay` clips the delay to `[minDelaySamples, buffer
  length]`; `:166` `struct DelayC : public DelayUnit, InterpolationUnit` and `:114`
  `InterpolationUnit::minDelaySamples = 1`. So the highest reachable pitch is `SR / (block + 1)` ≈
  **738 Hz at 48 kHz / 64** (≈ 678 Hz at 44.1 kHz); above that the delay clamps and the pitch stops
  rising (derived from source, not measured).

**Answer.** The spec-literal loop is tuned to within **+0.02 / +0.12 / +0.13 cents** at 110 / 220 /
440 Hz — the `− ControlDur.ir` compensation is exact. Real-world error comes from what goes **into**
the loop: a OnePole(0.5) loss filter flattens it by **3.4 / 6.8 / 13.6 cents** (growing ~linearly
with f), and a **sign-inverting** feedback term (`− bore·0.9`, as written in the grill's tube
chain) makes the loop sound **an octave low** (f/2, odd-harmonic, closed-pipe behaviour).

---

## Implications per ticket

### [#5 Authenticate sclang→Node OSC](https://github.com/Asdisarson/ultimate-synthesizer/issues/5)
- Filtering on `rinfo.port == langPort` works for `/usyn/ready|eval|master|recdone` (fact 1), but
  **learn the real langPort from a token-verified `/usyn/ready`'s `rinfo`** rather than trusting the
  requested `-u` port: sclang silently binds `-u + 1…9` if the port was taken between sc-core's
  free-port probe and sclang's bind. In that case Node must also **send** control to the learned
  port — sending `/usyn/evalfile [token, …]` to the requested port would hand the token to whatever
  process holds it. (Today `/usyn/ready` carries no token; the ticket should add it.)
- Require `rinfo.address === '127.0.0.1'`.
- `/usyn/meter` (and `/n_go`, `/n_end`, `/done`, `/fail`, `/synced`, `/status.reply`, `/b_info`,
  `/recordingDuration`, `/d_removed`) come from the **scsynth** port — accept those by
  `rinfo.port === scsynthPort`, not langPort.
- sclang listens on **all interfaces** (`*:langPort`), so its token guard is its only protection
  against LAN senders; scsynth itself is bound to 127.0.0.1. scsynth also inherits sclang's socket
  fd, so a leftover scsynth keeps langPort bound.

### [#10 Voice manager](https://github.com/Asdisarson/ultimate-synthesizer/issues/10)
- `/n_end` after CmdPeriod / `/g_freeAll` always reports parent = prev = next = −1 (fact 4), so
  keep a **Node-side `nodeId → engine/voice` map** and attribute by node id only.
- Expect `/n_end` for nodes the voice manager never created (master, the four default groups 1,
  67108865, 134217729, 201326593, Volume group 2, engine groups) — **ignore unknown node ids**.
- Every created node does get its `/n_end` (0 lost at 1005 nodes), so "Panic empties voices via
  `/n_end` tracking" (D13) is sound at the default `maxNodes` 1024; don't raise `maxNodes` above
  1024 without accounting for the 1023-slot notification FIFO.

### [#14 Engine node tree + SynthDef installer](https://github.com/Asdisarson/ultimate-synthesizer/issues/14)
- A Node `/sync` after the eval reply **is** a barrier for SynthDefs, but only when `.add` runs
  **synchronously inside that eval** — not inside `fork`/`defer`/`s.sync` routines (fact 3, case C).
  Install defs with plain `.add` in the eval body, then `/sync` from Node, then `/s_new`.
- After CmdPeriod, `initTree`/`ServerTree` run in an AppClock `fork`, so wait for the token-guarded
  `/usyn/master` (as the grill's node layout already says), not a `/sync`.
- `/fail ["/s_new","SynthDef not found"]` has **no node id**, and it can arrive hundreds of ms late
  (queued behind pending async work) — detect a failed spawn by the missing `/n_go`, and avoid
  needing to.
- Defs ≥ 16 383 bytes go via `/d_load` from a file written into the user's SuperCollider synthdefs
  dir (`SynthDef.sc:593`); still covered by `/sync`, but keep defs below that size.
- The root already holds sclang's nodes 1, 2 (Volume), 67108865, 134217729, 201326593 and the
  master; CmdPeriod recreates the four default groups but not group 2.

### [#17 Physical modeling engine](https://github.com/Asdisarson/ultimate-synthesizer/issues/17)
- `DelayC(…, 1/f − ControlDur.ir)` in a LocalIn/LocalOut loop is in tune (≤ 0.13 ¢).
- The grill table's tube chain `(breath·env + noise − bore·0.9).tanh` **inverts** the feedback →
  the tube sounds an **octave low** (f/2). Either use a non-inverting loop, or keep the inversion
  (closed-pipe, odd harmonics) and set the loop period to `1/(2f)` (delay `1/(2f) − ControlDur.ir`)
  — which halves the pitch ceiling to ≈ `SR/(2·(block + 1))` ≈ 369 Hz at 48 kHz.
- A loss filter in the loop flattens the pitch (OnePole 0.5: −3.4 / −6.8 / −13.6 ¢ at 110/220/440)
  — **compensate its delay**: subtract the filter's phase delay at f0
  (`atan(c·sin ω/(1 − c·cos ω))/ω` samples for OnePole) from the DelayC time.
- Pitch ceiling ≈ `SR/(block + 1)` (≈ 738 Hz at 48 kHz, 678 Hz at 44.1 kHz); "pitch ≲ 600 Hz" is
  safe. Use the high-resolution ACF from `research/scratch/f0.mjs` for tuning assertions — the repo's
  `f0Hz` is integer-lag (±8 ¢ at 440 Hz).

### [#18 Wavetable engine](https://github.com/Asdisarson/ultimate-synthesizer/issues/18)
- `tableBase + pos.clip(0,1)·(numTables − 1.001)` is safe. Any bufpos **≥ B+N−1** reads buffer
  **B+N** (silent if unallocated / different size, another buffer's waveform if same size) — keep
  the clip, and keep LFO/mod sums inside it.
- Never let `floor(bufpos)` reach `numBuffers − 1` (1023), where `VOscGetBuf` indexes local buffers
  with a negative offset — don't place a wavetable set so that B+N−1 = 1023 is reachable.
- VOsc latches its table size from the table at the **initial** bufpos (`VOsc_Ctor`); all tables
  must be the same power-of-two size.

### [#19 Sampler engine + sample loading](https://github.com/Asdisarson/ultimate-synthesizer/issues/19)
- `/fail` is `ssi` `["/b_allocReadChannel", "<message>\n", bufnum]` — **key pending loads by
  bufnum**; surface the message (trim the trailing newline). A bad channel index is its own message.
- A `/done` with **0 frames** happens (valid empty file, `startFrame ≥ frames`) — follow every
  `/done` with `/b_query` and **treat frames == 0 as a failure**; also reject 0-frame files in the
  pure-TS header probe before sending.
- A truncated file loads with its real frame count (no error) — trust `/b_info`, not the header.
- **Never reload into an occupied bufnum**: loading a 0-frame file into a loaded bufnum returns
  `/done` with a stale `/b_query`, and per source frees the old data under a live header
  (use-after-free, later double free). Load into a fresh bufnum, swap the engine's `buf` param on
  `/done`, then `/b_free` the old one once no voice uses it.
