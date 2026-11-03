# Seams for a step sequencer and multitimbral play

Research for issue #69 (map #68, music workstation roadmap). Code cited at `origin/main` (`aa08d9b`). Nothing was booted or played.

## Question

What does the code already offer a step sequencer or groovebox, and what is missing? Specifically: the `Clock` and `Scheduler` seams, the rack's `scheduleNoteOn`/`scheduleNoteOff`, voice ownership by source, whether more than one engine can sound at once (and whether multitimbral play is a rack change or a voice-manager change), how per-step parameter locks could reach a voice, the bundle and pending-voice limits, and SuperCollider prior art.

## Answer

The scheduling core for a sequencer exists and is reusable: a time base shared by the clock and timetags (`perform/clock.ts:45`, `perform/scheduler.ts:32`), a bundle sender with a queue cap (`perform/scheduler.ts:83-95`), timetagged note-on/off that create `pending` voices (`engines/rack.ts:1014-1033`, `engines/voice-manager.ts:127-135`), and per-source ownership of voices and pedals (`engines/voice-manager.ts:81-85`, `:137-145`). The arp is already a clock-driven player on exactly these seams.

What is missing:

1. **Only one engine plays new notes.** `EngineRack` has a single `#active` engine (`engines/rack.ts:406`) and every note path resolves to it (`noteOn` at `:988-989`, `playNotes` at `:1081`). The server side and the voice bookkeeping already support several engines (one group per engine, `server/layout.ts:23`, `:33-36`; one `VoiceManager` per engine behind `VoiceRouter`, `engines/voice-manager.ts:657`). So multitimbral play is mainly a **rack** change (part-to-engine routing and per-part arp/clock state), with the voice manager needing little change. Its every-engine ops (`VoiceRouter.noteOff` with no engine, `releaseSource`, `sustain`: `voice-manager.ts:691-693`, `:723`, `:696`) already route releases correctly.
2. **No per-step parameter lock path.** The only per-voice writes are `spawn`, `release` and `retune` (`VoiceIntent`, sent in `rack.ts:1162-1186`). Ordinary param changes go through a coalesced `/n_set` on the whole engine group (`rack.ts:1242-1251`). A step lock needs a new intent type (or a generic per-node `/n_set` at a timetag) queued like a release, so it lands after the voice's `/n_go`.
3. **No sequencer state, pattern model or step timer.** The arp is the only consumer of `Clock` steps (`perform/arp.ts:19`, `:47`).

Limits a dense pattern hits:

- Node-side cap: `MAX_SCHEDULED_BUNDLES = 1024` datagrams queued (`perform/scheduler.ts:29`), enforced in `at()` (`:87-91`). The `2048` in the issue and in the comment at `scheduler.ts:25-27` is scsynth's own queue size, as that comment states; it is not the Node cap.
- UDP: `MAX_BUNDLE_DATAGRAM = 9216` (`osc/encode.ts:22`). `splitBundle` (`osc/encode.ts:137-156`) splits one bundle into several datagrams with the same timetag, and throws `OscSizeError` if a single message does not fit (`:143-144`). A step pattern with many locks will split, so one step can cost several queue slots.
- Lookahead: `LOOKAHEAD_MS = 50` (`perform/scheduler.ts:22`). Bundles cannot be recalled, so a sequencer that schedules further ahead than this loses edit responsiveness.
- Voice cap: `voiceCap` per engine (`engines/catalog.ts:113`). A pending voice counts against the cap at its start time (`voice-manager.ts:127-135`), so dense chords can steal.

Prior art: SuperCollider's `Pbind`/`Pdef` (help: `/Applications/SuperCollider.app/Contents/Resources/HelpSource/Classes/Pbind.schelp`, `Pdef.schelp`) describe patterns as event streams replaceable while playing; the same shape maps onto a per-track step list read by the clock.

## Seams in the code

| Seam | Location | What it gives a sequencer |
|---|---|---|
| Time base | `perform/scheduler.ts:32-34` (`wallClockMs`); `perform/clock.ts:45` (`mainClockNow` is the same function) | One clock for steps and timetags |
| Lookahead | `perform/scheduler.ts:22` (`LOOKAHEAD_MS = 50`) | Max schedule distance |
| Queue cap | `perform/scheduler.ts:29`, `:83-91` | 1024 Node-side datagrams |
| Bundle send | `server/sc-server.ts:169-174`; split in `osc/encode.ts:137-156` | Same-timetag pieces, 9216 B each |
| Clock | `perform/clock.ts:108` (`PerformanceClock`), beat timer `:376` (Node timers, beat events) | Steps; `BROADCAST_KINDS` keeps beats out of MCP (CLAUDE.md) |
| Scheduled note on | `engines/rack.ts:1014-1023` (`scheduleNoteOn`) → `#noteOn` `:1122` | Timetagged `/s_new` as a `pending` voice |
| Scheduled note off | `engines/rack.ts:1030-1033` | Release at or after the voice's start (`voice-manager.ts:511`, `notBefore`) |
| Send path | `engines/rack.ts:1162-1186` (`#send`); bundles keyed by time | Spawn/release/retune as bundles; rollback on refusal (`:1155-1161` comment) |
| Retune as n_set in bundle | `engines/rack.ts:1179-1180` (`nSetMessage` queued at `intent.at`) | Precedent for a timed `/n_set` on one node |
| Pending voices | `engines/voice-manager.ts:127-135`, `:480-500` (`#spawn`, `state: pending`) | Voices that have not started yet |
| Ownership by source | `engines/voice-manager.ts:81-85` (owner = source, key, chord index), `:589-595` | A `sequencer` source would own its step voices, as `arp` does (`ARP_SOURCE`, CLAUDE.md) |
| Pedal per source | `engines/voice-manager.ts:137-145`, `:295-300` | Pedal state independent per source |
| Cmd-period handling | `engines/voice-manager.ts:352` (`cmdPeriod`), `:365` (`dropUnstarted`) | Pending steps dropped on CmdPeriod |
| Steal rule | `engines/voice-manager.ts` `stealsBefore` (released, then sustained, then held) | Dense steps steal oldest first |
| Multi-engine managers | `engines/voice-manager.ts:657-700` (`VoiceRouter`); `:691-693` (`noteOff` every engine when none named) | Several engines could hold voices |
| Engine groups | `server/layout.ts:23`, `:33-36` | One group per engine, so engines sound in parallel on the server |
| Active engine | `engines/rack.ts:406`, `:642-646` (`select`), `:582-584` | Single note target: the multitimbral gap |
| Arp | `engines/rack.ts:415` (`#arp`, one for the active engine) | Single arp; a per-part arp would need one per part |
| Param writes | `engines/rack.ts:1242-1251` (coalesced `/n_set` on the engine group) | Group-wide; per-voice locks do not exist |

## Options and trade-offs

**A. Sequencer as a new player on the existing seams (recommended shape).** A step timer on `Clock` schedules notes through `scheduleNoteOn`/`scheduleNoteOff` under a sequencer source, mirroring the arp (`perform/arp.ts`). Pros: reuses ownership, cap, stealing, CmdPeriod handling. Cons: single active engine unless the rack changes; LOOKAHEAD_MS limits pattern-edit latency.

**B. Multitimbral as a rack change (part routing).** Add a part-to-engine map in the rack; `noteOn` and `scheduleNoteOn` take the part's engine instead of `#active`. The voice managers and groups already exist. Cons: `#arp` is one per rack today, so each part needs its own arp state and the arp's single-source model needs a per-part source. `select()` semantics change for users who expect one engine.

**C. Multitimbral as a voice-manager change.** Only needed if one engine must hold voices for several parts with separate caps or steal rules. The current per-engine `VoiceManager` already separates them by engine, so this looks unnecessary.

**D. Parameter locks.** (i) Extend `VoiceIntent` with a generic `set` (node, params, at), reusing the timed `nSetMessage` path at `rack.ts:1180` and the notBefore rule (`voice-manager.ts:511`). Costs one bundle datagram per lock. (ii) Apply locks to the engine group at the step time (not per voice). Cheap, but locks would hit all voices of the engine, not one step. (i) is the correct seam for per-step locks; it is a new intent, not a new path.

**E. Pattern model.** Plain arrays per track, or a `Pdef`-style replaceable pattern object read at each step (the Pbind idea). The latter lets edits take effect at the next step without rebuilding the schedule.

## Open decisions for the pillar grill

1. Multitimbral scope: one engine per part (B) or one engine per rack with parts as layers? B needs part-level arp state.
2. Are per-step locks per voice (D-i, one bundle per lock) or per engine group (D-ii)?
3. Should the sequencer's voices use a `sequencer` source (like `arp`, `ARP_SOURCE`), or one source per track?
4. Is LOOKAHEAD_MS (50 ms) acceptable for pattern edits, or should edits quantize to the next step?
5. Should the 1024 Node cap (`scheduler.ts:29`) be raised, or should dense patterns be pre-split per beat?
6. Does the sequencer's state persist in the store like the arp's settings (`store.ts`, `rack.ts:447`)?

## Unverified

- scsynth's scheduler queue size of 2048 (the figure in `perform/scheduler.ts:25-27`) was not checked against SuperCollider source; only the Node cap (1024) is confirmed in code.
- Whether scsynth runs equal-timetag pieces in arrival order at high bundle rates (`osc/encode.ts:133-135` relies on it); not measured here.
- Whether every engine's SynthDef writes to a shared output bus that makes multi-engine mixing safe; the output-bus argument was not traced in `rack.ts` spawn params.
- Bundle-count behaviour under a real dense pattern: no integration run was done (the task forbids booting SC).
- Pbind/Pdef behaviour was read from the installed help files only, not run.
