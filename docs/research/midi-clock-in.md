# MIDI clock in from Logic Pro over Web MIDI

Research for wayfinder ticket #45 (map #43, performance layer; feeds the clock grill #46).
Researched 2026-10-25. Read-only on the codebase; nothing was run (no SuperCollider, no Electron, no probes).

**Confidence key.** Every fact carries a URL. "Verified" = read in the cited primary source. "Unverified" = could not be confirmed from a primary source this session; treat as a hypothesis for #46 or for a later probe. Chromium source was read at `HEAD` (via googlesource), not at the Electron 44 tag. Electron 44 ships Chromium 152.0.7977.54 ([Electron 44 blog](https://www.electronjs.org/blog/electron-44-0)), so the code path may differ slightly (see Q3).

## Where the app is today

- `packages/app/src/renderer/src/input/midi-parse.ts` returns `null` for every status byte `>= 0xF0`, so clock/start/stop are dropped before anything sees them. In `web-midi.ts`, `onMessage` returns on `null` before `onActivity`, so a clock stream does not light the MIDI LED either.
- By default every connected input plays (`inputs()` in `web-midi.ts`). A clock from the wrong device would therefore also be heard, unless clock gets its own source selection.
- `packages/app/src/main/permissions.ts` grants only `midi`, never `midiSysex`, and `--disable-features=BlockMidiByDefault` is set (README, Playing, Web MIDI).
- Electron is pinned at 44.0.0 (`packages/app/package.json`).

## Findings, by ticket question

### 1. Logic Pro as master

- **Where.** `File > Project Settings > Synchronization > MIDI` tab. Settings are saved per project. Verified: [Apple, Sync multiple MIDI devices to Logic Pro for Mac](https://support.apple.com/en-al/102005) (Logic Pro 10.4.5 or later; up to 16 devices).
- **Per destination.** Pick a destination in the pop-up (a device or port), tick **Clock**, optionally set **Delay [ms]** (negative = clock transmitted earlier, positive = later) and **PDC** (plug-in delay compensation). Verified: same article.
- **Older wording.** In Logic 10.1 the checkbox read "Transmit MIDI Clock" with Destination 1/2, and the panel needed "Show Advanced Tools". Verified: [Logic Pro 10.1 help](https://help.apple.com/logicpro/mac/10.1/en.lproj/lgcp72142361.html). The label "Transmit MIDI Clock" is not in the current article (it is the per-row **Clock** box), so the ticket's wording maps to that box.
- **Start / Continue / SPP.** Verified in the 10.1 help: every playback start sends a Song Position Pointer; because not all devices process SPP, a real-time Continue is also sent; starting at 1 1 1 1 sends Start instead. The current article gives a **Clock Mode** menu:
  - *Pattern*: sends Start, no SPP; on repositioning, the clock restarts at the next pattern boundary.
  - *Song - SPP at Play Start and Stop/SPP/Continue at Cycle Jump*: Start if playback begins at the song start; otherwise SPP then Continue.
  - *Song - SPP at Play Start and Cycle Jump*: SPP at play start and at each cycle repeat.
  - *Song - SPP at Play Start only*.
  - plus a **Clock Start: at position** field (where clock output begins).
  Source: [Apple 102005](https://support.apple.com/en-al/102005); the iPad guide describes the same two ideas ([Logic Pro for iPad, MIDI sync](https://support.apple.com/guide/logicpro-ipad/lpip35aa9d6a/ipados)).
- **Loop/cycle.** The mode names show Logic can emit Stop, SPP and Continue (or only SPP) at each cycle jump. The article does not state the exact bytes on the wire. Unverified beyond the mode names.
- **Tempo changes.** Not documented in any Apple page read. By definition the clock is 24 per quarter note (Q2), so a tempo change is a changed tick interval; how Logic steps or ramps it is Unverified.
- **Does Logic send F8 while stopped, and FC on stop?** Unverified. Apple's text lists Start/Continue/SPP but never states Stop on the wire. The design must not depend on either.
- **Virtual port on macOS.** Use the **IAC Driver**: Audio MIDI Setup > Window > Show MIDI Studio > double-click IAC Driver > tick "Device is online" > Add a bus (set In/Out connectors) > Apply. Verified: [Apple, Audio MIDI Setup: transfer MIDI information between apps](https://support.apple.com/guide/audio-midi-setup/transfer-midi-information-between-apps-ams1013/mac). Whether Logic exposes its own virtual output port for clock: Unverified (no source found); IAC is the documented route.

### 2. Message set

Verified against the MIDI Association's message summary ([MIDI 1.0 summary of messages](https://midi.org/summary-of-midi-1-0-messages)):

| Byte | Message | Spec text |
|---|---|---|
| F8 | Timing Clock | "Sent 24 times per quarter note when synchronization is required" |
| FA | Start | "Start the current sequence playing. (This message will be followed with Timing Clocks)" |
| FB | Continue | "Continue at the point the sequence was Stopped" |
| FC | Stop | "Stop the current sequence" |
| FE | Active Sensing | optional; once seen, the receiver expects another each 300 ms (max), else assumes the connection is gone |
| FF | Reset | "should be used sparingly" |
| F2 | Song Position Pointer | 14-bit, "number of MIDI beats (1 beat = six MIDI clocks) since the start of the song" |

The spec PDF itself (M1 v4.2.1) is a download linked from [midi.org](https://midi.org/midi-1-0-detailed-specification) and was not read; the table is the Association's own summary of it.

- **Must honour:** F8 (tempo + phase), FA (start, tick count to 0), FC (stop), FB (resume without resetting position).
- **May ignore:** F2/SPP (ticket scope: no chasing beyond start/stop/continue), FE (also filter it so it never counts as "activity"), FF.
- **Edge case:** Logic sends SPP then Continue when it starts anywhere but bar 1 (Q1). With SPP ignored, the arp's step counter will not match Logic's bar position after such a start. Decide in #46 whether to read F2 just to realign the step counter (3 bytes, trivial) or accept a phase offset. This is a design call, not a sourced fact.

### 3. Web MIDI delivery in Chromium / Electron 44

- **Real-time messages are delivered.** Blink's `MIDIInput::DidReceiveMIDIData` filters only SysEx (`data[0] == 0xf0 && !sysexEnabled`); there is no filter on `0xF8-0xFF`. Verified: [midi_input.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/modules/webmidi/midi_input.cc). The W3C spec says "the System Real Time messages will be dispatched as they occur" (they may arrive mid-message) and masks only SysEx without permission. Verified: [W3C Web MIDI API](https://www.w3.org/TR/webmidi/). Chromium's `MidiMessageQueue` pushes a real-time byte out as its own message even while a partial message is buffered. Verified: [midi_message_queue.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/media/midi/midi_message_queue.cc). Each clock tick is thus a one-byte `[0xF8]` event.
- **Permissions.** Real-time messages are not SysEx, so the `midi`-only grant in `permissions.ts` is enough; no `midiSysex`. Electron's permission names: `midi` "Request MIDI access in the Web MIDI API", `midiSysex` "Request the use of system exclusive messages in the Web MIDI API" ([Electron session docs](https://www.electronjs.org/docs/latest/api/session)). The `BlockMidiByDefault` behaviour is the repo's own in-app finding (README, `permissions.ts`); no Chromium source was read for it.
- **Timestamp domain.** `MIDIMessageEvent` is built with a `base::TimeTicks` passed straight to `Event` ([midi_message_event.h](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/modules/webmidi/midi_message_event.h)). `Event::timeStamp` converts it with the window's `Performance::MonotonicTimeToDOMHighResTimeStamp` ([event.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/dom/events/event.cc)), which is relative to the performance `time_origin_` and returns 0.0 for a null time ([performance.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/timing/performance.cc)). So `event.timeStamp` is in the same domain as the renderer's `performance.now()`. The W3C text says only "the time the message was received by the system" and defines no origin for received messages ([W3C Web MIDI API](https://www.w3.org/TR/webmidi/)); the Chromium code is the evidence for the origin.
- **CoreMIDI receive time, not delivery time.** On macOS, Chromium's `ReceiveMidiEventList` converts each packet's CoreMIDI `timeStamp` with `MIDITimeStampToTimeTicks`, which calls `base::TimeTicks::FromMachAbsoluteTime`, then calls `ReceiveMidiData(port_index, data, timestamp)`; `MidiManager::ReceiveMidiData` forwards `timestamp` to clients unchanged ([midi_manager_mac.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/media/midi/midi_manager_mac.cc), [midi_manager.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/media/midi/midi_manager.cc)). So the stamp was taken by CoreMIDI, not when the renderer ran its handler. That is why estimating from `timeStamp` (not `performance.now()` inside the handler) removes renderer main-thread jitter.
- **Resolution/coarsening.** `Performance::ClampTimeResolution` applies a time clamper keyed on cross-origin isolation (same `performance.cc`). The numeric resolution was not confirmed from a source this session. Unverified.
- **Accuracy on macOS.** What CoreMIDI's packet timestamp means (host arrival time in `mach_absolute_time` units) and its jitter over IAC: Apple's `MIDIPacket.timeStamp` page would not render, and Chromium's `time_mac` source was a 404, so both are Unverified.
- **Code-path caveat.** The `HEAD` source uses the CoreMIDI event-list (UMP) path. Electron 44's Chromium 152 may differ from `HEAD`; re-check the tag if timestamps misbehave.

### 4. Renderer to main clock domain

- **Renderer side.** `event.timeStamp` = ms since the renderer's `timeOrigin` (Q3). `performance.timeOrigin + event.timeStamp` is the documented way to get an absolute timestamp: [MDN, Performance.timeOrigin](https://developer.mozilla.org/en-US/docs/Web/API/Performance/timeOrigin) (which also warns the translation can drift across system sleep).
- **Main side.** Node's `performance.timeOrigin` is the Unix time (ms) of process start, and `timeOrigin + now()` approximates current Unix time ([Node perf_hooks](https://nodejs.org/docs/latest-v24.x/api/perf_hooks.html)).
- **Consequence.** Both sides can name an absolute Unix-ms instant, but they come from two independently sampled origins. Their disagreement was not measured (Unverified); treat it as an unknown fixed offset and measure it at runtime.
- **Recommended crossing (design implication, not sourced).** Phase must not cross naively. Send per batch the renderer stamps plus a fresh `performance.now()` at send time; main records its own `performance.now()` at receipt and keeps a minimum-RTT offset estimate (NTP-style). Tempo, phase and transport are then expressed in main's domain.
- **IPC latency.** No source gives a number for Electron IPC latency (Unverified). The Electron docs say only that a `MessagePort` avoids main-process relay after setup and give no figures ([Electron, MessagePorts](https://www.electronjs.org/docs/latest/tutorial/message-ports)). `SharedArrayBuffer` was not researched (it needs cross-origin isolation); at 48 F8 per second at 120 BPM (24 x 2 beats/s, arithmetic) there is no evident need.
- **Why tempo alone is not enough.** The arp must land on Logic's beat, so the estimator must output a phase reference, not just BPM. A vendor makes the same point about heavy filtering: "the location of the midi pulses is lost" ([Eventide support reply, via search result](https://www.eventideaudio.com/?p=140469); vendor statement, not a spec).

### 5. Tempo estimation

- **Arithmetic.** BPM = 60 000 / (tick interval ms x 24). At 120 BPM the nominal interval is 20.83 ms.
- **Moving average.** Hardware receivers average the interval between clocks; a short window tracks tempo changes but is jittery, a long one is steadier but slow ([Elektronauts, OT clock jitter thread](https://www.elektronauts.com/t/ot-clock-out-jitter/57646)). PolyPulse documents the same trade: smoothing is applied because "MIDI clock signals generated by computers are often quite unstable and jittery", and it "reacts a bit slow when the tempo of the external clock changes" ([PolyPulse sync docs](https://docs.lambdasynthetics.com/polypulse/external/sync.html)). Both are vendor/forum sources, not specs.
- **PLL.** A DSP newsgroup thread suggests a digital PLL for tempo recovery; another reply doubts it works well at such low frequencies ([comp.dsp thread](https://www.dsprelated.com/showthread/comp.dsp/334219-1.php)). No worked design was found.
- **Kalman.** No primary source found. Unverified; not recommended for 24 ppqn.
- **Measured jitter.** The only measurement found is the E-RM report: Ableton Live 9 as master at 120 BPM, two slave receivers, 5 minutes, both machines under 50 % CPU load. Master clock cycle-to-cycle jitter: standard deviation 8.43 ms, min -38.36 ms, max +22.24 ms; slave tempo-rate standard deviation 0.114-0.179 BPM; slave beat-offset standard deviation 2.28-2.87 ms. The report observes that this jitter "exceeds the lock-range of the slave PLL". Verified: [E-RM, The Impact of Clock Jitter on MIDI syncable DAWs](https://www.e-rm.de/data/E-RM_report_Jitter_02_14_EN.pdf). **Caveat: the master was Live, not Logic, over USB/DIN interfaces, not IAC, on 2014-era systems.** IAC-on-Logic jitter is Unverified and is the number #46 most needs.
- **Latency vs stability.** The sources support only the qualitative trade (above). Window sizes are not sourced; see Design implications.

### 6. Loss of clock

- **Spec guidance.** The only protocol-level liveness mechanism is Active Sensing: optional, receiver expects a message "each 300ms (max)", else it "will assume that the connection has been terminated" and turn off all voices ([MIDI summary](https://midi.org/summary-of-midi-1-0-messages)). The spec text read gives clock itself no timeout.
- **Hardware behaviour.** No manual stating a timeout or a hold-last-tempo rule was found. Ableton's external-sync page does not say what happens when clock stops ([Ableton manual, ch. 32](https://www.ableton.com/en/manual/synchronizing-with-link-tempo-follower-and-midi/)). A forum report says Live turns its external sync off when the clock stops ([Sonic Pi forum](https://in-thread.sonic-pi.net/t/sending-midi-stop-when-using-cmd-s/267)); Roland S-1 and J-6 pages show those units ignore external start/stop unless clock is also present ([Roland S-1 support](https://support.roland.com/hc/en-us/articles/32862076336283-S-1-Sequencer-Does-Not-Start-Stop-With-an-External-MIDI-Device)). As a general rule this is Unverified. The ticket's "about 2 ticks at the slowest tempo" is an engineering heuristic, not a sourced standard.
- **uClock.** The MIT Arduino library has no timeout: after ticks stop, `getTempo()` keeps returning the last averaged value ([uClock.cpp](https://raw.githubusercontent.com/midilab/uClock/main/src/uClock.cpp)).
- **Timeout arithmetic.** Tick interval = 2.5 / BPM seconds: 125 ms at 20 BPM, 83 ms at 30 BPM, 42 ms at 60 BPM, 21 ms at 120 BPM. "2 ticks at the slowest tempo" is then 250 ms at 20 BPM or 167 ms at 30 BPM. E-RM saw a master gap near -38 ms, almost two nominal ticks at 120 BPM, so a bare 2-tick timeout at fast tempos could false-trigger on a jittery master. Use max(fixed floor, k ticks at the last tempo).

### 7. Prior art in TypeScript, with licences

Searches (npm, GitHub) found **no TypeScript MIDI-clock follower**. What exists:

| Project | Licence | What it is | Borrow? |
|---|---|---|---|
| [djipco/webmidi](https://github.com/djipco/webmidi) (WebMidi.js) | Apache-2.0 (GitHub API) | Emits `clock`/`start`/`continue`/`stop` as separate events with `timestamp: e.timeStamp` unchanged; no tempo estimation (read `src/Input.js`) | Pattern only: dispatch real-time as separate events, pass the DOM stamp through. |
| [midilab/uClock](https://github.com/midilab/uClock) (C++/Arduino) | MIT (file header, (c) 2025 Romulo Silva) | External-clock mode: inter-tick intervals in a circular buffer, `getTempo()` is a plain mean, 4-tick `SYNCING` start-up, phase-lock step realigns on a quarter-note boundary; no timeout | Ideas only (start-up counter, buffered mean, quarter-boundary realign). A port must keep the MIT notice. |
| [starmandeluxe/WebMidiClockSequencer](https://github.com/starmandeluxe/WebMidiClockSequencer) | MIT (GitHub API) | Web MIDI clock **output** | Not a follower; contents not read. Skip. |
| [x42/jack_midi_clock](https://github.com/x42/jack_midi_clock) | GPL-2.0 (GitHub API) | JACK clock **output** | Do not copy (GPL). |
| [VCVRack/Rack](https://github.com/VCVRack/Rack) | GitHub reports NOASSERTION | Mixed licensing | Do not copy. |

Recommendation: write the follower in-repo (small, pure, dependency-free). Reading an algorithm creates no obligation; copying code from the MIT or Apache projects would require their notices.

## Logic Pro setup steps

For the user, on macOS (steps verified in the Apple pages cited in Q1; items marked U are unverified):

- [ ] Open **Audio MIDI Setup**, Window > **Show MIDI Studio**, double-click **IAC Driver**, tick **Device is online**, add a bus if none exists, click Apply. ([Apple](https://support.apple.com/guide/audio-midi-setup/transfer-midi-information-between-apps-ams1013/mac))
- [ ] Open the project in Logic Pro 10.4.5 or later. On older versions enable *Show Advanced Tools* first. ([Apple 102005](https://support.apple.com/en-al/102005), [10.1 help](https://help.apple.com/logicpro/mac/10.1/en.lproj/lgcp72142361.html))
- [ ] `File > Project Settings > Synchronization`, **MIDI** tab.
- [ ] In a Destination row choose the **IAC Driver bus** and tick **Clock**. Leave PDC off unless needed.
- [ ] Choose **Clock Mode**: *Song - SPP at Play Start and Stop/SPP/Continue at Cycle Jump* sends Start or SPP+Continue; *Pattern* sends Start and no SPP and is simpler for an arp.
- [ ] Optional: set **Delay [ms]** (negative = earlier) and **Clock Start: at position**.
- [ ] In the app, choose the IAC bus as the **clock source** (not built yet; #46 decides how).
- [ ] Press play in Logic: the app should see F8 at 24 per beat, plus Start or SPP+Continue (U: Stop on stop).
- [ ] Settings are per project; repeat for each project (or whether a template carries them: U).

## Design implications for the clock grill (#46)

1. **Clock gets its own input selector.** Every input plays today; clock must be a separate choice (default off) so a hardware clock cannot take over and note inputs do not each carry a clock handler. Attach a clock handler only to the selected port.
2. **Classify real-time before `parseMidi`.** `parseMidi` drops `>= 0xF0` (documented, tested). Add a thin classifier (`F8`, `FA`, `FB`, `FC`, `FE`, others) that runs first, keeps `event.timeStamp`, never calls `onActivity` per tick (48/s at 120 BPM), and never touches the stuck-note logic. Renderer-only; no permission change (Q3).
3. **Use `event.timeStamp`, not arrival time.** Chromium carries CoreMIDI's receive stamp (Q3), so estimating from stamp deltas drops main-thread jitter. How clean that stamp is over IAC is the one unmeasured number.
4. **Cross a state, not raw ticks.** Estimate in the renderer, send main a small message `{bpm, tick index, phase stamp, transport}` at a low rate plus transport events immediately, with a clock-offset handshake (Q4). Default to `send`; a `MessagePort` only if a measurement says IPC is the bottleneck.
5. **Filter (proposal, validate by probe; not sourced).** Fit tempo and phase together from the last N ticks (least-squares of stamp against tick count, N a multiple of 24) rather than a mean of intervals alone, which loses phase. Clamp outliers so a single -38 ms-class gap does not move tempo. Larger N is steadier but slower to follow a Logic tempo change; reset the window on a jump above a threshold. Pick N from the probe.
6. **Loss of clock.** Hold the last tempo for max(floor, k ticks at the last tempo), then stop the arp and fall back to internal tempo (the map's external-to-internal fallback). Not a bare 2 ticks (Q6).
7. **Transport.** FA = reset step counter and start; FB = resume at the current step; FC = stop (release arp notes, honour latch rules). If F2 is ignored, a Logic start away from bar 1 leaves the step counter off from Logic's bar (Q2).
8. **A timestamp is a schedule.** The arp should schedule each step from the predicted tick time in main's domain with lookahead (map rule: timetag = schedule), not step on message arrival.
9. **README.** Document the IAC route (steps above) and that Logic's Clock Mode decides whether Start or SPP+Continue is sent.
10. **Optional probe after #46.** Log `event.timeStamp` deltas from Logic over IAC for a few minutes at several tempos, with a cycle and a tempo change. One run answers Q3 accuracy, Q5 jitter, Q4 offset and Logic's cycle/tempo/stop behaviour, all unverified here.

## Unverified (not confirmed from a primary source)

- What Logic puts on the wire at stop, at a tempo change, and at a cycle jump (beyond the mode names); whether it sends F8 while stopped; whether it has a virtual output port apart from IAC.
- CoreMIDI packet timestamp semantics and jitter over IAC (Apple's page would not render); Chromium's `TimeTicks::Now` basis on macOS (source 404).
- The numeric resolution of the Performance clamp, and the renderer-to-main offset size.
- Electron IPC / MessagePort latency.
- Hardware synths' loss-of-clock behaviour and timeouts (only anecdotal reports).
- IAC-specific jitter (E-RM measured Ableton Live over hardware interfaces).
- Kalman filtering for MIDI clock; any TypeScript follower library.
- Chromium 152's code path (source read at `HEAD`).
- The MIDI 1.0 PDF itself (the Association's summary table was read instead).
