# MIDI clock out from the renderer: timing, queueing and permissions

Research for wayfinder ticket #123 (map #120, step sequencer). Researched 2026-11-15.
Read-only: no SuperCollider booted, no sound, no MIDI sent, no product code changed.

Decision taken (not re-opened): the app sends MIDI clock out (F8 x24 per quarter, FA start, FC stop) to one chosen Web MIDI output, only while the clock source is internal. No clock thru, no song position pointer.

**Confidence key.** "Verified" = read in the cited primary source at the cited revision. "Unverified" = not confirmed from a primary source or not measured; treat as a hypothesis for a probe.

Primary sources used:
- W3C Web MIDI API, https://www.w3.org/TR/webmidi/ (read in full text form; section anchors below).
- Blink (Chromium) sources at `HEAD` on googlesource: `third_party/blink/renderer/modules/webmidi/midi_output.cc`, `midi_output.idl`, `midi_access.cc`, and `media/midi/midi_manager_mac.cc`, `media/midi/midi_manager.cc`, `media/midi/midi_message_queue.cc`. Electron 44 ships Chromium 152 (per `docs/research/midi-clock-in.md`); the tagged source was not read, so every Chromium fact below carries that caveat (section 6).
- Repo files, cited by `path:line` at the commit this branch was cut from (`origin/main` @ f902788).

---

## 1. Who computes pulse times

**Recommendation: main owns the grid; the renderer is only the port writer.** Main already owns the internal clock, the phase and the transport, so pulse times belong there. The renderer does the one thing only it can do: call `MIDIOutput.send(data, timestamp)`.

Relevant existing code:
- `packages/sc-core/src/perform/clock.ts:8`: the clock's time base is `performance.timeOrigin + performance.now()` (`mainClockNow`).
- `packages/sc-core/src/perform/clock.ts:45`: `export const mainClockNow = wallClockMs`, the same function as the scheduler's.
- `packages/sc-core/src/perform/clock.ts:48-60`: `ClockStep` (index, beat, `timeMs`) and the `Clock` interface (`now()`, `bpm`, `source`). Its step times are the grid a pulse grid would be derived from; pulses are 1/24 of a beat, so a MIDI-out pulse source is a sibling of the arp's step source, not a new clock.
- `packages/sc-core/src/perform/scheduler.ts:32-34`: `wallClockMs()` is the single time base for timetags.

Inbound (`packages/app/src/renderer/src/input/midi-clock.ts`) is the mirror image and already decided the shape:
- `midi-clock.ts:1-20` (header): the renderer reads F8/FA/FB/FC, fits tempo and phase on `event.timeStamp`, and sends main *state*, not ticks.
- `midi-clock.ts:27-30`: `CLOCK_HANDSHAKES = 3` round trips, and `CLOCK_SEND_INTERVAL_MS = 100` (about 10 Hz) for refinements.
- `midi-clock.ts:63`: `handshake(page)` is the clock-offset call.
- `packages/sc-core/src/engines/perform/clock-schema.ts:91`: `ClockHandshake = { timeOrigin, now }`; `clock-schema.ts` (`clockFollowSchema`, comment above it) says `phaseAtMs` is on the page's `performance.now()` base and main converts it with the handshake's offset.
- `packages/app/src/main/instrument-host.ts:407`: `this.#clock.handshake(page)` runs when the source becomes `midi`.

**How the outbound direction would use that handshake.** Pulse times must cross from main's domain into the page's domain, the inverse of the inbound conversion:
1. The page's absolute time is `page.timeOrigin + page.now`. The handshake already gives main both numbers for the page, and main keeps the smallest-RTT offset (`midi-clock.ts:27` comment). Main therefore already holds `offset = mainAbs - pageAbs`.
2. The outbound pulse grid is computed in main, in `wallClockMs()` (`clock.ts:8`). Converting a pulse time for the page is `pageRelative = (mainAbs - offset) - page.timeOrigin`, which is the number `send()` takes (section 2).
3. The handshake runs today only when the clock source becomes `midi` (`instrument-host.ts:407`). Outbound needs it to run when MIDI out is enabled on an *internal* source, so the trigger has to be widened. Nothing else changes.

**Renderer role.** The renderer receives a small grid description from main, `{bpm, phase in page time, running}`, and a pump enqueues pulses up to a lead ahead (section 3). Main sends transport (FA, FC) and tempo/phase changes as they happen. It does not send per-tick IPC.
- Alternative A, rejected: main emits each F8 over IPC with a timestamp about 50 ms ahead. That is 48 messages/s at 120 BPM, and any IPC jitter eats the lead. The inbound side already argues against per-tick traffic (`midi-clock.ts:1-20`: "Main gets the follower's state, not ticks").
- Alternative B, recommended: main sends the grid, the renderer pump enqueues. The pump re-runs on a timer, so timer jitter only matters if a pump tick runs later than the lead.

Storage of the chosen output: see section 7.

## 2. The Web MIDI `send(data, timestamp)` contract

**W3C text (Verified, https://www.w3.org/TR/webmidi/):**
- IDL: `undefined send(sequence<octet> data, optional DOMHighResTimeStamp timestamp = 0);` and `undefined clear();` (`#dom-midioutput-send`, `#dom-midioutput-clear`).
- `timestamp`: "The time at which to begin sending the data to the port ... a number of milliseconds measured relative to the navigation start of the document. If `timestamp` is set to zero (or another time in the past), the data is to be sent as soon as possible. Multiple calls to `send()` with the same timestamp must result in the data being sent in the order the calls were made." (`#dom-midioutput-send`.)
- `clear()`: "Clears any enqueued send data that has not yet been sent from the MIDIOutput's queue." (`#dom-midioutput-clear`.)
- Port close: on close, an output "clear[s] all enqueued send data" when the port is not connected or is pending, and otherwise "Clear any enqueued send data in the system with timestamps in the future, then finish sending any send messages with no timestamp or with a timestamp in the past or present" (`#dom-midiport-close` steps 5-6).
- Maximum look-ahead: **the spec sets none.** It defines no upper bound on a future timestamp and no queue depth.

**Chromium (Verified at HEAD, cited files):**
- `midi_output.cc` `MIDIOutput::send` (both overloads, the timestamped one at lines ~266-281): a timestamp of 0 becomes `base::TimeTicks::Now()`; otherwise it becomes `GetTimeOrigin(context) + Milliseconds(timestamp)`. So the timestamp is relative to the page's time origin, the same domain as `performance.now()`.
- `midi_output.cc` `SendInternal` (~347-368): if the port is still opening, the message is parked in `pending_data_`; otherwise `midiAccess()->SendMIDIData(port_index_, bytes, timestamp)` is called straight away. There is no look-ahead cap in Blink.
- `midi_output.cc` `DidOpen` (~328-339): on a failed open it discards `pending_data_`; on success it flushes the parked messages in order.
- **`clear()` is not implemented.** `third_party/blink/renderer/modules/webmidi/midi_output.idl` (fetched at HEAD) reads `// TODO(toyoshim): implement void clear()` and declares only the two `send` overloads.
- Backend, macOS: `media/midi/midi_manager_mac.cc:328-389` (`SendMidiData`): the timestamp is converted with `TimeTicksToMIDITimeStamp` (line ~336), the bytes are packed into UMP words, and each list goes through `MIDIEventListAdd(..., coremidi_timestamp, ...)` then `MIDISendEventList` (lines ~382-385). **So the future-timestamp scheduling is done by CoreMIDI**, not by Chromium. `kCoreMIDIMaxEventListSize = 65536` (line 41) limits list size, not look-ahead.
- Chromium's `MidiManager::DispatchSendMidiData` (`media/midi/midi_manager.cc:174-180`) is a `NOTREACHED()` stub: the platform manager overrides it.

**What this means for tempo change and stop with pulses queued (Verified for the mechanism; the window size is Unverified):**
- Pulses queued in CoreMIDI with future timestamps **cannot be recalled**, because `clear()` is not implemented in Blink at this HEAD. A pulse that is already queued will go out at its timestamp, after any later message sent without one.
- A stop (FC) sent with timestamp 0 is sent "as soon as possible", but it lands *behind* any future-stamped pulses already in CoreMIDI, since those are sent at their own times. So pulses queued past the stop instant still go out after FC.
- The overrun is therefore bounded by the **lead**, the amount of future time the pump keeps queued. Keep the lead small. At 120 BPM a pulse is 20.8 ms apart, so a 50 ms lead holds 2-3 pulses; the worst case after a stop is about that many extra F8, after FC. Receivers that honour FC ignore pulses while stopped; whether Logic sends F8 while stopped is Unverified (`docs/research/midi-clock-in.md`, Unverified list).
- A tempo change is the same case: queued pulses keep the old interval for up to one lead, then the new grid applies.

## 3. Jitter and queue depth, against `LOOKAHEAD_MS = 50`

- The repo's scheduler uses `LOOKAHEAD_MS = 50` (`packages/sc-core/src/perform/scheduler.ts:22`), with the comment "the measured ~25 ms worst-phase floor plus Node jitter and margin". That number was measured for **scsynth over OSC**, not for CoreMIDI.
- The inbound research gives the only jitter figure found for any MIDI clock path: E-RM, Ableton Live 9 as master, 120 BPM, master cycle-to-cycle standard deviation 8.43 ms, min -38.36 ms, max +22.24 ms (`docs/research/midi-clock-in.md`, section 5, Verified). **That is a master's tick generation over hardware, not CoreMIDI timed sends from Chromium, and it is 2014-era.** It bounds nothing about this path.
- What matters for a timestamped send is the lead against the **pump's** lateness, not the lead against wire jitter. If the pump enqueues a pulse before its timestamp, the wire time is set by CoreMIDI. Lateness is a failure only when the pump runs after the timestamp has passed.
- Queue depth: at 24 ppq, a lead L holds `ceil(L / pulseInterval)` pulses. At 120 BPM, L = 50 ms holds 3. At 300 BPM (the top of the internal range, 20-300 BPM per the #46 clock decision recorded on map #43) pulses are 8.3 ms apart and L = 50 ms holds 6. Any bound on the queue is only a CoreMIDI-side limit, which is Unverified.
- **Recommendation for the lead:** start at `LOOKAHEAD_MS` (50 ms) to match the scheduler, keep it a separate constant (`MIDI_OUT_LEAD_MS`), and tune it by probe. The pump runs every 10 ms, so at 50 ms it can be late by about 40 ms before a pulse is lost. That is the same margin the scheduler relies on.
- **Expected jitter, measured:** none. The stated figures above are the only numbers, and none describes this path.

## 4. Permissions: is `midi` without `midiSysex` enough for real-time bytes?

**Yes, on the spec and on the Blink code path as read. Verified in part.**
- Spec: `midi` with `sysex: false` is the default, and `sysex` is defined as "whether the ability to send and receive System Exclusive messages is requested or allowed" (`https://www.w3.org/TR/webmidi/`, `MIDIOptions`/`MIDIPermissionDescriptor` `sysex`). Only System Exclusive is gated; System Real-Time bytes (0xF8, 0xFA, 0xFB, 0xFC) are not SysEx. The spec also says real-time messages are dispatched as they occur (`docs/research/midi-clock-in.md`, Q3, Verified).
- Blink: `MIDIOutput::SendInternal` (`midi_output.cc:359-360`) calls `MessageValidator::Validate(array, exception_state, midiAccess()->sysexEnabled())`. The validator (`midi_access.cc`, `MessageValidator::Process`) rejects a `0xF0` SysEx message when `sysex_enabled` is false. Real-time bytes are not `0xF0`, so they pass. **Partly Unverified:** the validator body is in a file that did not fetch cleanly (`message_validator.cc` returned empty). The gating is read from the call signature and the spec, not from the validator's own lines.
- Repo: `packages/app/src/main/permissions.ts:3` and `:36-47` grant `midi` only, with `MIDI_WITHOUT_SYSEX_SWITCH` (`:43`) turning off `BlockMidiByDefault`. The real-time bytes need no change to that grant. **A probe is still needed:** send F8 from the page under the actual grant, with the BlockMidiByDefault switch on and off, and confirm the port receives it.
- Output permission: the output side needs `requestMIDIAccess`, which is the same `midi` grant as input. No separate output permission exists in the spec.

## 5. The Logic probe (#59) and map #43: what is already established

- #59 ("the open Logic-over-IAC probe") is a **plan** in its comments (59.1-59.8). Its results are not recorded in the ticket, and 59.8 says the follower runs on provisional constants until the probe lands. **Nothing about outbound clock was measured by #59.** Its passes are for MIDI clock *in* from Logic (Song mode SPP, cycle, ramp, stop and start).
- The outbound direction has no probe yet. The cheapest one reuses #59's harness: an IAC loopback, with pulses sent from the page and timestamped on the receive side, to measure wire spacing and the late-send behaviour at a 50 ms lead.
- Map #43 (performance layer) decided the clock in: internal tempo and MIDI clock in, Logic as master, the follower in the renderer and a handshake (`https://github.com/Asdisarson/ultimate-synthesizer/issues/43`, "Decisions so far"). Nothing there contradicts the outbound design; it adds the reverse of the handshake (section 1).

## 6. Chromium-version caveat

Chromium facts above are read at `HEAD`. Electron 44 ships Chromium 152 (per the Electron 44 blog, cited in `docs/research/midi-clock-in.md`). Re-check the tag for: `MIDIOutput::clear` (still a TODO at HEAD), the `SendInternal` queueing, and `SendMidiData`'s use of `MIDIEventListAdd` with a timestamp. If `clear()` has landed in 152, the stop overrun in section 2 shrinks to zero; the design does not depend on it.

## 7. Files a build would touch, and where the output id lives

**Build files (none touched by this research):**
- `packages/app/src/renderer/src/input/` (new `midi-clock-out.ts`, sibling of `midi-clock.ts`): the pump, the timestamped `send`, the grid conversion. Reuses `MidiPortLike` (`web-midi.ts:37-45`), extended with `send(data, timestamp)`.
- `packages/app/src/renderer/src/input/web-midi.ts`: add an output list next to `inputs()` (`:154`); today it has none.
- `packages/app/src/main/instrument-host.ts:407`: widen the handshake trigger to MIDI out on an internal source; send the grid and transport.
- `packages/sc-core/src/perform/` (a `ClockOut` next to `clock.ts`): pulse-time computation from `Clock`/`ClockStep`, pure, testable.
- `packages/sc-core/src/engines/perform/clock-schema.ts`: a schema for the grid sent to the renderer, beside `clockFollowSchema`.
- `packages/app/src/main/permissions.ts`: no change expected (section 4).
- `packages/app/src/shared/surface-policy.ts`: a new IPC channel needs a row there (`CLAUDE.md`, control surface rule). Confirm whether the output selector is surface-facing; it is hardware setup and probably `refused`.

**Storage of the chosen output: `settings.json`, not a preset and not `state.json`.**
- `packages/app/src/main/settings-store.ts:14`: `midiInput: z.string().min(1).nullable()`; `:23` default `null`; `:36` optional for patches; `:45` the default object. The chosen **input** is already stored there, as hardware setup. A `midiOutput` field goes beside it, with the same shape and the same default.
- Precedent for "hardware setup, never a preset's": `CLAUDE.md` says MIDI learn mappings are "the hardware setup's, never a preset's" (`packages/sc-core/src/engines/midi-learn.ts`, `RackState.midiLearn`). The output id follows the input id, not the preset.
- The clock *source* (internal or midi) is global state in `state.json` `clock{bpm, source}` (#50 decision). Outbound needs only the output id in settings, and the source already decides whether it runs.

## Recommendation

1. Main computes the pulse grid in `wallClockMs()` time and sends the renderer a grid (`bpm`, phase in page time, `running`) plus FA/FC as transport events. The renderer runs a 10 ms pump that enqueues F8 with timestamps up to a lead ahead. No per-tick IPC.
2. Lead: 50 ms as a separate `MIDI_OUT_LEAD_MS` constant, to match the scheduler; tune by probe. Stop and tempo-change overrun is bounded by the lead (about 2-3 pulses at 120 BPM), because `clear()` is not implemented in Blink.
3. Outbound time conversion reuses the clock-offset handshake (`midi-clock.ts:27`, `instrument-host.ts:407`), run also when the source is internal and MIDI out is enabled.
4. Permission: `midi` alone covers real-time bytes (spec and Blink reading); confirm by probe with the BlockMidiByDefault switch both ways.
5. Store the output id in `settings.json` next to `midiInput` (`settings-store.ts:14-45`), not in a preset.

## Unverified

- Jitter of Chromium's timestamped `send` through CoreMIDI on macOS: no measurement exists for this path, and the 8.43 ms figure is for a different master.
- How far ahead CoreMIDI accepts a future timestamp, and whether it has a queue depth. The spec sets no limit; the Chromium path shows none in Blink, and CoreMIDI's own limit is unread.
- Whether `MIDIOutput.clear()` is implemented in Electron 44's Chromium 152 (HEAD has a TODO).
- The validator body (`MessageValidator::Process`): the file did not fetch cleanly, so the SysEx gating is read from the call and the spec.
- Whether Logic sends F8 while stopped, and its behaviour at stop, tempo change and cycle (`docs/research/midi-clock-in.md`, Unverified).
- Renderer pump lateness under load in Electron, and the renderer-to-main offset size.
- Whether a real-time byte sent under `BlockMidiByDefault` with only `midi` is actually delivered on this machine: this is the code reading, not a run.
- The 50 ms lead's adequacy for MIDI: borrowed from scsynth, never measured against CoreMIDI.
- #59's probe results: none recorded; the probe has not established any outbound fact.
