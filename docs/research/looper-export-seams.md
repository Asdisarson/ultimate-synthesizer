# Seams for a clock-synced looper and WAV/MIDI export

Ticket: Asdisarson/ultimate-synthesizer#71 (map #68, music workstation roadmap). Blocks #73 and #76.
Branch `research/looper-export-seams`, from `origin/main`. Read-only research; no code changed.

## Question

How would capture and export fit? Specifically: (1) can a looper record into a buffer from
`BufnumAllocator`, quantised to the clock's bars, with core UGens; (2) pre- vs post-effects
capture; (3) overdub and undo cost in buffers; (4) export to WAV out of the audio dir safely;
(5) a pure-JS Standard MIDI File writer at `@latest`, or a hand-rolled one; (6) drag-and-drop of
an exported file from Electron into Logic Pro.

## Answer (short)

- **Looper recording is feasible with core UGens** (`RecordBuf`, `PlayBuf`, both in the core
  `DelayUGens.scx`, verified by string match in the install's plugin dir; not yet loaded on a server),
  with the buffer taken from the session's `BufnumAllocator` view. Bar quantisation is a scheduling problem, not a
  UGen problem: start the record synth (or flip its `run` control) with a timetagged bundle at the
  bar time, inside the 50 ms scheduler lookahead. The clock's bar is already defined (`BEATS_PER_BAR = 4`).
- **Capture point is a real decision.** The only existing tap is post-limiter (`Session.record`
  via the root-tail recorder). Pre-effects capture means the looper taps a bus before `usyn-master`;
  the repo has no per-engine insert chain to tap, so "pre-effects" here means "pre-master".
- **Overdub is one `RecordBuf` with `preLevel`/`recLevel`.** Undo needs a second buffer per loop
  (ping-pong), so memory doubles. Memory, not bufnums, is the real limit (768 bufnums are available;
  ping-pong takes two per loop).
- **WAV export: no writer exists in the repo.** `audio/wav.ts` is a reader only. Two paths:
  Node-side render via `/b_getn` plus a hand-written 44-byte header, or scsynth `DiskOut` into
  `<audioDir>/recordings` followed by a Node copy out (the `importSample` pattern in reverse).
- **SMF: `midi-file@1.2.4` is the smallest pure-JS option that reads and writes** (MIT, zero
  dependencies, `writeMidi`). `@tonejs/midi@2.0.28` and `midi-writer-js@3.2.1` also work but add
  more dependencies. A hand-rolled Format 0/1 writer is around 150 lines and avoids a dependency.
- **Drag-out from Electron needs main-process `webContents.startDrag({ file })`**, triggered over
  IPC from the renderer's `dragstart`. The import direction (`webUtils.getPathForFile`) already exists.
  Whether Logic Pro accepts the drop is unverified.
- **Correction to the ticket:** `engines/capture.ts` is *not* the recorder. It is the `playNotes`
  phrase planner (`captureSeconds`, `playPhrase`). The recorder is `Session.record` (session.ts:573)
  and the sclang `/usyn/record` handler (lang/bootstrap.ts:250).

## Seams in the code

### Recorder (today)

| Seam | Location | What it does |
|---|---|---|
| Session entry | `packages/sc-core/src/session.ts:573-600` | `record(opts)`: clamps to 0.1–60 s, builds `<recordingsDir>/<name>.wav`, sends `/usyn/record`, waits for `/usyn/recdone`, analyzes the WAV. |
| Recordings dir | `session.ts:336-337, 362` | `recordingsDir = join(audioDir, 'recordings')`. scsynth writes recordings itself, so they live in its dir. |
| sclang handler | `packages/sc-core/src/lang/bootstrap.ts:250-275` | `OSCdef \usynRecord` calls `Server.default.record(path, 0, numOut, duration: dur)`; replies `/usyn/recstarted` once `recorder.isRecording`, then `/usyn/recdone` after the file closes. |
| sclang recorder internals | SC `SCClassLibrary/Common/Control/Recorder.sc` (`prepareForRecord` :105-125, `prRecord` :140-141) | Allocates a disk `Buffer` in sclang, then `DiskOut.ar` in a temp SynthDef added with `Synth.tail(node ? 0, ...)`. |
| Tree placement | `packages/sc-core/src/server/layout.ts:17` | Recorder sits at root tail, after `usyn-master`, so recordings carry the post-limiter mix. |
| Master chain | `bootstrap.ts:385-392` | `usyn-master` does `In.ar(0)`, volume, `Limiter.ar(sig, 0.99)`, `ReplaceOut.ar(0, sig)`. |
| Engine output | `engines/defs/additive.ts:41`, `defs/fm.ts:47`, `defs/granular.ts:45`; `engines/synthdefs.ts:74` | Voices write `OffsetOut.ar(out, …)` with `out` defaulting to 0. No per-engine insert effect chain was found. |
| Scope tap precedent | `layout.ts:30` (`SCOPE_TAP_NODE = 999_990_100`, doc comment 25-29) | A node placed after master, freed by CmdPeriod, rebuilt on the tree. The model for any new tap. |
| Constant node ids | `layout.ts:3-22` (header comment), `ENGINES_GROUP` at `:23` | Engine nodes live in constant groups so Node can `/s_new` and `/n_set` without sclang. A looper's record node needs a constant id here too (CLAUDE.md, "Engine nodes go in the constant groups"). |
| Recorder filename | `session.ts:574-575` | Recording name is sanitised with `replace(/[^\w.-]/g, '_')` and forced to `.wav`. Any export or looper file name must reuse this rule. |
| Recorder UGen | `/Applications/SuperCollider.app/Contents/Resources/SCClassLibrary/Common/Control/Recorder.sc:132` | `DiskOut.ar` is built inside `prepareForRecord` (:105-135), and `Synth.tail` is at `prRecord` :141. Its disk `Buffer` is allocated in sclang (0-255), not Node's range. |
| Live recording duration | `session.ts:576, 584` | Cap of 60 s, plus a 15 s reply timeout. |

### Buffers and bufnums

| Seam | Location | Rule |
|---|---|---|
| Range | `server/allocators.ts:13-14` | `BUFNUM_BASE = 256`, `BUFNUM_MAX = 1023`: 768 bufnums. |
| Allocator | `allocators.ts:92-` (`BufnumAllocator`) | `alloc(count)` returns a consecutive block; `view()` gives a rack its own view of the session's shared set; `free(base)` frees only that view's blocks. |
| Free timing | `allocators.ts` header comment on `BufnumAllocator` and CLAUDE.md | Give a bufnum back only after scsynth's `/done` for its `/b_free`. |
| Survival | `allocators.ts` header comment | Buffers survive CmdPeriod. A new set only for a new scsynth. |
| sclang's own range | CLAUDE.md, "Node's bufnums are 256–1023" | sclang owns 0–255 (`Buffer.alloc` in eval'd code, and `Server.record`). A looper must never allocate in sclang. |
| Buffer command | `packages/sc-core/src/server/sc-server.ts:199` (`bufferCommand`) | Async `/b_*` with `/done` reply. |
| Buffer read | `sc-server.ts:230-252` | `/b_getn` returns `/b_setn` in ranges. Node can read a buffer without sclang. |

### WAV and audio dir

| Seam | Location | Rule |
|---|---|---|
| Audio dir | `session.ts:73-84` | The only dir scsynth's file commands reach (`-P`). Nothing that is read as code or config may sit there. |
| Import (copy in) | `packages/sc-core/src/engines/samples.ts:111-140` | `importSample`: probe the source, `mkdir <audioDir>/samples` with mode 0o700, copy, probe the copy. |
| Reader | `packages/sc-core/src/audio/wav.ts:1-80` | `decodeWav`: PCM 16/24/32 and float 32/64 only. **No WAV writer exists.** |
| Header probe | `audio/sound-file.ts` | Header-only probe for WAV/RF64/AIFF/FLAC, used before scsynth reads a file. |
| Analyzer | `audio/analyze.ts:27` | `analyzeWavData`, used by `Session.record` after the file closes. |

### Clock and scheduling

| Seam | Location | Rule |
|---|---|---|
| Bar length | `packages/sc-core/src/engines/perform/clock-schema.ts:35` | `BEATS_PER_BAR = 4`. |
| Lookahead | `packages/sc-core/src/perform/scheduler.ts:22` | `LOOKAHEAD_MS = 50`. Timetagged bundles go no more than 50 ms ahead, and cannot be recalled (CLAUDE.md). |
| Time base | `scheduler.ts:32` | `wallClockMs()`, never `Date.now()`. |
| Timed playback precedent | `packages/sc-core/src/engines/capture.ts` (`playPhrase`) | Node timers only; fine for an audition, not sample-accurate. |

### Electron and drag-and-drop

| Seam | Location | Rule |
|---|---|---|
| Import drop | `packages/app/src/renderer/src/components/SampleDropZone.tsx:11, 34, 88, 95, 103, 109` | Renderer reads `dataTransfer.files` (`droppedFile` at :103), calls `usyn.pathForFile(file)` (:109) inside the drop event. |
| IPC contract | `packages/app/src/shared/ipc-contract.ts:337` | `pathForFile` is a bridge entry (`UsynBridge`, :337). The preload implements it at `packages/app/src/preload/bridge.ts:41` as `webUtils.getPathForFile`. |
| Preload allowlist | `packages/app/src/main/ipc.test.ts:122` | Every IPC channel must appear in the preload's `IPC_CHANNELS`, and the test checks that none are unhandled or unreachable. |
| Window security | `packages/app/src/main/index.ts:55-58` | `contextIsolation: true`, `sandbox: false`, preload at `../preload/index.mjs`. |
| Electron pin | `packages/app/package.json:23` | `"electron": "44.0.0"`. npm `electron` latest is `45.2.1`; `44.10.2` is the newest 44.x. |

### MCP and tools

`packages/mcp/src/tools.ts:148-188`: `sc_record` and "play, record, and hear" call `backend.record`.
Any looper or export tool would follow this shape. Stdout is the MCP transport, so log to stderr only (CLAUDE.md).

## Options and trade-offs

### 1. Looper recording (RecordBuf / PlayBuf, core UGens)

- **RecordBuf** (`/Applications/SuperCollider.app/Contents/Resources/HelpSource/Classes/RecordBuf.schelp`):
  `bufnum`, `offset`, `recLevel`, `preLevel`, `run`, `loop`, `trigger` (jumps to the start),
  `doneAction`. Overwrite is `preLevel 0, recLevel 1`; overdub is both 1.
- **PlayBuf** is the matching reader. `RecordBuf`, `PlayBuf` and `BufWr` all appear as names in the
  core `DelayUGens.scx` (and `DelayUGens_supernova.scx`) in the install's plugin dir. `DiskOut` is in
  core `DiskIO_UGens.scx`. The earlier note that they were not in `IOUGens.scx` was right, but the
  search had missed `DelayUGens.scx`. Not loaded on a server (no boot allowed), so this is a string match.
- **Option A: record synth per loop pass.** A `RecordBuf` synth starts on a bar bundle and frees
  itself at `doneAction: 2`. Simple. The buffer survives CmdPeriod, but the synth is freed by it,
  so a CmdPeriod from eval'd code (`/usyn/cmdperiod`) stops the looper unless it is re-armed.
- **Option B: always-on record synth with `run`.** Lower onset jitter (the synth already exists),
  and the bar start is a timetagged `/n_set` of `run` and `trigger`. Costs one CPU slot while idle.
  Node already has a precedent for timetagged control.
- **Bar sync:** a bar is `BEATS_PER_BAR` beats (clock-schema.ts:35). The scheduler sends bundles
  at most 50 ms ahead (scheduler.ts:22). Any bar-start change must be timetagged and inside that
  window. The loop length is `bars × beats × 60 / bpm` seconds, so tempo changes mid-loop need
  a policy (open decision).

### 2. Capture point: pre- or post-effects

- **Post-master (today's `Session.record`)**: records the limiter output and volume. Looper loops
  would pick up master volume and the limiter, and cannot be exported dry.
- **Pre-master (new private bus)**: a looper tap node placed before `usyn-master` (just after the
  `ENGINES` group, as `SCOPE_TAP_NODE` is placed after master). It needs the voices' `out` to be a
  shared bus, or a bus sum into 0. The repo does not define such a bus today. This is a seam change
  in `layout.ts`, `rack.ts` (`out` control, `synthdefs.ts:74`) and `bootstrap.ts` (master).
- **"Effects" in the repo** means only the master chain (volume, limiter, meters). Per-engine
  insert effects were not found. The `physical` engine's grep hit in `defs/physical.ts` is a
  delay line inside the physical-model voice (the comments at lines 16-38 describe it), not an
  insert effect. So "pre-effects" and "pre-master" are the same tap today.

### 3. Overdub and undo cost

- **Overdub**: one buffer, `preLevel 1, recLevel 1` on the record synth. No extra memory.
- **Undo**: needs the previous state. Two options:
  - *Ping-pong*: two buffers per loop, swap on each pass. Memory 2×, undo is one swap.
  - *Snapshot*: copy the buffer on each overdub (`/b_gen copy`, or Node read via `/b_getn`).
    Memory is paid per undo step, and copies are slow.
- **Sizing** (arithmetic, not measured): 48 kHz float32 is 192 kB/s per channel. A 2 s bar in
  stereo is 768 kB. An 8-bar loop at 120 BPM (16 s) is about 6.1 MB stereo, or 12.3 MB with
  ping-pong. Sample rate and channel count vary by the device, so these numbers are indicative.
- **Bufnums are not the limit.** A loop buffer is one bufnum (multi-channel is still one bufnum),
  so ping-pong takes two. 768 bufnums cover a few hundred loops.
  The real limit is memory and scsynth's buffer allocation time. Any `/b_alloc` goes through
  `bufferCommand` (sc-server.ts:199) and waits for `/done`.
- **Freeing**: give a bufnum back only after `/done` for its `/b_free`. Undo that drops a buffer
  must follow this rule, or the next allocation can land on a buffer still in use.

### 4. WAV export out of the audio dir

- **Option A: scsynth `DiskOut` into `<audioDir>/recordings`, then copy out.** Reuses the existing
  recorder (`session.ts:573`). The header and sample format come from the Recorder defaults
  (`recHeaderFormat` / `recSampleFormat`; the desktop default was not found in the SC class library
  checked, so it is unverified). Copy out is a plain Node file copy from the audio dir to a
  user-chosen path. scsynth never writes to the copy's destination.
- **Option B: Node-side render.** Read the loop with `/b_getn` (sc-server.ts:230-252) in ranges,
  interleave, and write a WAV header plus data in Node. No scsynth file write, and no audio-dir
  write at all. Costs: a hand-written 44-byte header (about 30 lines), and many `/b_getn` round
  trips for a long loop (per-range message size and count are unverified).
- **Recommendation for the seam**: option A reuses the tested recorder and the header-only reader
  path. Option B keeps export entirely out of the audio dir. Both still need `decodeWav` (`wav.ts`)
  to re-read the result, or a writer in `audio/`.
- **Writer libraries** (npm, verified 2026-11-03): `wavefile@11.0.0` (MIT, zero dependencies, has
  `fromScratch` and `toBuffer`; `index.d.ts:144, 170`). `wav-encoder@1.3.0` (MIT, zero deps).
  `node-wav@0.0.2` (MIT, zero deps; old, not recommended). None are native. A hand-written header
  is simpler than any of them for float or PCM output.

### 5. Standard MIDI File writer (pure JS, no native module)

No SMF writer exists in the repo. Verified npm facts:

| Package | Latest | License | Deps | Notes |
|---|---|---|---|---|
| `midi-file` | 1.2.4 | MIT | none | Reads and writes. `writeMidi(parsed)` returns bytes (README:20). Smallest. |
| `@tonejs/midi` | 2.0.28 | MIT | `midi-file`, `array-flatten` | High-level note model; pulls two packages. |
| `midi-writer-js` | 3.2.1 | MIT | `@tonaljs/midi` | Write-only, adds a music-theory dependency. |
| `jsmidgen` | 0.1.8 | MIT | none | Old and write-only. |
| `midifile-ts` | 1.5.2 | MIT | none | Read and write, less used. |

- **Option A: `midi-file@1.2.4`.** One dependency with no transitive deps, pure JS, MIT. Fits the
  "no native modules" rule and the newest-libs rule.
- **Option B: hand-rolled Format 0 or 1.** About 150 lines: header chunk, track chunks, variable-
  length quantities, note-on/off with running status, end-of-track. Zero dependencies and exact
  control of tick resolution. The tests would be the main cost.
- **Ticks**: the clock's step grid (`perform/`) fixes the PPQ choice. Not inspected here.

### 6. Drag-and-drop of an exported file into Logic Pro

- **Electron API**: `webContents.startDrag(item)`, with `item.file` (path) and optional `files`
  (from the electronjs.org docs, web-contents page, `startDrag` section). `startDrag` runs in
  the main process, so the renderer's `dragstart` must send an IPC message, and main calls
  `startDrag` with the exported file's path. The IPC channel must go in the preload allowlist
  (ipc.test.ts:122 checks this).
- **Icon (verified 2026-11-03 against the docs page)**: `item.icon` is a `NativeImage | string` and
  "must be non-empty on macOS". So a drag-out on this app must pass a non-empty icon. The docs do
  not say the icon is required on other platforms. This is a real design requirement, not optional.
- **Logic Pro acceptance**: whether Logic accepts an OS drag of a `.wav` or `.mid` from another
  app into the arrange area is **unverified**. There is no source here for Logic's behaviour, and
  it needs a manual check on a machine with Logic installed.
- **Path safety**: the exported file must be outside the audio dir (see option 4), so Logic and
  the drag source never see scsynth's dir. Logic reads the copied file only.

## Seams the first pass missed

- **CmdPeriod and queued bundles.** A looper's bar-start bundle is timetagged and cannot be recalled
  (CLAUDE.md, scheduler.ts:22). Stop the looper's clock-driven start before any CmdPeriod is sent,
  the same way the arp is stopped (`instrument-host.ts`, Panic). Otherwise a bar bundle can land
  after the `/clearSched` and the tree rebuild.
- **Stopping a looper is not a recall.** Option B's `run`/`trigger` change is a bundle too. Stop and
  reverse decisions must be timetagged at or after the bundle's start, never sent at once (CLAUDE.md,
  "a release or steal of a voice still pending ... is scheduled at or after its start").
- **Node ids.** The looper's record and play nodes need constant ids in `layout.ts` (a new child
  group, or a `ENGINES`-style constant group) and ids from `allocators.ts`. They must not be
  ad-hoc or sclang's (CLAUDE.md, "Engine nodes go in the constant groups").
- **Bufnum ownership on rack detach.** Loop buffers come from a `view()` of the session's
  `BufnumAllocator`, owned by the rack generation. A rack that detaches from a running scsynth frees
  every block it holds (CLAUDE.md, README Architecture notes). Undo's dropped buffers and the loop
  buffers must follow the `/done`-before-reuse rule on that path too.
- **OSC handlers.** Any new sclang OSCdef for looper control must be `.permanent_(true)`, or CmdPeriod
  silently kills it (CLAUDE.md, bootstrap.ts).
- **Export name rule.** `Session.record` sanitises names (session.ts:574-575). An export path must use
  the same rule, and must not write outside `<audioDir>/recordings`.
- **MCP surface.** `sc_record` (tools.ts:148-188) is the only record tool. Looper and export tools
  would need app-vs-headless handling per call (`backend-manager.ts`, CLAUDE.md "MCP dogfooding"). A
  headless server boots SC only for the allowed tools.
- **Pre-master tap needs no def change.** Voices already write `out` as a control, default 0
  (`synthdefs.ts:74`). A private bus only needs the rack to pass a different `out`, plus a
  layout node placed before `usyn-master`. The defs themselves stay unchanged.

## Open decisions for the pillar grill

1. **Capture point.** Post-master (cheap, today's recorder, wet and limited) or pre-master (new
   private bus, dry, needs a layout change)? Recommendation: pre-master for loops, post-master
   kept for `sc_record`.
2. **Bar-sync mechanism.** Always-on record synth with a timetagged `run`/`trigger` (option B),
   or a record synth per pass (option A)? Recommendation: option B for onset accuracy.
3. **Tempo change during a loop.** Hold the loop length at its start tempo, or re-quantise?
4. **Undo model.** Ping-pong (2× memory, instant undo) or snapshot copy (lower memory, slower
   undo)? Recommendation: ping-pong for loops up to 8 bars.
5. **Loop length cap.** `Session.record` caps at 60 s (session.ts:576). Does the looper use the
   same cap, or a bar-count cap?
6. **Export path.** scsynth DiskOut into `<audioDir>/recordings` plus a copy out (option A, reuses
   the recorder), or Node-side render (option B, nothing written by scsynth for export)?
7. **SMF writer.** `midi-file@1.2.4` (one MIT dependency, read and write) or hand-rolled (zero
   dependencies, more code)? Recommendation: `midi-file`, since it is the smallest pure-JS option
   that reads and writes. Confirm the repo's dependency policy first.
8. **Tick resolution (PPQ)** for SMF output, aligned to the clock's step grid.
9. **Electron pin.** Stay on 44.0.0 for `startDrag`, or move with the newest 44.x (44.10.2)?
   The latest on npm is 45.2.1. Upgrade is a separate decision. Drag-out also needs a non-empty
   `icon` on macOS (see section 6).
10. **Logic drag acceptance.** Needs a manual test on a machine with Logic Pro before the design
    commits to drag-out.

## Unverified

- **Which core `.scx` defines `RecordBuf`, `BufWr` and `PlayBuf`: resolved by string match.** They are
  in `DelayUGens.scx` (core plugin dir, no `BufUGens.scx` exists). A load test on a headless server
  would be stronger, but per the no-boot rule it was not run.
- **Default recorder header and sample format.** `ServerOptions.sc` was not found in the SC class
  library checked. The only default seen is for iPhone (`recSampleFormat = "int16"`,
  `iPhonePlatform.sc:20`). The desktop default is unverified.
- **`def` size budget.** A new `RecordBuf` def must stay under 16 383 bytes with `OffsetOut.ar`
  (CLAUDE.md). Not measured.
- **`/b_getn` range limits.** Maximum samples per message and round-trip cost for a long loop
  were not measured.
- **The `physical` engine's effect.** The grep hit was a delay line in the physical-model voice
  (defs/physical.ts comments, lines 16-38), not an insert. Per-engine inserts are still not
  ruled out for the other engines by a full read of every def.
- **Logic Pro drag acceptance** (option 6): no source, needs a manual check.
- **`startDrag` `icon`:** resolved. The docs require a non-empty icon on macOS (see section 6). Not
  tested on Electron 44.0.0 itself.
- **PPQ choice and clock step grid**: `perform/` was not read in full.
- **Recorder timing**: the 60 s cap and 15 s timeout are repo values (session.ts:576, 584); their
  behaviour under load was not tested.
- **No sound was made and no SuperCollider was booted** (per the workflow rule). All SC facts come
  from the installed help files and class library source.

## Sources

Repo (read at `origin/main`, branch `research/looper-export-seams`):
`CLAUDE.md`; `packages/sc-core/src/session.ts`; `packages/sc-core/src/lang/bootstrap.ts`;
`packages/sc-core/src/server/layout.ts`; `packages/sc-core/src/server/allocators.ts`;
`packages/sc-core/src/server/sc-server.ts`; `packages/sc-core/src/audio/wav.ts`;
`packages/sc-core/src/audio/sound-file.ts`; `packages/sc-core/src/audio/analyze.ts`;
`packages/sc-core/src/engines/samples.ts`; `packages/sc-core/src/engines/capture.ts`;
`packages/sc-core/src/engines/synthdefs.ts`; `packages/sc-core/src/engines/defs/{additive,fm,granular}.ts`;
`packages/sc-core/src/engines/perform/clock-schema.ts`; `packages/sc-core/src/perform/scheduler.ts`;
`packages/app/src/renderer/src/components/SampleDropZone.tsx`;
`packages/app/src/shared/ipc-contract.ts`; `packages/app/src/main/index.ts`;
`packages/app/src/main/ipc.test.ts`; `packages/app/package.json`; `packages/mcp/src/tools.ts`.

SuperCollider (installed 3.14.1): `HelpSource/Classes/RecordBuf.schelp`,
`HelpSource/Classes/BufWr.schelp`, `HelpSource/Classes/DiskOut.schelp`,
`HelpSource/Classes/OffsetOut.schelp`, `HelpSource/Classes/Server.schelp`;
`SCClassLibrary/Common/Control/Recorder.sc`, `SCClassLibrary/Common/Control/Server.sc`.

npm (`npm view`, 2026-11-03): `midi-file` 1.2.4; `@tonejs/midi` 2.0.28; `midi-writer-js` 3.2.1;
`jsmidgen` 0.1.8; `midifile-ts` 1.5.2; `wavefile` 11.0.0; `wav-encoder` 1.3.0; `node-wav` 0.0.2;
`electron` latest 45.2.1 and 44.x latest 44.10.2. API shapes checked in the packed tarballs of
`midi-file@1.2.4` (README:20) and `wavefile@11.0.0` (`index.d.ts:144, 170`).

Electron docs: https://www.electronjs.org/docs/latest/api/web-contents (`startDrag` section).
