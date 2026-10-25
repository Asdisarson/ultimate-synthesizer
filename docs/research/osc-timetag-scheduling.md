# OSC bundles, NTP timetags and scheduled notes on scsynth (ticket #44, map #43)

Question: what does `sc-core` need to schedule arp notes ahead of time as NTP-timetagged OSC
bundles (decision D2) so that scsynth plays them sample-accurately?

Machine and versions: macOS 27.0.1, scsynth 3.14.1 (`Version-3.14.1`, 426edf6), device
"MacBook Pro Speakers", **48 000 Hz, hardware block 512 frames** (scsynth's own boot line:
`SC_AudioDriver: sample rate = 48000.000000, driver's block size = 512`), Node v26.9.0.
Every probe boots its own scsynth on a port scanned from 57117, never touches 57120, sends from
`node:dgram` and quits its own child. **Sound: none.** The realtime test voice has `amp` default 0
and nothing raises it (the limit was 0.05); the non-realtime probe writes a WAV to a temp dir and
removes it. Probes and raw JSON results: `docs/research/probes/` (and `probes/results/`).

## Sources and how they are cited

- **S-cmd**: SuperCollider 3.14 Server Command Reference, https://doc.sccode.org/Reference/Server-Command-Reference.html. Checked against the installed copy
  (`/Applications/SuperCollider.app/Contents/Resources/HelpSource/Reference/Server-Command-Reference.schelp`): `/late` (l.896-905) and `/clearSched` (l.92-94) read the same.
- **S-arch**: Server Architecture, https://doc.sccode.org/Reference/Server-Architecture.html (Bundle/Types sections).
- **S-timing**: installed `HelpSource/Guides/ServerTiming.schelp` (sclang's latency guidance).
- **OSC**: OSC 1.0 spec, https://opensoundcontrol.stanford.edu/spec-1_0.html ("Temporal Semantics and OSC Time Tags").
- **src**: scsynth source at tag `Version-3.14.1`, `https://raw.githubusercontent.com/supercollider/supercollider/Version-3.14.1/<path>`; file:line below refer to that tag
  (`server/scsynth/SC_CoreAudio.cpp`, `SC_CoreAudio.h`, `PriorityQueue.h`, `SC_ComPort.cpp`, `SC_World.cpp`, `SC_Graph.cpp`, `server/plugins/IOUGens.cpp`).
- **SCCL**: installed class library `.../Resources/SCClassLibrary/Common/Control/` (`Server.sc`, `SystemActions.sc`).
- **probe:<name>**: a script in `docs/research/probes/` with its measured output.

## 1. Encoding: what `sc-core/src/osc/` has

**Bundles are already encoded and decoded; nothing sends one.**

- `osc/encode.ts` `encodeBundle` writes `#bundle\0`, an 8-byte big-endian `bigint` timetag, then
  `int32 size + element` for each packet, and recurses for nested bundles. `osc/decode.ts`
  parses them back, `osc/types.ts` has `OscBundle`, `TIMETAG_IMMEDIATE = 1n`. `osc/osc.test.ts`
  "round-trips nested bundles with timetags". All of this matches the OSC 1.0 bundle layout (OSC; S-arch "Bundle").
- `osc/timetag.ts` `ntpTimetag(unixMs)` builds `(secondsSince1900 << 32) | fraction`, with the
  1900-to-1970 offset 2 208 988 800 s. It takes a **float** ms (the fraction comes from
  `unixMs % 1000`), so sub-millisecond input works; only the caller's clock limits precision (see 2).
- `OscUdpPort.send(packet)` takes `OscPacket`, so it already accepts a bundle. `ScServer.send`
  (`server/sc-server.ts:136`) takes only `OscMessage`, and `sNew`/`nSet` always send immediately.
  `ntpTimetag`, `encodeBundle` and `TIMETAG_IMMEDIATE` are exported from `sc-core/src/index.ts` but **no production code uses them**
  (grep over `packages/`: only `osc/`, its test and `index.ts`).
- scsynth treats timetag `0` **and** `1` as "execute now" (`SC_CoreAudio.cpp:255`, `if (time == 0 || time == 1)`), matching OSC ("63 zero bits then 1").
  A bare message (not a bundle) also runs at once (`SC_CoreAudio.cpp:249-252`; OSC).
- Messages inside one bundle run in order and back to back (OSC "atomic"). Nested bundles must carry a timetag >= the enclosing one (OSC);
  `handleReceivedUDP` hands each datagram to `UnrollOSCPacket` (`SC_ComPort.cpp`); how nested bundles are scheduled was not read or tested, and we do not need them.

**Minimal addition**: `ScServer.sendBundle(timetag: bigint, messages: OscMessage[])` (and an optional timetag on `sNew`/`nSet`), plus
a clock helper that yields a sub-millisecond Unix ms (see 2). No encoder change. One fix to make: `MAX_UDP_PACKET = 65_507` in `encode.ts` is **not** the
real ceiling on this Mac (see 6).

## 2. Clock mapping

**scsynth keeps wall-clock-anchored NTP time and re-anchors it every 20 s.**

- Its OSC time is `AudioConvertHostTimeToNanos(host time) * kNanosToOSCunits + gOSCoffset`, where `gOSCoffset` is chosen so that it equals
  `gettimeofday` time in NTP units ("if this machine is synced via NTP, we are synced with the world"): best of 5 tries, assuming `gettimeofday` falls halfway between two host-time reads
  (src `SC_CoreAudio.cpp:57-100`). A detached thread repeats that every 20 s (`resyncThreadFunc`, l.105-111; `initializeScheduler`, l.113-120).
- The time a bundle is compared with is **the buffer's output host time** (`oscTime = CoreAudioHostTimeToOSC(inOutputTime->mHostTime)`, `SC_CoreAudio.cpp:1268`, stored in `mOSCbuftime`, l.1313),
  i.e. when that block reaches the DAC, not when the callback runs. Consequence measured below: a bundle executes **up to roughly one hardware buffer before its timetag** (3, 4).
- So the right Node clock is a **wall clock** (same `gettimeofday` base), not a monotonic count started at an arbitrary point.

Node clocks, measured (probe:node-clock-probe, 120 s, `results/node-clock.json`):

| Clock | Resolution | Drift vs `process.hrtime.bigint()` over 120 s |
|---|---|---|
| `Date.now()` | whole ms (step 1 ms) | within -0.6..+0.55 ms, which is its 1 ms floor; end of run +0.09 ms |
| `performance.timeOrigin + performance.now()` | ~µs (steps 0.002-0.02 ms) | -0.02..0 ms |
| `process.hrtime.bigint()` | ns | reference |

- No measurable drift between the three on one Mac in 2 minutes. `performance.timeOrigin` is fixed at process start, so it will not follow a later wall-clock step (NTP slew/manual change);
  `Date.now()` does. (Node's `performance.timeOrigin` semantics are documented at https://nodejs.org/api/perf_hooks.html#performancetimeorigin; the "does not follow later steps" consequence is by construction and not separately tested here.)
- **Node vs scsynth, same Mac** (probe:rt-probe `drift`, 75 bundles, one per second, lead 100 ms, `results/rt-size2-drift.json`): reply-minus-timetag was identically distributed in 0-25 s,
  25-50 s, 50-75 s (p50 -6.86 / -6.57 / -6.91 ms; min about -11.6, max about -1 ms in every bucket). No drift, and no step at the 20 s re-syncs the run spans.
  The spread (about 10 ms wide) is the 10.7 ms callback granularity (512 / 48 kHz), not clock error.
- Recommendation: take "now" as `performance.timeOrigin + performance.now()` (sub-ms), pass it float to `ntpTimetag`. Re-anchoring (re-reading `Date.now()`) every ~20 s is optional hygiene;
  it only matters if the OS wall clock is stepped. `Date.now()` alone quantizes a timetag by up to 1 ms = 48 samples, larger than the sample accuracy we want from OffsetOut (4).
- Not verified: behaviour across system sleep/wake or a manual clock change (scsynth would re-sync within 20 s; Node's `timeOrigin` would not).

## 3. Late bundles and safe lookahead

**A late bundle still runs, at once (at the next block); the only signal is a stdout line.**

- Source: if `time < mOSCbuftime` and `mVerbosity >= 0`, scsynth prints `late %.9f` (seconds late); the `ReportLateness` reply is commented out (`SC_CoreAudio.cpp:259-265`).
  The event is then scheduled anyway (l.272-273) and, being in the past, runs in the next block with sample offset clamped to 0 (l.1388-1397). S-cmd documents `/late` as "not yet implemented"; probe: **no `/late` OSC message ever arrived**.
- Probe:rt-probe `lead` (25 bundles per lead time, `/s_new` bundle, reply `/n_go`; times are ms; `results/rt-lead-clearsched-queue-size.json`):

| lead (timetag - send time) | `/n_go` arrival minus timetag, p50 (min..max) | `late` stdout lines / 25 | all notes played? |
|---|---|---|---|
| -100 ms (past) | +102.9 (102.5..110.7) | 25 | yes, at receipt (~2.9 ms after send) |
| -20 | +23.0 | 25 | yes |
| 0 | +2.8 | 25 | yes |
| 2 | +1.0 | 25 | yes |
| 5 | -2.1 | 25 | yes |
| 10 | -7.0 | 25 | yes |
| 15 | -12.1 (-12.9..-3.9) | **6** | yes |
| 20 | -17.0 (-17.5..-15.7) | **0** | yes |
| 30 | -16.4 | 0 | yes |
| 50 | -15.1 | 0 | yes |
| 100 | -21.9 | 0 | yes |
| 300 | -19.7 | 0 | yes |

- Reading: the "lateness line" fires when `lead` < the time between receipt and the DAC time of the block being computed. Here that is **about 15-20 ms**
  (one 10.7 ms hardware buffer plus CoreAudio safety offset and the loopback hop of ~3 ms). With enough lead, the callback executes the bundle in the block *before* the timetag, so `/n_go` arrives 15-22 ms early.
  The floor therefore depends on the **hardware buffer size the user's device runs** (the app does not set one; `lang/bootstrap.ts` leaves `hardwareBufferSize` default), and is not a constant.
- Node jitter (a lower bound; Electron's main process was **not** measured): `setTimeout(10)` lateness idle p50 0.88 / p95 1.14 / max 1.63 ms;
  with a simulated busy main thread (3-15 ms blocks, 15 % of 7 ms ticks) p95 7.1, **max 16.3 ms** (probe:node-clock-probe).
- Engineering conclusion (judgment from the numbers, not a measurement of perception): schedule each step at least `hardware latency (~20 ms measured here, take 25) + Node jitter (up to ~16 ms under load)` ahead, i.e. **40-50 ms** of lookahead for clock-driven arp steps;
  a lateness of one 10.7 ms block is audible as a timing smear but never as a missing note. Perceived-latency cost: the arp's *steady state* costs nothing (the next steps are scheduled ahead of the audible one);
  only an event that cannot be predicted (the first step after a key press, a latch change) pays it. For that case send with a short lead (20-25 ms) or `timetag = 1` (immediate, ~3 ms, up to one block of jitter); sclang's own guidance is "live input should specify no latency; sequencing should use latency",
  with `Server.latency = 0.2` by default (S-timing l.84-90; `Server.sc:359`).
- Not measured: Electron main-process jitter, other devices/buffer sizes (e.g. an aggregate or 64-frame interface), and the `-Z` hardware-buffer option.

## 4. Scheduled `/s_new` and release

Probe:rt-probe `lifecycle` (`results/rt-lifecycle-chord.json`): `/s_new` in a bundle at T1 (400 ms ahead), `/n_set id gate 0` in a second bundle at T2 = T1+500 ms, test voice with a 100 ms `Linen` release and `doneAction 2`.

- **Two bundles with different timetags work.** `/n_go` arrived at **T1 - 15.7 ms** (the scheduled time minus the output latency; not at receipt, which was ~400 ms earlier). `/n_end` arrived at **T2 + 81.9 ms** (= T2 + 100 ms release - ~18 ms).
- `/n_go` / `/n_end` args: `[nodeId, parentGroup, prev, next, isGroup]` = `[10000, 0, -1, -1, 0]` for both; the notifications carry no timestamp, so Node can only use its own receipt clock. A node freed by a scheduled release looks like any other `/n_end` (S-cmd "/n_end"). It is only reported to clients that sent `/notify 1`.
- **Notifications are early by the output latency**: if the voice manager wants "this note has started at T", `/n_go` means "was started in the block ending at the DAC time of ~T", i.e. 15-22 ms before the sound is audible. Use the timetag, not the arrival, for audible time.
- **Release before the node exists fails.** An immediate `/n_set id gate 0` sent while `/s_new id` is still queued got `/fail "/n_set" "Node 10001 not found"` (also posted on stdout as `FAILURE IN SERVER /n_set Node 10001 not found`); the scheduled `/s_new` then still played, no `/n_end`: a stuck note.
  So a release (or a steal) of a not-yet-started voice must be a scheduled bundle with timetag >= the `/s_new`'s, or travel in the same bundle.
- **Ordering at equal timetag is FIFO**: the queue key is `(time, stabilityCount)` with a counter taken at `Add` (`SC_CoreAudio.h:85-111`, `PriorityQueue.h:35-41`). Probe: `/s_new` in one bundle and `/n_set` in a later bundle with the same timetag gave no `/fail`;
  `/s_new` followed by `/n_set` inside one bundle also gave none. (Measured with plain `Linen`: a `gate 0` that lands before the first block meant the envelope never opened and no `/n_end` came; the repo's engine SynthDefs have a gate latch, `synthdefs.ts` `GATE_LATCH`, which exists for exactly this and was not re-tested here.)
- **Cancelling**: `/clearSched` removes every scheduled bundle; `/g_freeAll 0` does not (probe `clearsched`: pending `/s_new` still played after `/g_freeAll 0`, did not after `/clearSched`). `/clearSched` is global: it also wipes sclang's own pending bundles (S-cmd "/clearSched").
  A cancelled `/s_new` produces **no `/n_go`, no `/n_end`, no `/fail`**.

## 5. Voice manager impact (`engines/voice-manager.ts`, `engines/rack.ts`, `server/sc-server.ts`)

Current model: `VoiceManager.noteOn` allocates the node id from the monotonic allocator immediately, marks the voice `held`, adds it to `#voices`/`#owned` and returns a `spawn` intent;
`rack.#apply` turns each intent into an immediate `sNew`/`nSet` (`rack.ts:780-808`, `sc-server.ts:301-319`). A voice leaves only on `/n_end` (`nodeEnded`), `reset()` or never; rack doc (l.302): "Voices end only by `/n_end`".

What changes when a voice starts in the future, derived from 3, 4 and the code:

1. **Node ids**: allocate at *schedule* time, as today. Ids stay unique and monotonic; scsynth does not care that id N starts after id N+1 (nodes are independent). No change.
2. **State "pending"**: today `held` means "on the server". A scheduled voice exists only in scsynth's queue. It needs a `pending` state (startAt timetag) that becomes `held` on `/n_go` (or by the clock reaching the start), with `/n_go` arriving 15-22 ms before the audible time.
3. **Release of a pending voice**: `noteOff`/`release` produce an immediate `/n_set gate 0` today; for a pending voice that is the "Node not found" case in 4. The release intent needs `at` >= the voice's start (same bundle or later timetag). Also true for sustain-pedal release and `releaseSource`/`releaseAll`.
4. **Stealing a pending voice**: `#stealVictim` chooses by state/age; at the cap the steal goes out as `gate -1.02` immediately. If the victim is still pending that fails the same way, and the later `/s_new` plays on top of the cap (and is never owned again: stuck for the cap's purposes until its own release). Rules: either do not steal pending voices
   (prefer already-sounding ones) or issue the steal with timetag >= the victim's start. Because scheduling is ahead, `liveCount` at schedule time should count voices *at the new voice's start time*, which needs the timeline of scheduled starts/releases (an event list), not a counter.
5. **CmdPeriod / Panic**: `Session.stopAll` runs `CmdPeriod.run`, which calls `Server.freeAll` (`SystemActions.sc:51`), which sends `/g_freeAll 0` **then `/clearSched`** (`Server.sc:1186-1188`; probe `clearsched` confirmed the effect).
   Pending voices vanish with no `/n_end`: today's manager would keep them forever (a "ghost": counted against `maxVoices`, owned, never released). `VoiceManager.reset()` must run on every CmdPeriod era (not only on a new scsynth generation), and any arp/clock timers must be cancelled at the same moment.
   Conversely, a bundle that was already past `/clearSched` at the instant of Panic still plays after it; a post-Panic `/n_go` for an unknown id would be ignored by `nodeEnded` (returns false) but a node would be left sounding: the queue's drain after `/clearSched` is empty by definition, so the window is only bundles already received by the socket but not yet queued (UDP in flight): sub-millisecond. Not tested.
6. **Late arrivals**: a bundle that lands late still plays immediately (3), so a "pending" voice may start early relative to the plan; its release must then follow the plan (its timetag) and not the manager's belief.
7. **Retrigger** (`noteOn` of an owned (source, note) releases the old voice first): with scheduling both messages need timetags. Same-timetag order is FIFO (4), so the release and the spawn can share one bundle, release first.
8. **Queue size**: see 6; hold the count of pending starts and releases well under 2048 (2 per note; an arp with a 100 ms look-ahead window is a handful).

## 6. Bundle size and queue limits

- **scsynth accepts up to 65 536 bytes** per UDP datagram (its receive buffer is `kTextBufSize = 65536`, `SC_ComPort.cpp:150`, `recvBuffer` l.197).
- **But on this Mac Node cannot send more than 9216 bytes** to loopback: `net.inet.udp.maxdgram: 9216` (sysctl) and `node:dgram` returns `EMSGSIZE` for 9217+ (probe `size2`: 9214, 9215, 9216 sent; 9217, 9220, 9300 `EMSGSIZE`;
  probe `size`: 9180-byte bundle with 382 messages executed, 11 940 / 15 924 / 31 932 / 59 940 / 64 932-byte bundles all `EMSGSIZE`). `MAX_UDP_PACKET = 65_507` in `osc/encode.ts` is therefore wrong on macOS: set the ceiling to **9216** (or read it, or split bundles) and fail fast in `encodePacket`.
  (`sc-server.ts` l.197 says a 4096-float reply, about 16 KB, "measured fine"; that is scsynth's send path, which was not investigated here, and it is bigger than 9216, so the limit may not apply in that direction.)
- **8 notes x 2 messages**: with a worst-case parameter set (18 named params: the largest engine has 14 in `catalog.ts`, plus freq, amp, bend, mod; names up to 11 chars) a `/s_new` is **296 bytes** and a `/n_set id gate 0` is **32 bytes**,
  so the whole bundle is **2 704 bytes** (probe `chord`). That is about 30 % of the 9216 ceiling; a chord of 8 fits in one bundle, with room for ~25 notes. (Real `rack` messages also carry `voiceControls`/sample controls; size scales linearly at ~16 bytes per extra named param.)
  In practice the plan is one `/s_new` bundle per note start and one release bundle per note end, which is far smaller.
- **Scheduler capacity: 2048 pending bundles** (`PriorityQueueT<SC_ScheduledEvent, 2048>`, `SC_CoreAudio.h:159`). `PriorityQueue::Add` returns `false` when full (`PriorityQueue.h:35-37`) and `AddEvent` ignores the result (`SC_CoreAudio.h:222`).
  Probe `queue`: 2100 future bundles sent, **2048 executed**, 52 silently dropped, no reply and nothing on stdout. Never schedule more than a few hundred events ahead; track pending count in Node.
  (Also: the default `-n 1024` max nodes limit is per live node, not per scheduled message; the probe used `-n 4096`.)

## 7. Scheduled `/n_set freq`, legato, `Lag`

Probe:nrt-probe (`scsynth -N`, 48 kHz, mono WAV, `results/nrt.json`; NRT uses the same timetag-to-sample-offset code as realtime: `SC_World.cpp:690-700` vs `SC_CoreAudio.cpp:1388-1397`).

- **A scheduled `/n_set` is applied at the timetag, at block granularity**: with `freq` 440 -> 880 set at exactly 0.5 s, the last cycle at the old frequency ended at 0.5000 s and the first at the new frequency at 0.50114 s - the change lands in the 64-sample block (1.33 ms) at the timetag.
  Controls change per block; `mSampleOffset` is used only by `/s_new` (`SC_Graph.cpp:369`, read by `OffsetOut`, `IOUGens.cpp:1320`).
- **`Lag.kr(freq, 0.2)` behaves across a scheduled set**: after `/n_set freq 880` at 1.5 s the frequency went 440 -> 520.5 Hz (5 ms) -> 665.5 (20 ms) -> 802.7 (50 ms) -> 866.1 (100 ms) -> 879.4 (190 ms): an exponential with a time constant of about 29 ms (`lagTime` is the 60 dB time, 0.2 s).
  A second set at 1.7 s *during* the glide (875.2 Hz at that instant) continued smoothly from the current value toward 660 (842.7 at +5 ms, 769.4 at +20 ms, 698.5 at +50 ms, 660.2 at +200 ms): no restart from the old target, no click. `Lag` keeps its state across sets; a def-level `Lag` therefore implements glide for legato, and the gliding is independent of the OSC delivery time
  (the set only moves the target at its timetag).
- **Onset accuracy (answers "sample-accurate?")**: ten `/s_new` at timetags landing at sample offsets 0, 7, 14, ... 63 within a block:
  - `Out.ar` voices start at the **block start** - early by 0 to 62 samples (`Out_delta_samples` = +1, -6, -13, ..., -62), i.e. up to **1.29 ms at 48 kHz**; the timetag offset is lost.
  - `OffsetOut.ar` voices start at the exact sample (`delta` = +1 for all ten; +1 is the one-sample SinOsc sin(0) = 0). 
  **Every engine def in this repo uses `Out.ar`** (`engines/defs/*.ts`, grep), so scheduling alone gives block-accurate onsets (~1.3 ms jitter at 48 kHz, 1.45 ms at 44.1 kHz);
  sample accuracy needs `OffsetOut` (core UGen, allowed by the "core UGens only" rule) in the engine defs. It is a one-line change per def but changes the master-bus write for voices; `granular.ts` writes `Out.ar(out, sig)`, same.
- Legato by `/n_set freq` on a *running* voice: the voice's envelope is untouched (no new `/s_new`, no retrigger), so it is a plain scheduled set as above; `Lag` supplies the glide. The release/steal rules of 5 still apply to the voice id that stays alive.

## Design implications (for the clock grill, #46)

1. **No encoder work; add a send path.** Add `ScServer.sendBundle(timetag, messages)` and a `{ at }` option on `sNew`/`nSet`; keep `encodeBundle`. Fix `MAX_UDP_PACKET` to 9216 on macOS (8 x 2 chord = 2.7 KB fits; a bundle should never need more).
2. **Clock source: wall time, sub-ms, float.** `performance.timeOrigin + performance.now()` into `ntpTimetag`. `Date.now()` costs up to 48 samples. No drift against scsynth in 75 s; scsynth re-syncs to wall time every 20 s, so it follows OS time steps and Node's `timeOrigin` does not (re-anchor if you care).
3. **Lookahead is a function of the device, not a constant.** Measured here (512-frame buffer @48 kHz): bundles with <15 ms lead are late (reported only on stdout, still played at once), >=20 ms is clean. Plan **40-50 ms** of lookahead for arp steps (hardware ~20 + Node jitter up to ~16 ms under load + margin),
   and allow a short first-note lead (20-25 ms) or an immediate (timetag 1) send for a live key press. The grill should decide the scheduling window (how far ahead the clock tick queues steps; e.g. a 10-25 ms timer queueing ~50-75 ms ahead) and whether lateness is observable (it is not over OSC; only stdout, which the repo forbids as a correctness signal, so treat late as unobservable and keep margin).
4. **Sample-accuracy decision**: timetags alone give only block-accurate onsets (up to 63 samples early). Either accept ~1.3 ms, or switch engine defs to `OffsetOut` (exact sample, measured). Decide in the grill; it affects every def and the capture/spectral tests.
5. **MIDI clock in is separate from this.** scsynth's timeline is wall time, so an external clock (Logic) must be mapped to wall-clock timetags in Node; the 40-50 ms lookahead is the jitter budget that mapping has to fit in (tempo changes mean re-planning the queued steps, which can only be done by `/clearSched` (global, kills everything) or by scheduling only a short window ahead). **Keep the scheduled window short so tempo changes and transport stop cost little**: there is no per-bundle cancel in scsynth.
6. **Voice manager** (5): add a `pending` voice state with a start time; schedule releases and steals with a timetag >= the start (never an immediate `/n_set` for a pending id); count voices against the cap at the future start time; reset the manager and the arp timers on every CmdPeriod era (pending voices get no `/n_end` after `/clearSched`).
7. **Hygiene**: cap pending bundles well under 2048 and count them in Node (overflow is silent); do not use `/clearSched` for anything except Panic (it also clears sclang's own bundles); treat `/n_go` as 15-22 ms early relative to audible time.
8. **Open items the grill may want measured next** (not done here): Electron main-process timer jitter under a real renderer load; a smaller hardware buffer (64-256 frames) to see the lookahead floor fall; system sleep/wake and wall-clock steps; the gate latch with a scheduled release inside the repo's real defs.

## Not verified

- Electron main-process jitter (only plain Node, idle and with simulated 3-15 ms blocks).
- Other output devices / buffer sizes; one device (512-frame, 48 kHz) was measured.
- Behaviour after sleep/wake or a stepped system clock.
- The repo's real SynthDefs (gate latch) with scheduled releases; the probes use hand-built SCgf defs (Linen, silent).
- Sample accuracy in *realtime* was inferred from the NRT run plus the identical source loops; the realtime probes cannot see sample positions without recording audio.
- The post-Panic in-flight UDP window (5.5).

## Probe index

| Script | What it does | Output |
|---|---|---|
| `probes/osc-lib.mjs` | OSC encode/decode, NTP, SCgf writer, scsynth launcher (port scan from 57117) | - |
| `probes/rt-probe.mjs [lead lifecycle clearsched queue size size2 drift chord]` | realtime scsynth experiments, silent | `results/rt-*.json` |
| `probes/nrt-probe.mjs` | `scsynth -N` renders: onset quantization, `/n_set freq`, Lag | `results/nrt.json` |
| `probes/node-clock-probe.mjs [seconds]` | Node clock resolution/drift and timer jitter | `results/node-clock.json` |
