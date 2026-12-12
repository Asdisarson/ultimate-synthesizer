# ultimate-synthesizer — repo conventions

## What this is
SuperCollider workstation: Electron app + MCP server sharing one live instrument via
`packages/sc-core`. sclang eval = universal path (100% of SC); direct OSC to scsynth =
knob fast path. Full architecture rationale in README.md.

Where things are:
- Engines: `packages/sc-core/src/engines/`. `catalog.ts` holds the eleven engines' params,
  macros and 33 factory presets (README, Engines); `defs/*.ts` are the SynthDef bodies;
  `rack.ts` plays them; `voice-manager.ts` does polyphony and stealing; `store.ts` writes
  `state.json` / `presets.json`.
- The Sampler's slices (#132; README, Engines): the pure, browser-safe model in
  `sc-core/src/engines/slices.ts` (the points, each slice's note, the block a preset carries);
  onset detection and a decoded sample's overview in `sc-core/src/audio/onsets.ts`; the `slices`
  engine op in `engines/commands.ts`, run by the rack (`#slices`), which reads the slices from the
  store for every voice (`#sliceControls`). The overview's slice lines and the Slices row are
  `components/SampleWave.tsx`, `SampleDropZone.tsx` and `lib/slice-view.ts`. Terms: `GLOSSARY.md`.
- Node tree and ids: `sc-core/src/server/layout.ts` (groups) and `server/allocators.ts`
  (node ids, bufnums). The tree is built by `~usynSpawnTree` in `sc-core/src/lang/bootstrap.ts`.
- The performance layer (README, Playing): the pure, browser-safe stages and settings in
  `sc-core/src/engines/perform/` (transpose, scale, chord, voice mode, arp steps, divisions,
  tempo, the MIDI clock follower, the preset's `performance` block); the Node runtime in
  `sc-core/src/perform/` (`scheduler.ts`, `clock.ts`, `arp.ts`). One settings object per stage
  (`ClockSettings`, `ScaleChordSettings`, `VoiceModeSettings`, `ArpSettings`), composed into
  `PerformanceBlock` for the preset. The strip is `components/PerformStrip.tsx`; MIDI clock in is
  `input/midi-clock.ts`. Terms: `GLOSSARY.md`.
- The sequencer (#120, GLOSSARY, The sequencer): the pure pattern model in
  `sc-core/src/engines/perform/pattern.ts` (one track per engine, eleven, each with its own length and division;
  a step's notes, probability and nudge), the Node runtime in `sc-core/src/perform/sequencer.ts`
  (the transport, each track stepping on the clock inside the lookahead), reached as
  `rack.sequencer`. The bank (#129): the pure model (sixteen patterns, the chain, the tolerant
  `parseBank`, a pattern's `bars`) in `engines/perform/bank.ts`; the live slot, the queued switch
  and the chain's place are the runtime's, and never stored. The bank is stored (#131): one global,
  additive `sequencer` block in `state.json` beside `mix` (`EngineStore.sequencer` /
  `setSequencer`, read by `parseBank`, written only off the empty bank, merged on its own so two
  stores never overwrite each other's), restored by the rack's `#restoreSequencer` (after the
  sequencer is built; writing nothing, `#restoring`) and synced by the sequencer's
  `onBankChange` hook (`setPattern`, `setPatternAt`, `setBank`, `setChain`: the recorder, Keep and
  step entry go through them, and the store's debounce coalesces), never by the sequencer
  knowing the store. Named pattern sets are `presets.json`'s additive `patternSets` (the store's
  `savePatternSet`, `patternSets`, `patternSet`, `deletePatternSet`; the rack's async
  `savePatternSet`, `patternSets`, `loadPatternSet` (through `setBank`), `deletePatternSet`):
  the user presets' name rules and merge, global not per engine. A pattern holds steps and
  locks only (74.8); the arp's row travels in the performance block. Step entry, live record and Keep (#130): the pure quantising, chord window and
  rolling buffer in `engines/perform/record.ts`, the runtime in `perform/recorder.ts`
  (`rack.recorder`: `recordArmed`, `holdStep`, `keep`), fed from the rack's `#liveKeyOn`; the
  sequencer gives it `trackGrid` and `markHeard`. The metronome and the count-in (#133): the
  pure setting in `engines/mix/metronome.ts` (`{ on, level }`, level in dB, the click's pitch and
  amplitude), the click's def in `perform/metronome-def.ts` (`usyn-click`), the Node runtime in
  `perform/metronome.ts` (`rack.metronome`, `rack.setMetronome`, `rack.stopMetronome`), the
  count-in in the sequencer itself (`countIn`, `countingIn`, `barOrigin`, `COUNT_IN_BEATS`;
  `rack.countingIn`). The click's place in the tree is `RECORDER_GROUP` and `CLICK_GROUP` in
  `server/layout.ts`. **The `seq` request** (#136) is the one way in from outside, shaped like
  `mix` and `mod`: `engines/perform/seq-request.ts` (`seqParamsSchema`, `planStepEdits`, the state
  types, `projectSeqSurface`), `rack.seq`, the WS `seq` method (protocol v6), the window's
  `sc:seq`, the MCP's `synth_seq`, `InstrumentHost.seq`: one `seq` event per request on change, and
  one more for each transport change nobody asked for (the sequencer's `onTransport` and
  `onStateChange`: a chain's end, a queued pattern landing, the count-in ending), never one per
  step or beat; a bank change nobody requested (live record, Keep, step entry: the rack's `seqBank`) is told at most once per 200 ms, trailing, and **a pure read never emits**. The MCP's broadcast of the event leaves out the live `pattern` (it reads one with `synth_seq`); the window's keeps it. `rack.seq(params, { reload: false })` skips the sets' file (a surface's request; a `set` part always reads it); a `chain: { loop }` alone leaves the player where it was. Parts apply in `SEQ_APPLY_ORDER`, and **the whole request is checked before
  anything moves** (await the store's reload, then plan and check synchronously, then apply): a new
  part gets its check in that plan, never a refusal part-way. `holdStep` is not in it. The event's
  and the snapshot's payload is named `sequencer` (the wire's `seq` is the event counter) and
  holds no position (`seqState()` reads it on demand). **Track mutes** are the `Sequencer`'s
  (`setMuted`; steps only, global across patterns, never stored). **A surface may make only the
  transport and the mutes** (`SEQ_PART_ROLES`, `refusedSeqPart`: a request naming any other part,
  a `pattern` read included, is refused whole) **and hears only `projectSeqSurface`: the transport,
  current and queued slot, the mutes and the slots' summaries (`empty`, `bars`) and whether it is counting in or playing. No step data, no chain or its place,
  set name, record or Keep state and no position ever crosses to it.** `seq` is in the control
  server's `BROADCAST_KINDS`. The mirror has a `sequencer` slice and `usyn.seq`; the view is the Sequencer view, below.
  Terms: `GLOSSARY.md`.
- MIDI clock out (#134, README, Playing; GLOSSARY): the pure pulse maths and planner in
  `sc-core/src/engines/perform/clock-out.ts` (`ClockOutGrid`, `ClockOutPlanner`: Start on a whole
  beat, 24 pulses a quarter, Stop after the last queued pulse), the grid from
  `PerformanceClock.clockOutGridForPage` (main's `wallClockMs()` line moved onto the page's
  `performance.now()` by the clock-offset handshake; `epoch` counts `anchor`s), sent as the
  `clockOut` event (`mac` in the surface policy; never on the MCP broadcast). The renderer's thin
  pump is `input/midi-clock-out.ts`; the output choice is `settings.json` `midiClockOut` (null =
  off), picked in Settings (`SettingsPopover.tsx`, `lib/midi-clock-out-view.ts`). **Main owns the
  grid, the renderer only writes the port**: never compute a pulse time in the renderer, never
  `send` more than `CLOCK_OUT_HORIZON_MS` ahead (a queued message cannot be recalled: Chromium has no
  `MIDIOutput.clear()`), only while the source is `internal`, real-time bytes only (F8, FA, FC; no
  Continue, no Song Position, no SysEx). The choice is the hardware setup's: never a preset's,
  never over WS or the MCP. Start and Stop are the renderer planner's, derived from the grid's
  `running` and `epoch` (not separate transport events); a re-anchor is a new Start with no Stop;
  pulses go out with SC off. **The pump's tick is a dedicated Worker** (`clock-out-tick.worker.ts`,
  `new Worker(new URL(...))`, no blob URL): never a page timer (a hidden window's are throttled to
  1 s), and never `backgroundThrottling: false`. `pagehide` sends a Stop. Clock in skips the input
  named like the chosen output (`ignoreInput`).
- The Xone:K2 layout (README, Playing, The Xone:K2; GLOSSARY): the window's own, beside Web
  MIDI. `input/xone-k2.ts` is the device, pure (what each control sends, which note lights which
  LED, from Allen & Heath's user guide; it reads raw bytes, never `parseMidi`: CC1 is an encoder
  there), `input/k2-layout.ts` the layout, pure (`K2Layout`: an event and main's state in,
  `K2Action`s out; the page, Shift, the **mode** (Mixer, Engine, Perform: Shift + Layer) and the pickup are its own), `input/k2-controller.ts` the
  ports (the input and the output named like a K2; the LEDs sent as the difference from what is
  lit). The setting is `settings.json` `xoneK2` (`shared/xone-k2.ts`: `on`, `channel`), the
  hardware setup's. **It adds nothing to main, the WS, the MCP or the surface policy**: every
  action goes out as a request the window already sends (`k2Act` in `state/app-stores.ts`: the
  mix editor, `sc:mix`, `sc:seq` through `seqEditor.request`, `select`, `sc:setVolume`,
  `sc:setClock`, tap), and the LEDs are drawn from the mirror. **Engine mode holds `flatPanelParams` (`lib/panel-layout.ts`) sixteen a page, encoders first, as `k2GridPages` pages it (the K2 grid view draws the same pages)**, written through `paramEditor.set` and marked in the panel by `data-k2` on `.param` (`K2Status.params`); a pot there travels the param's own curve (`fromNorm`, `quantize`), or pickup never meets main's value. **Perform mode's matrix plays as the source `k2`** (`K2_SOURCE`: `noteOn` / `noteOff`, the `pad` op for the chord pads), and whatever makes the layout forget its pads (`reset`, a mode change) returns a `releaseNotes` the controller must act on: a `releaseSource`, never a silent forget. **While the setting is on, a K2's
  input is never played** (`ignoreInput` in `use-web-midi.ts`: no notes, no `cc`, no learn), by
  the setting and the port's name alone, never by whether the controller has attached. An LED
  is a plain note on sent at once: never a timestamp, never SysEx, never through MIDI clock
  out's module or planner. A value the K2 moves is compared with main's through the control's
  own last writes (`echoes`): main's echo lags a fast turn, and without them a fader loses its
  knob and an encoder loses clicks. Each echo (the pickup value too) counts for `K2_ECHO_TTL_MS` (1000 ms) after its write; time reaches the pure layout as data (`handle(event, view, now)`, the controller passes the MIDI event's `timeStamp`), never read inside it. A new K2 control gets a row in the README's table and a
  clause in `k2-layout.test.ts`; the smoke's clause is `driveXoneK2` in
  `scripts/app-smoke-midi.mjs` (a fake input and output named XONE:K2).
- Musical typing and Web MIDI: `packages/app/src/renderer/src/input/` (README, Playing). The key
  map and the three typing layouts are `qwerty.ts`, the listeners (Tab's pedal, the bend, mod
  and velocity keys, the pads, Hold) `use-musical-typing.ts`, the strip's mouse keys
  `mouse-keys.ts`; Option+Tab's order is `lib/focus-order.ts`, Hold's reset and tap guard
  `state/hold.ts`. The `pad`, `sostenuto`, `soft` and `velocityCurve` ops are in
  `sc-core/src/engines/commands.ts`: the rack voices a pad (`padOn`, `perform/pipeline.ts`
  `padNotes`), the voice manager keeps the pedals, and the velocity curve and soft depth are
  `engines/mix/velocity-curve.ts`. The stepped wheel's steps are `engines/perform/wheel-steps.ts`.
- The Scope view: `components/ScopeView.tsx`, the rail's Scope item (`state/view.ts` `panel`:
  `engine`, `mixer` or `scope`; the Mac's window only, the surface's rail has no such item).
  It and the slot under the engine panel (`ScopeSlot.tsx`, #38) share one canvas driver,
  `components/scope-canvas.ts`: one view, one watch, one `window.__usynScope`, one or more
  screens drawn from the same frame. Only one of the two is ever mounted. A frozen view takes
  no frame and watches nothing. The view's waveform is note-locked (`lock` on its screen:
  `findPeriod` and `findLockedStart` in `lib/scope-view.ts`; the slot's never is). Its source
  list (`sc:scopeSource`, `ScopeTap.setSource`, `server/scope-tap.ts`) reads the output or one
  engine: **the engine tap is `usyn-scope-tap-bus` at the head of STRIPS**, after every voice
  and before every insert, with the same fixed node id and ring as the output tap. The source
  is the window's (never stored, `mac` on the surface), and the view sends `output` when it
  unmounts. The capture stays 2048 samples: its `/b_getn` reply is one UDP packet.
  The header's mini scope (`components/MiniScope.tsx`, `window.__usynMiniScope`) is a third,
  bare view, on whenever the window is visible and the Scope view is not up: **every scope view
  takes its `watch` from `scopeWatch.watcher()`** (`state/scope-watch.ts`), never `usyn.scope`
  directly, so main's one switch goes off with the last watcher. It must stay cheap: no
  spectrum, about 20 draws a second, the pitch measured every `BARE_PERIOD_HOLD_MS`. It is the
  one thing in the header that shrinks (`.header-end` never does), and it hides under 72 px. The smoke drives both in `scripts/app-smoke-scope.mjs`.
- The Sequencer view (#137, GLOSSARY, The sequencer): `components/sequencer/` (`SequencerView`,
  `BankBar`, `TrackList`, `TrackEditor`, `StepInspector`, `TransportPill`), the rail's Sequencer item
  beside the Mixer (`state/view.ts` `panel: 'sequencer'`; the Mac's window only, the surface has no
  such item or pill), its words in `lib/sequencer-view.ts`, its styles in `styles/sequencer.css`.
  **The view keeps no pattern**: it draws main's `sequencer` slice, and every change is a `seq`
  request through `seqEditor` (`state/seq-editor.ts`): a step shows as an overlay at once and the
  frame coalescer folds a frame's step edits into ONE request (an unwritten step is a `clearStep`);
  the overlay drops once the drag has let go and every send has answered. Anything else (length,
  bank, chain, transport, mute, sets) is `seqEditor.request`, which sends waiting steps first. **Requests
  go one at a time** (one promise chain), so answers apply in the order sent; a gesture keeps the slot,
  engine and step it began on (`change(..., slot)`) and lets go of exactly that target on lift, on
  `lostpointercapture` and on unmount. **The window asks main to read the sets' file only for a `set`
  part** (`InstrumentHost.seq` passes `reload: false`): the 4-a-second position poll and every step edit
  stay off presets.json. **The loop switch sends `{chain:{loop}}` alone**: a `links` part hands the bank
  back to the chain (`follow`). A refused request is only `console.error`'d: the window has no general
  notice mechanism (only the device, storage and surface notices).
  **The playhead is local and never streamed** (`state/seq-playhead.ts`): the `seq` snapshot has no
  run origin, so `usyn.seq({})` is read for `position` at most 4 times a second, only while the view
  or the count-in needs it, and the steps are carried forward between reads on the clock's beat grid
  (`playheadStep`). The grid is hit-tested by coordinates over one `.seq-area` (no per-cell DOM).
  **The transport is one pill in the performance strip before Transpose** (`TransportPill`); the held
  notes readout gives way, and the pill gives way itself (its pattern label under 1500 px, all but Play under
  1280; the wheels' names still go under 1200). Play is disabled while SC is off (the rack refuses it); a
  stop never is. The playhead is one `.seq-head` element over the page and one `.seq-mini-head` on a
  miniature, the only things a step change redraws; it stops with the page hidden. **The rail has a divider, not a "Mix" heading**: the Sequencer's item
  needs its line at 1280×800. Nothing here may take focus: buttons use `onMouseDown` preventDefault
  (`keepFocus`), selects and sliders blur after use. `holdStep` is not wired. The smoke is
  `scripts/app-smoke-sequencer.mjs`.
- The interface pack (map #206; README, The window): the window's own preferences are one
  block of `settings.json`, `ui` (`shared/ui-prefs.ts`, set whole through `inputActions.setUi`),
  read tolerantly. Undo is the window's (`lib/param-history.ts`, `state/undo.ts`): it watches
  the params main reports and sets values back through `setParams`. The sheets over the window
  (`components/Overlays.tsx`: the palette, the key map, the tour) open on chords with ⌘ and
  take focus only in the palette's text field. Files the window makes are written by main
  under its own names in `<support dir>/pictures` and `/exports` (`main/pictures.ts`,
  `main/preset-files.ts`): **a page sends pixels or an engine id, never a path**, and an
  imported preset's values still go through `setParams`. The scope tap has a third def,
  `usyn-scope-tap-stereo`: the two sides in the two halves of the same ring
  (`unrollStereo`), so a stereo frame is half as long. **A new control in the header or the
  performance strip must give way** (the mini scope and the held-notes readout are what
  shrink); a new param needs a line in `lib/param-help.ts` (a test fails without one).
- The engine view (Settings; `ui.engineView`: `knobs`, `sliders`, `performance`, `k2`) is how
  `EnginePanel` draws an engine, the Mac window's only (the surface passes no `view`, so it
  draws knobs). Sliders: `sliderLayout` in `lib/panel-layout.ts` (at most `SLIDER_MAX_ROWS`
  rows a column and `SLIDER_MAX_COLUMNS` columns an engine: **a new engine must fit both**, a
  test says so), and `Knob` with `face="slider"` (`SliderFace.tsx`, a sideways drag): the
  class stays `.knob`, so the smokes' `KNOB(param)` finds it in every view. Performance: the
  macro bank in the panel and `ScopeSlot` under it. The panel is keyed on the view (a
  control's drag axis is fixed for its life). K2 grid: `k2GridPages` in `lib/panel-layout.ts`
  is the one place the K2's Engine-mode order is decided (the layout's `heldParams`,
  `paramPages` and pot slots read it; a test pins every cell to its K2 control), and
  `components/K2Grid.tsx` draws it, four wide, a page of sixteen, **one cell per param whatever
  it takes in the knobs view**, an empty cell kept for a slot past the last param; the page is
  `K2Status.paramPage` while a K2 is active in Engine mode, else the pager's. Its sizes are its
  own `--floor`/`--grow` in `controls.css` (the sample engines' knobs start at 30 px to fit 1280×800; the
  smoke's fit clause checks every engine). It draws no group heads, envelope or macro bank. The smoke drives all four in `scripts/app-smoke-views.mjs`.
- The mixer view (#96): `packages/app/src/renderer/src/components/mixer/` (`MixerView` with the
  Mix, Buses and Modulation tabs, `MixTable` rows, `BusTab` for the returns' and the master's
  insert chains (#190), `LimiterLight`, `LoudnessReadout`, `InsertEditor`, `ModTab`, `MacroBank`, `EffectsRow`
  for the engine panel's line beside the mod wheel), its state in `state/mix-editor.ts` (a held
  knob's override and a frame's edits coalesced into one `sc:mix` / `sc:mod` set) and
  `state/view.ts` (which panel shows), its words in `lib/mixer-params.ts` and `lib/mixer-view.ts`,
  its styles in `styles/mixer.css`. Every change goes through main; the view keeps no mix of its
  own. A strip's meter is its own `SendPeakRMS` (`/usyn/meter/strip`, replyID = the strip's
  meter id: the engine's rail index, then `RETURN_METER_IDS`), which `ScServer` folds into the
  master's frame (`MeterFrame.strips`): one meter event per frame, never one per strip. The
  master's peak tap before its limiter (`prePeaks`, #183) and its loudness (`loudness`, #184)
  are replies of their own (`/usyn/meter/pre`, `/usyn/meter/loud`) folded into that frame too.
  The smoke drives it in `scripts/app-smoke-mixer.mjs`.
- The control surface (README, Playing; an iPad on a USB cable, parameters only): main's side
  in `packages/app/src/main/surface/` (`cable-watcher.ts`, `surface-controller.ts`,
  `surface-server.ts`, `surface-dispatch.ts`, `surface-devices.ts`), the allowlist in
  `packages/app/src/shared/surface-policy.ts`, the page in `renderer/surface.html` and
  `renderer/src/surface/` (`isSurface()` in `lib/surface-mode.ts`). Terms: `GLOSSARY.md`.
  The sequencer's transport row (#138): `surface/SurfaceTransport.tsx`, a 52 px row between the
  workspace and the performance strip (Play, Stop, and two pills, Pattern and Track mutes, whose
  trays float over the page as the strip's panels do), its words and requests in the pure
  `surface/seq-view.ts` (**every request it sends names `transport` or `mutes` and nothing
  else**; a new control there needs a request `SEQ_PART_ROLES` lets a surface make). It reads
  only the six fields a surface hears (`SeqSurfaceState`); a tap on the queued slot sends
  `queue: null`, any other `queue: n` (the sequencer queues it while playing and chooses it
  while stopped). Its mutes are labelled "steps only": they are not the mixer's. The smoke
  (`scripts/app-smoke-surface.mjs`) boots SC for Play and drives it twice: over the page's socket
  (main's side) and by real taps on the page itself, loaded in a headless Chrome the smoke starts
  (`scripts/lib/headless-chrome.mjs`; Electron's window can't open the page, and with no
  Chrome-family browser installed those clauses are NOT EXERCISED).
- The Bench (map #231; README, The Bench): a second instrument beside the rack,
  `packages/sc-core/src/bench/`. `modules.ts` is the catalog (eight processors, three Bench
  modulators, their params), `defs.ts` the `usyn-bench-*` SynthDefs, `bench.ts` the runtime
  (`Bench`: the chain, connections, snapshots, the patch), `snapshots.ts` and `patch.ts` the
  pure parts (recall, roll, `normalizePatch`), `commands.ts` the one command union every way in
  shares (`benchCommandSchema`, `runBenchCommand`: the WS `bench` method, `sc:bench`, the
  `bench_*` tools in `packages/mcp/src/bench-tools.ts`). Each host owns one Bench, attached
  and detached with the rack (`InstrumentHost.#bench`; headless: `HeadlessManager.#bench`, made
  by the first Bench command). **The patch is files** (#234, `bench/patch-files.ts`,
  `BenchPatchFiles`): the working patch and its name in `<support dir>/bench/current.json`,
  written after every change and restored when a Bench is made (`follow`), and one JSON per
  named patch in `bench/patches/` (`save`, `open`, `deletePatch`), all read tolerantly through
  `Bench.load`. **A patch name is never a path** (`BENCH_PATCH_NAME`, checked by the schema and
  again where the file name is built). **The view** (#236) is `components/bench/BenchView.tsx`, the rail's Bench item (`panel` `bench`,
  the Mac's window only): its state is `state/bench.ts` (`benchEditor`: main's patch from the
  `bench` event and each answer, the focus, the waiting Connect, a drag's values as one `set`
  per module per frame), its words `lib/bench-view.ts`, its styles `styles/bench.css`. It keeps
  no patch of its own, never sends the `sample` op (a path) and reads the catalog from
  `@usyn/sc-core/bench` (`bench/browser.ts`: the browser-safe half, **never the runtime or the
  patch files**). The smoke drives it in `scripts/app-smoke-bench.mjs`. `sc:bench` and the `bench` event are `mac` in the surface
  policy. Terms: `GLOSSARY.md`, The Bench.
- MCP tools: `packages/mcp/src/tools.ts` (`sc_*`, `app_*`), `synth-tools.ts` (`synth_*`) and
  `bench-tools.ts` (`bench_*`);
  app mode vs headless is decided per call in `backend-manager.ts`.

## Hard rules
- **No `console.log` in `packages/mcp`** — stdout is the MCP transport; log to stderr
  (`console.error`). Biome enforces this.
- **No native Node modules anywhere.** dgram/child_process are builtins; `ws` is pure JS.
  Adding a node-gyp dep needs explicit justification (electron-rebuild pain).
- **React is pinned exactly** (root `overrides` + `tests/react-singleton.test.ts`). Run
  `npm ls react` after adding any dependency.
- **Never bind UDP 57120** (sclang's default port). scsynth: scan from 57117. Local
  sockets: ephemeral only.
- **Never parse sclang stdout for correctness** — it's a display-only post stream. All
  protocol replies travel over OSC (see `sc-core/src/lang/bootstrap.ts` header).
- Reply-driven handshakes only (`/status.reply`, `/done`, `/usyn/ready`) — never
  `setTimeout`-guessed readiness. A timetag is a schedule, not a readiness guess.
  - The one sanctioned exception: the bootstrap polls `lsof`, the kernel's socket table,
    until our own scsynth holds its port (`bootstrap.ts`, `~usynWatchOwnPort`, #40).
    No OSC reply can say which process answers on a port, so nothing is sent there
    before that. Readiness itself still waits on `/status.reply`. Don't copy the
    pattern anywhere else.
  - Not a readiness guess: the sample bank's 3 s `VOICE_START_TIMEOUT_MS`
    (`engines/sample-bank.ts`). It waits for nothing; it only bounds how long a voice whose
    `/n_go` never came keeps a replaced buffer from being freed. Started is still `/n_go`.
- **Node's bufnums are 256–1023, from `BufnumAllocator` only** (`server/allocators.ts`,
  `BUFNUM_BASE`). sclang is scsynth's client 0 of `maxLogins` 4, so its own allocator owns
  0–255 (`Buffer.alloc`/`read` in eval'd code, `Server.record`). Never hard-code a bufnum.
  The session keeps one set per scsynth (`ScSession.bufnums`, required on `RackPort`), and
  each rack generation allocates in its own `view()` of it: never give a rack an allocator of
  its own. Buffers survive CmdPeriod: a new set only for a new scsynth. Give a bufnum back
  only after scsynth's `/done` for its `/b_free`. A rack that detaches from a running scsynth
  frees every block it holds. README, Architecture notes.
- **Engine nodes go in the constant groups of `server/layout.ts`** (ENGINES 999_990_000, one
  child per engine), with ids from `allocators.ts`. Voice ids are never reused.
- **An engine past the seventh takes its group and strip ids from the later blocks** (#193,
  `LATER_ENGINE_GROUPS` 999_990_020 and `LATER_STRIP_NODES` 999_990_040 in `server/layout.ts`,
  twenty each): the first seven's runs (001…007, 010…016) are packed against STRIPS, RETURNS
  and the insert groups, and never move. Buses, meter ids and the returns' buses derive from
  `ENGINE_IDS.length`; a new engine needs a row in `engine-copy.ts`, a glyph in `icons.tsx`
  and a signature in `scripts/e2e-smoke.mjs`. The mixer's strip list scrolls past seven rows
  at 1280×800 and past ten at 1600×1000 (the user's pick): the returns, the master and the
  bank stay fixed.
- **A voice writes its engine's private bus, never bus 0** (#87). The rack sets `out` last in
  `#spawnParams` and never retunes it. Each engine's node in STRIPS 999_990_008 (right after
  ENGINES, ids 999_990_010…016, built by `~usynSpawnTree`) is its channel strip `usyn-strip`
  (#88): it reads that bus into the mix with level, pan and an `on` the rack folds mute and
  solo into. Strip state is the rack's: level, pan, mute and solo are the mix's, global; the
  three sends are the engine's preset's (#94, #189, below); the nodes are built silent
  (`on` 0) and the rack sends every strip in full at each generation start and on each
  `master`, so a muted strip never sounds on a rebuilt tree. An engine's inserts (#90, up to
  four, `engines/inserts.ts`) are nodes in STRIPS just before its strip node, slot order, ids
  from `createEffectNodeIdAllocator` (never reused); each reads and `ReplaceOut`s the engine
  bus, crossfaded by `bypass` (20 ms), so an add, removal, replacement or bypass never clicks
  and no node is rebuilt for a knob or a reorder (`/n_before` in one bundle). A removed insert
  is freed by a bundle timetagged `INSERT_FREE_AFTER_MS` after its fade — a schedule, not a
  readiness guess. The rack spawns every chain on each new tree (a new `usyn-master` id) and
  frees its own on detach from a running one. After a CmdPeriod's rebuild it also frees any
  effect node from before the CmdPeriod that is still on the tree (#97, `#freeStrays`: an id
  below the one taken in `#onCmdPeriod`, found by `RackPort.synthsIn`), so **insert, return and
  modulation node ids all come from `effectNodeIds` and only grow**. The returns (#91, #189) are three more Node-owned nodes
  in RETURNS 999_990_009 (after STRIPS, before the master; `engines/returns.ts`): the reverb
  (`usyn-return-freeverb` or `-gverb`; GVerb's room is a per-node constant, so a GVerb size
  change crossfades a new node in, never modulates it) the delay (`usyn-return-delay`, its
  time lagged 100 ms so a tempo change glides; frozen or braking it keeps its time, and the
  change lands when it lets go, #185, #186) and the drive return (`usyn-return-drive`). Each
  strip's three sends (post-fader, lagged)
  `Out.ar` onto the return buses, the three stereo pairs `createSessionBuses` reserves right after
  the engine buses (`returnBusFor`, `RETURN_COUNT`); the rack re-sends the delay's time on every
  `clock.onChange`. The reverb's duck (#187) reads one control bus written by `usyn-return-duck`,
  a Node-owned detector first in RETURNS that follows the engines' buses (never bus 0); **a new
  return-group def is named `usyn-return-*`** (the tests' ports set those aside). **Modulation (#92)** is Node-owned too: the sources (4 `usyn-lfo`, a
  `usyn-follower` right after the engine's strip, 8 `usyn-macro`) and one `usyn-assign` per
  assignment are control-rate nodes in MODULATION 999_989_999 (before ENGINES), each writing a
  control bus from the session's control set (`buses.control`, a view per tree). A target reads
  its assignment's bus via `/n_map`: a voice in the same bundle as its `/s_new` (never a bare
  `/s_new` plus a later map), a strip or insert node when the assignment lands and whenever the
  node is rebuilt. **Never `/n_set` a mapped control** — it unmaps: the group retune, the strip
  send and the insert's knob send skip mapped params, and a knob on a mapped target moves the
  assignment's `base`. One assignment per target. Synced LFOs re-time on `clock.onChange` and
  restart at phase 0 on the next `clock.onBeat` after the grid moved (`gridMoved` in `rack.ts`:
  a re-anchor on the first note after silence, a source or transport change; never a tempo
  change, which keeps the beat continuous). The delay return's time is re-sent once it is
  0.5 ms from the time last sent, so small tempo steps add up (`ReturnNodes.setTempo`). A rack
  leaving a running scsynth keeps its control buses taken (`Modulation.freeAll`): a release
  tail stays mapped to its bus. **MIDI learn (#93)** is the rack's too (`engines/midi-learn.ts`,
  `RackState.midiLearn`): the parser (`input/midi-parse.ts`) keeps every message's channel
  (1–16) and sends any controller but the wheel and the pedals as a `cc` engine command (once per
  frame per controller); the rack binds the knob waiting to learn (`learn`) to the next
  learnable controller, and a learned controller moves its knob through the knob's own setter
  (`setParams`, `setStrip`, `setInsert`, `setMacro`), so a modulated param moves its base. Pickup:
  a controller never jumps a knob; it takes over once it reaches or crosses the knob's value,
  and again after any other hand moved it. CC1, CC64, CC66, CC67 and CC120+ are never learnable
  (the parser types them, the schema refuses them; CC66 sostenuto and CC67 soft are pedals since
  #169, and a stored mapping on either is dropped on load, the app posting one notice:
  `pedalMappingNotice`). One mapping per (channel, controller) and per knob; a
  mapping to an insert param stays dormant while the slot has no such param. Mappings are the
  hardware setup's, never a preset's. **Persistence (#94, 75.6)** splits all of this in two,
  both additive and tolerant like the performance block (store version stays 1): an engine's
  **effects block** (`mix/effects-block.ts`: its strip's four inserts, its three sends, the
  assignments onto its params, inserts or sends) travels with its preset (a slot in
  `state.json`, a user preset, optionally a factory `PresetDef.effects`), and the **mix**
  (`mix/mix-block.ts`, `state.json` `mix`, eight parts (`MIX_PARTS`): `strips` level/pan/mute/solo, `returns`, `inserts` (the returns' and the master's chains, #190),
  `master`, `modulation` LFOs/follower/macros/global assignments, `midi` mappings, `velocity`
  the velocity curve and soft depth, #168, and `metronome` the click's on/off and level, #133) is global,
  each part merged on its own so two stores never overwrite each other's. The rack restores both
  at construction through its holders, writing nothing (`#restore`, `#restoring`), and every
  setter syncs its part back (`#syncEffects`, `#syncStrips`…); a preset load or Init applies the
  block through the holders (`#takeStoredEffects`: the engine's assignments go, inserts and
  sends follow, the block's assignments come in, ids regenerated) and never moves the mix. An
  effect change marks the preset dirty (`sameEffects`); a strip level, a return or an LFO
  never does. **The master section is the rack's** (#95): `setMasterSection` on the rack, in
  `RackState.master`, sent whole to every port on `attach` (`RackPort.setMasterSection`) and as
  a patch on change; the host and headless never keep a copy. **One request each for the mix
  and the modulation** (#95, `mix/mix-state.ts`): `rack.mix` and `rack.modulate` take the WS
  `mix` / `mod` request (`mixParamsSchema`, `modParamsSchema`; the MCP's `synth_mix` /
  `synth_mod`, the window's `sc:mix` / `sc:mod`), checked whole before anything moves — the
  schema, then every insert change against its slot (`InsertChains.prepare`), the returns
  (`checkReverb`, `checkDelay`) and every assignment (`assertAssignable`: the target, the source's
  node, the assign def) against this scsynth, as the setters check; only a control bus running
  out mid-set stops a set with the parts before it standing — and the host sends one `mix` /
  `mod` event per request, on change (`#mixRequest`). A node that
  must hear every voice goes in STRIPS or later, never at an engine group's tail (voices are
  added there). Node's buses come from `BusAllocator` only, in the range
  `nodeAudioBusRange` derives from the boot's outputs, inputs and `maxLogins` (sclang, client
  0, owns the first share); the engine buses are reserved first (`createSessionBuses`), the
  same numbers the bootstrap writes. Never hard-code a bus.
- **The Bench's bus is the session's, and a strip is what feeds it** (#237): `benchBusFor`
  (`server/allocators.ts`, the stereo pair right after the return buses, `AudioBusSet.benchBus`),
  the same number the bootstrap writes into `usyn-strip`. A strip's `toBench` (0..1, lagged)
  crossfades the engine after fader and pan: that share onto the Bench's bus, the rest onto
  bus 0; sends and meter read the whole. `toBench` is the mix's (the `strips` part), never a
  preset's, never a modulation or MIDI-learn target, and the Mac's: a surface set that names it
  is refused (`refusedMixPart`). **A host that has a rack has a Bench**
  (headless makes its Bench with the session): a routed engine with no `usyn-bench-out` is
  silent. The Bench never frees that bus.
- **The Bench's nodes are Node-owned and live in BENCH_GROUP 999_990_060** (#231,
  `server/layout.ts`; right after STRIPS, before RETURNS, built by `~usynSpawnTree`). Node
  order in the group is the chain: a param's `usyn-bench-base` at the head, each connection
  right after its base, the processors in order, `usyn-bench-out` last. **A processor reads
  the Bench's bus and `ReplaceOut`s it; only `usyn-bench-out` writes bus 0.** A processor body
  returns everything it passes on and never reads `bus`, `bypass` or `morph`: the wrapper
  (`bench/defs.ts`) clips each param, lags it by `morph` and fades `bypass`. **A connection is
  a node of its own** (that is what makes each destination move on its own): don't turn a Bench
  modulator into one shared source bus. **A connection onto a modulator's param** (#238) runs
  as one node for every node that modulator runs as (`Running` in `bench.ts`, ids
  `<connection>><owner>`), each with a base and a bus of its own; `bench/routing.ts` refuses a
  loop and caps the nodes all connections make together (`MAX_CONNECTION_NODES`), in `connect`
  and in `normalizePatch` alike. A modulated param is never `/n_set`: its value goes to
  its base node (`Bench.#apply`), and a processor and its `/n_map`s go in one bundle. Ids,
  buses and bufnums come from the session's allocators as everywhere else; after a CmdPeriod
  the whole patch is spawned again on the same buses and buffers (`master`), and a new scsynth
  gets new ones. A Bench node from before the CmdPeriod whose `/s_new` landed on the rebuilt tree is freed there: the CmdPeriod takes a marker id from `effectNodeIds`, and the respawn is followed by a `synthsIn(BENCH_GROUP)` query that frees every synth below the marker (`#freeStrays`, the rack's #97 on the Bench's side; the respawn's own ids are above it). The morph's end is a Node timer that puts `morph` back: a schedule, never a
  readiness guess. **A recording is the player's buffer, never the patch's** (#242, `Bench.record`): a `usyn-bench-rec` node right before the player writes a buffer from the session's allocator at scsynth's own rate, frees itself, and its `/n_end` is what swaps the buffer in (a CmdPeriod's `/n_end` gives the buffer back instead). The patch keeps the sound file's name, so a new scsynth plays the file again. A new processor needs a row in `BENCH_MODULES`, a body, and a clause in
  `bench.integration.test.ts` that shows it changes the sound.
- **Sustain is per source** (`engines/voice-manager.ts`, #29): a note-off sustains while
  any source's pedal is down. MIDI's CC64 is the `midi` pedal, a WS `sustain` without a source
  is `mcp` (`main/control-server.ts`), any other call without one is the default pedal. A new
  input sends `sustain` with its own `source`, or a pedal-up elsewhere can lift its pedal.
  Sostenuto and soft (#169) are per source too but reach only their own source's notes
  (`pedalCovers`: `midi` reaches every `midi:<n>`, the default pedal all).
- **A param id is the SynthDef control name.** Never name a param after a reserved rack
  control (`freq gate amp bend mod out pan buf tableBase numTables glide glideFrom`,
  `RESERVED_CONTROLS`). `glide` and `glideFrom` come from the performance block, not the
  catalog: the generated preamble declares them before `freq` and hands bodies `freq` already
  lagged (`GLIDE_LAG`, `engines/synthdefs.ts`), so a body never lags `freq` or `bend` itself.
- **An engine's knobs are lagged in the preamble, never in a body** (`LAG_PARAM` `slew`,
  `isLagged`, `engines/synthdefs.ts`): every continuous live param is declared
  `\x.kr(d).lag(slew)`, the Lag's own control first and unlagged. `Lag.kr` starts at its
  input, so a voice starts on its `/s_new` values: never swap it for `VarLag` or a `Lag` with
  a set start. A new continuous live param is lagged for free; a body that needs a knob raw
  makes it `int`, a pick or note-on. No roll throws the Lag (`NEVER_ROLLED`), and the id is
  not `lag` (a body may name a variable that).
- **Live notes, phrases and scheduled notes are three paths** (`engines/rack.ts`). A live note
  (typing, MIDI, the mouse, `synth_note`, a WS `noteOn`) goes through `noteOn` and the note pipeline
  (transpose → scale lock → chord → arp → voice mode) and is sent at once. A chord pad goes
  through `padOn`: `padNotes` voices and transposes it, past scale lock and chord, then the arp
  and voice mode as a live key (`#liveKeyOn`). A phrase
  (`playNotes`) plays as written on Node timers, past the pipeline. A clock-driven note (the arp's
  steps) goes through `scheduleNoteOn`/`scheduleNoteOff` as a timetagged bundle, never more than
  `LOOKAHEAD_MS` (50 ms, `perform/scheduler.ts`) ahead: a bundle can't be recalled, and a late
  one still plays. A release or steal of a voice still `pending` (its `/s_new` queued) is itself
  scheduled at or after its start, never sent at once: "Node not found" leaves a stuck note.
- **One time base for timetags and steps:** `wallClockMs()` (`performance.timeOrigin +
  performance.now()`); the clock's `mainClockNow` is the same function, so a step time needs no
  conversion. Never `Date.now()` (it quantizes a timetag by up to 1 ms). The renderer's MIDI
  stamps are on the page's `performance.now()` and reach main only through the clock-offset
  handshake (`input/midi-clock.ts`, `ClockHandshake`).
- **A roll goes through `rack.setParams`** (#142, `engines/randomize.ts` is the pure roll, `rack.roll`
  applies it): never around it, or a modulated param is `/n_set` while mapped and a note-on param
  is retuned. Only main reads the roll locks (`settings.rollLocks`); it fills them into a
  `randomize` that names none (`InstrumentHost.#withRollLocks`), so the window and the surface
  send none. The roll bar's Spread pick is `.roll-spread`, never `.preset-select`: that class is
  how the preset bar's select is found (smokes, tests).
- **The Drum's voices are one-shots** (#194, `EngineDef.oneShot`, `engines/defs/drum.ts`): a
  piece ends by its own envelope and ignores `gate` 0; a steal's negative gate goes to an
  envelope of its own as the raw control (never a comparison: a steal can land in the voice's
  first block, and only EnvGen's forced release ends an envelope that never opened). The voice
  manager never retunes a one-shot (legato plays as mono) and never replays the key under one
  let go. In Kit the note picks the def (`SynthDefSelector.byNote`, `synthDefFor(engine,
  params, note)`), and a live key skips transpose, scale lock and chord (`#noteMapped`: a key is
  a piece, not a pitch; a chord pad and a phrase play their notes as they are); the rack checks every piece's def
  before it calls the engine playable. An engine without the four ADSR params gets no drawn
  envelope (`panel-layout.ts`).
- **`FM4_ALGORITHMS` only grows at the end** (#196, `engines/defs/fm4.ts`): the index is what a
  preset stores, one SynthDef per algorithm (`usyn-fourop-a1`…), picked per note. Operator 4
  alone has feedback, and no algorithm feeds it; every carrier has its own `LeakDC`. A def name
  has no digit in its first word and none leading a later one (`catalog.test.ts`, `DEF_NAME`).
- **Unison is one SynthDef per count** (#140, `engines/defs/unison.ts`): `unison` picks the def
  per note (`unisonDefs` in the catalog; two copies keep the plain name), so no body reads it and
  a voice never runs copies it doesn't sound. Don't turn it into one def with gated copies.
- **An insert body returns its fully wet stereo signal and never reads `mix`, `delta`, `bypass`
  or `bus`** (#174, `engines/defs/inserts.ts`; `synthdefs.test.ts` checks it). The shared wrapper
  (`insertSynthDefs`) blends by `mix`, fades by `bypass` and plays wet minus dry for `delta`; a
  mix inside a body would scale the delta too. `mix` is every type's last param, added in
  `SPECS` (`mix/inserts.ts`): a new type is its own params and a body. Each body's knobs are
  lagged 50 ms (a detector's attack and release times apart: a step there only changes the
  smoothing) and its filter corners held under 0.45 × the sample rate.
- **Delta listen is the rack's, for one live insert, never stored** (#174, `InsertChains`,
  `MixState.delta`): it ends with a clear, a retype, a bypass either way, a move in its chain,
  its engine's preset load and its tree (turn `delta` off before any fade: with it on, a fade by
  bypass goes to silence, then jumps to the dry at the free). It is checked with the rest of a
  mix set before anything moves (`assertDelta`) and applied last. It is the Mac's: `MIX_PART_ROLES`
  in `surface-policy.ts` refuses a surface set that names `delta`, `null` included.
- **A chain's owner is an engine, a return or the master** (#190, `InsertOwner`, `BUS_CHAINS` in
  `mix/inserts.ts`; the wire and stored targets still call it `engine`). `InsertChains` places
  each chain by its anchor (`chainAnchor` in `rack.ts`): an engine's before its strip; a
  return's at the tail of RETURN_INSERTS 999_990_017, a group at the head of RETURNS, on the
  return's send bus (so it runs before the return); the master's at the tail of MASTER_INSERTS
  999_990_018, a group right after RETURNS, on bus 0. Both groups are built by `~usynSpawnTree`.
  The bus chains are the mix's `inserts` part, never a preset's; assignments onto their params
  are global (`isGlobalTarget`), and a change to a bus chain saves the mix's modulation too.
  RETURNS now holds a nested group: read it with `synthsIn`, never a hand-rolled
  `/g_queryTree` parse. The master has no chain on a mono output.
- **The mono check is the session's, not the master section's** (#188, `ScSession.setMasterMono`):
  never stored, off on every new session, and `record()` switches it off before a take. Width
  is a master section field. `sc:masterMono` is `mac` in the surface policy.
- **The delay's brake is a held control, never stored** (#186, `storedReturns`): a loaded mix
  always has it off, and a frozen loop ignores it.
- **The sequencer's bank is a stored part in the same way** (#131): its restore is `#restoreSequencer` and its test starts a second rack from the same files (`rack-store.test.ts`). A new setter that changes the bank goes through the sequencer's, so `onBankChange` fires.
- **`state.json`'s top level is loose** (`stateFileSchema` is a `looseObject`). The unknown top-level keys and unknown `engines` entries (`foreignState`, `sc-core/src/engines/store.ts`) are taken from the file under the merge lock on every write and written back unparsed, after the known keys, never shadowing one. A new top-level key this build writes must be added to the schema's shape, or it is treated as foreign and copied back stale.
- **The metronome is a stored part of the mix** (#133, `mix.metronome`: `{ on, level }`, level in
  dB, default off at -12): additive and tolerant, merged on its own, restored by `#restore`
  writing nothing, synced by `setMetronome`; `rack-store.test.ts` starts a second rack from the
  same files. It is the hardware setup's like the velocity curve, never a preset's.
- **A new stored part of the mix needs its `restore(...)` line in the rack's `#restore`** and a
  rack-store test that starts a second rack from the same files (#189's drive return was saved
  and never restored until a reviewer saw it).
- **The mixer is at its limits at 1280×800**: the Master row holds twelve knobs, the Mono
  button and the loudness readout and has no room for more, and the Mix tab has no room for
  another fixed row (rows are 42 px, the header 16). New mixer controls go on a tab of their own
  or replace something; the smoke's fit checks will say.
- **An insert may sound with no note** (the lo-fi bed, #178): never assume an idle engine's bus
  is silent once a chain is on it.
- **The roll never throws the Drum's `map`** (`NEVER_ROLLED`, `engines/randomize.ts`), and keeps
  FM 4's `level1` at half or more (a carrier in every algorithm). Randomize throws every other
  pick and switch; Mutate none. A new engine's pick that changes what the keys are goes in
  `NEVER_ROLLED`; a knob that can silence the patch gets a `SAFE_RANGES` row.
- **The rotary's speed is a knob, and its rate is what is lagged** (#195, `defs/inserts.ts`):
  never the phase, or a speed change jumps the swing. `INSERT_TYPES` only grows at the end.
- **An insert param with `choices` is a pick, not a knob** (`InsertParamSpec.choices`, the
  waveshaper's `curve`, the resonator's `ratios`): a whole index, read unlagged, refused as a modulation target and by MIDI
  learn, drawn as a select. **`LFO_SHAPES` only grows at the end**: the index is what is stored
  and sent.
- **Every engine def writes its bus with `OffsetOut.ar`** (sample-exact scheduled onsets;
  `synthdefs.test.ts`) and compiles under `MAX_SYNTHDEF_BYTES` (16 383; `npm run smoke` checks
  each def's size).
- **Stop the arp and the sequencer before any CmdPeriod you send** (`instrument-host.ts`, Panic:
  `stopArp`, `stopSequencer`, both without release, and `stopMetronome`): no step or click may
  land between the `/clearSched` and the tree rebuild. A CmdPeriod from eval'd code reaches the rack as sclang's
  `/usyn/cmdperiod`, sent before its `/clearSched`; the rack stops both and marks the voices
  whose queued `/s_new` it drops (`VoiceManager.cmdPeriod`, `dropUnstarted`).
- **A track's step goes to the rack whole** (`scheduleStepOn` / `scheduleStepOff`, #127): one
  bundle for a step's note-ons and one for the notes that end together, never a
  `scheduleNoteOn` per note (#124: a bundle each, 16 datagrams for an eight-note step). Each
  step note is a key of its own, and steps play as written, past the pipeline (74.7).
- **The bank's switch is the runtime's, on bar lines counted in beats** (#129, `Sequencer`): a
  pattern chosen while playing is `queue`d for the end of the live pattern's `bars` (a pattern's
  own count, apart from its tracks' lengths), replaceable and cancellable until the bar line
  comes inside `LOOKAHEAD_MS`; a landing starts every track of the new pattern at step 0 on the
  switch beat. A step of the old pattern on the grid at or past that beat never plays (a bound
  on each track's place, only while a switch is pending), a step it started keeps its
  note-off, and a step that left the bar by its nudge still goes out (`#retiring`). Nothing a
  switch does ever releases a voice. Only a landing restarts tracks: a lone pattern's loop at
  its bar lines, with no chain, goes on free. A chain's end stops the transport without a
  release. A hand-picked pattern takes the player off the chain; `setChain` puts it back.
- **The arp and the sequencer share one grid** (`mayAnchor`, `rack.ts`): whichever starts from
  silence puts the internal clock's beat 0 at its first step; the other joins at its next step
  or beat. Nothing else calls `Clock.anchor`: not the metronome, which only reads the grid, and
  not the count-in's bar, which is the sequencer's own start (`#startAt`).
- **The click is added after the recording's tap, never before it** (#133, `server/layout.ts`
  `RECORDER_GROUP`, `CLICK_GROUP`). `Server.record`'s recorder synth reads the hardware buses
  0…numOut-1 at the tail of whatever group it is given, and the root's when none is, so a click
  written to bus 0 by any node ahead of it would be in every take. `~usynSpawnTree` therefore builds
  two groups at the root tail right after `usyn-master`, the recorder's and then the click's, and
  `/usyn/record` passes the first as the recorder's `node`. The recording still reads bus 0 after the
  master and its limiter exactly as it did; the click synth is added to the click group, runs after
  the recorder in the same block and adds itself to bus 0: it reaches the speakers, bypasses the
  master section (volume, EQ, limiter: it is audible whatever the mix does, so it stays modest, -12
  dB by default, and `usyn-click` clips its own `amp` at 0.5) and the mono check, and is on no
  recording. The master's limiter delays the mix by `MASTER_LATENCY_S` (2 × `MASTER_LIMITER_DUR`,
  `engines/mix/limiter.ts`, passed to `Limiter.ar` as `dur`), so `usyn-click` delays itself by the
  same (`DelayN`) to sit on the notes; it is the only fixed post-master latency (the mono check and
  width are before the limiter, with no delay). Never move either group before the master or add the click anywhere else; never record
  from the click group's side. Eval'd code that adds a synth at the root tail after the boot lands
  after both groups, and so is not recorded either. `metronome.integration.test.ts` proves it
  (a second recorder at the root tail hears the click, `session.record` does not).
- **The click is a scheduled node like a step** (#133, `perform/metronome.ts`): one `usyn-click`
  one-shot (`doneAction: 2`, `OffsetOut.ar`, a node id from `effectNodeIds`, never reused) per
  beat as a timetagged bundle at most `LOOKAHEAD_MS` ahead, the next click kept as a beat number
  (never a time) so a tempo change can't double or skip one. It sounds while the transport plays
  and the metronome is on, and for the count-in's four beats whatever `on` says; never while the
  transport is stopped. The accent follows `Sequencer.barOrigin` (the count-in's first click, else
  the run's beat 0). The count-in is one bar, fixed: `play` from a stopped transport with record
  armed starts no pattern; the tracks have no places, so `trackGrid` is not live and nothing
  played is written (it stays in the Keep buffer), and `playing` is true, so the arp keeps off the
  grid. `stop` and a CmdPeriod cancel it.
- **`arp` is the arp's own source** (`ARP_SOURCE`): its step voices belong to it, so a key-up
  never cuts a step. No input may send notes as `arp`. **`mouse` is the strip keys' own source**
  (#167, `MOUSE_SOURCE`): it has no pedal of its own, Hold never keeps it, and its releases end
  only its notes.
- **The velocity curve and the soft depth are the hardware setup's** (#168, #169): one global
  setting in the mix's `velocity` part, never a preset's, set from the window only. `velocityCurve`
  is in `HARDWARE_ONLY_OPS` (`main/control-server.ts`, with `cc`, `learn`, `unlearn`): never over
  WS, `mac` on the surface. The curve shapes only a MIDI source's live notes (`isMidiNoteSource`),
  before the arp; the soft pedal comes after it.
- **Hold's identity is the key, not the pitch** (#165, `use-musical-typing.ts`): only a second
  press of the same key ends what it kept, never another key at that pitch. Hold only withholds
  the noteOff, so kept notes stay `typing`'s. The window's Panic and SC stopping release it through
  `forgetHold` (`state/hold.ts`): a `releaseSource`, never a silent forget (a mono voice
  manager keeps the kept keys on its stack and brings them back).
- **A chord pad is resolved in the rack** (#164, `padOn`): the window sends a degree, the octave
  and a velocity, never notes. A pad is one owner key by degree (`padKey`, past MIDI's notes),
  and its release ends what its press started, whatever the scale, chord or octave is by then.
- **The stepped wheel sends per-voice bends and never changes a SynthDef** (#170, `#voiceBend`):
  each gated voice gets its own `/n_set bend` (a pending one in a bundle at its start, never
  before), and with the switch off the wheel goes to the group again. A body reads `bend` and
  never clips it.
- **Step entry, record and the rolling buffer tap `#liveKeyOn`, once per live key** (#130,
  `perform/recorder.ts`): after transpose, scale lock and chord, before the arp, at the
  velocity the voice gets. Never `#noteOn`, `#stepOn` or the arp's player, so a phrase, a track
  and an arp step never reach it (`isLiveSource` refuses `arp`, `track:` and `play:` again). A
  key-up for a key it never tapped is a silent no-op (a phrase ends its notes through the public
  `noteOff`). Every write is `setPatternAt` into the slot the note was written to, checked whole,
  never `setPattern`: a queued switch or a chain can move `current` between a press and its
  release. A recorded step is written under the player's hands: `Sequencer.markHeard` makes the
  player leave out, once, the pitches the press already sounded (`TrackPlace.heard`, by grid
  count, cleared on a division change), or a step written before its turn would sound twice.
  The buffer stores wall-clock ms and reads a beat off the clock only when Keep runs
  (`clock.beatAt` returns the held beat while stopped: a clock that does not run takes the first
  note as beat 0). The chord window (`RECORD_CHORD_WINDOW_MS`, 30) runs from a chord's first
  onset, never chained.
- **Each track has a source of its own** (`trackSource(engine)`, `engines/track-source.ts`, #126):
  the whole `track:` prefix is reserved, so no input may send notes or a pedal as one, and a
  track's source plays its own engine only. A scheduled note sounds on the engine it names,
  active or not; live keys and a track share an engine as two sources (74.15). No pedal holds a
  step (`VoiceManager`), and the wheels are the active engine's: a voice on any other engine
  starts with `bend` and `mod` at 0.
- **A param lock reaches only the voices its step starts, in their own `/s_new`** (#128,
  `Step.locks`, `engines/perform/pattern.ts`; `#lockedSpawns` and `#send` in `rack.ts`): never a
  `/n_set` on the group, never a set before the voice's `/s_new`, never a steal's release or a
  legato retune. A locked param that is mapped wins for that voice alone: its own `/n_map` for it
  is left out (never a `/n_set` after the map), the assignment and its `base` stay as they are.
  The pattern is checked whole (`patternSchema`, `assertStepLocks`): no reserved control, no
  note-on param (it picks the SynthDef from the engine's params), the engine's own params, in
  range, one per param, eight at most. A kit's slice is laid over a lock on Start, End or Root.
- **The clock's beat events stay in the app** (`BROADCAST_KINDS`, `main/control-server.ts`): the
  MCP reads the clock with `synth_clock`, never a per-beat stream.
- **A tied arp step has no release queued** (#135, `perform/arp.ts`, `#tied`): a step whose
  next arp-pattern cell is a tie queues no `PendingOff`; its keys wait for the next step, which
  ties them on, ends them by its gate, or ends them at its own time (`#endTie`: the cell is no
  tie any more, the set is empty, the arp is off, another engine is active). Whatever stops or
  resets the arp must end or drop them (`#dropTie` beside every `this.#offs = []`), or a note
  sticks. The arp pattern (`engines/perform/arp-pattern.ts`) is the one arp field that is absent
  by default: `ArpSettings.pattern` is never an empty array in the store, a patch without it
  leaves the row, and only `pattern: []` clears it (patching `DEFAULT_ARP_SETTINGS` does not).
  A new arp field goes in every hand-kept list: `arpSettingsPatchSchema`, the inline `arp` of
  `performanceSchema`, `canonical`, `normalizeArp`, the MCP's `performanceInput.arp`.
- **Never multiply GrainBuf's rate by `BufRateScale`**: GrainBuf already applies the
  buffer's sample rate (the #2 table was wrong; `defs/granular.ts`). PlayBuf does need it, and so
  does the sampler's own reader (a `Phasor` into `BufRd`, `defs/sampler.ts`).
- **A slice reaches a voice at its `/s_new`, never by a def change or a group set** (#132). A
  Sampler with slices is a kit: `#spawnParams` lays the note's slice over the knobs (`start`,
  `end`, `root` as the note itself so the rate is 1, `glideFrom` 0) for live, phrase, scheduled
  and arp notes alike, and a note outside the kit plays nothing (`#noteOn`; `#send` for the steps
  that skip it). While there are slices, the group retune and a voice's `/n_map`s leave
  `SLICE_CONTROLS` alone and a legato retune sends no `freq`: no knob, assignment or key moves a
  sounding slice. A live key on a kit skips transpose, scale lock and chord mode. The slices are
  the store's (one copy, read per voice, like the performance block) and the sampler's alone
  (`SLICE_ENGINE`: `playsSamples()` is true for granular too), an optional, tolerant `slices`
  block in its `state.json` slot and its user presets; the store's version stays 1. Onsets and a
  sample's overview are decoded in Node from the file the user picked (`sample.path`), never
  the audio dir's copy: WAV only, at most `SLICE_DECODE_MAX_BYTES`, and never a reason for a
  load to fail.
- **The control surface reaches parameters only, through `surface-policy.ts`.** A new IPC
  channel, engine op, preset action or event kind gets a row there (the typecheck fails
  without one): `refused` or `mac` unless the user decided otherwise. Never `eval`, the post
  log, notes, MIDI learn, a file path or `sc:surface` from a surface, and nothing that crosses
  to it carries code text or a path (`projectEvent`, `projectSnapshot`, `projectEngineResult`;
  a host error's text stays in the log). A surface's commands have the origin `surface`, never `ui`.
- **The surface server listens on the cable's address only, and only while switched on**
  (`SurfaceController`): never `0.0.0.0`, never loopback outside a hermetic smoke
  (`USYN_TEST_SURFACE_ADDRESS`, test-only), never a second port when 47111 is taken, no
  listener before the user's Yes. `ControlServer` (the MCP's) stays as it is: no browser, no
  `Origin`, no meters. The cable watch is event-driven (`route -n monitor`), not a timer.
- **Musical typing owns the keyboard.** Nothing may take focus on its own (the Code drawer
  opens without focus), and a new control that takes letters must be a text field or sit
  inside `[data-typing-zone]` (`input/use-musical-typing.ts`). **Tab is the typing pedal**
  outside a text field (#162), and focus moves on Option+Tab and Option+Shift+Tab
  (`lib/focus-order.ts`): nothing may rely on plain Tab outside a text field. The strip's keys
  are no tab stops, and a press on them never moves focus.
- **The keyboard strip stays one row.** Octave, velocity and the Hold tag share its first column,
  the velocity curve sits beside the MIDI input. A taller strip fails the panel and mixer fit
  checks at 1280×800 (the strip smoke checks that the readout and the tag add no line).
- **The Mac window's page has a Content-Security-Policy in the built app only** (`src/main/renderer-csp.ts`, `rendererCspPlugin` in `electron.vite.config.ts`: `apply: 'build'`, `index.html` only, never `surface.html`, which has the surface server's own). `connect-src` is 'none' and there is no blob: image or script: a new fetch, WebSocket or other network call, blob URL, eval or `new Function`, or iframe, embed, object or webview in the window's code (outside `renderer/src/surface/`) fails `renderer-csp.test.ts`, so loosen the policy there, with the reason in its comment, before adding one. An inline script is not scanned for: `script-src 'self'` blocks it at run time only. The window's Worker is `new Worker(new URL(...))`, never a blob.
- **Electron grants `midi` only, never `midiSysex`** (`main/permissions.ts`). Main needs
  `--disable-features=BlockMidiByDefault` for that: with the feature on, plain MIDI is
  requested as `midiSysex`.
- **Every test and smoke that boots SC runs on BlackHole 16ch (pinned); a guard fails any
  other device, with no opt-in.**
  No fallback: without BlackHole 16ch (`brew install blackhole-16ch`) a run fails fast. A
  scsynth a test starts by hand passes `-H BlackHole 16ch` itself (#65, 65.7; Commands).
- **scsynth's files live in the audio dir only** (`<support dir>/audio/`, scsynth `-P`):
  any local user can write any bytes there through scsynth's open port, so never put code
  or config in it, and copy a file in before scsynth reads it (samples, incl. SC's bundled
  `a11wlk01.wav`). README, Security notes.

## SC environment (this machine)
- sclang: `/Applications/SuperCollider.app/Contents/MacOS/sclang` (3.14.1)
- scsynth: `/Applications/SuperCollider.app/Contents/Resources/scsynth`
- sclang is spawned with `-D` (daemon mode — it does NOT skip startup files, so sclang
  gets its own HOME, `run/sclang-home`, emptied every boot, and no `XDG_CONFIG_HOME`,
  `XDG_DATA_HOME`, `SC_PLUGIN_PATH` or `SC_SYNTHDEF_PATH`: SC reads the XDG ones before
  HOME) + a generated conf that compiles SCClassLibrary only (`excludeDefaultPaths`: no
  Extensions dirs, so no sc3-plugins classes); `-a` would break the class library
  (verified — standalone mode excludes it).
- scsynth loads UGen plugins from the install's core plugins dir only
  (`ServerOptions.ugenPluginsPath` → `-U`, exclusive; `Contents/Resources/plugins`): no
  sc3-plugins, nothing from either Extensions dir or `SC_PLUGIN_PATH`. Engines use core
  UGens only (D4).
- OSCdefs must be `.permanent_(true)` or CmdPeriod silently kills the control channel
  (this bug cost an hour — see bootstrap.ts).
- Never boot scsynth with `Server.boot`/`waitForBoot`: its ping `/quit`s any scsynth
  already answering on the port (another session's) and boots again. The bootstrap boots
  its own scsynth without it and reports `/usyn/bootfailed` if that one ends first; the
  session leases its scsynth port (`server/port-lease.ts`) so sessions never share one (#39).
- scsynth's input side is a zero-input **donor** device (default mode: `-H "<donor>" ""`, the
  output is macOS's default by HAL id; a unique BlackHole is the last-resort donor, none at
  all boots degraded with a loud warning) or the pinned single device (`opts.device`), **never
  the default input** (= the mic: a Bluetooth headset drops to 24 kHz call mode). Never chain
  `opts.inDevice = opts.outDevice = x` (a setter returns its receiver). Never pass a
  duplicated device name to `-H` (a headset's input and output twins share one). Device
  names assigned into options are shell-escaped (`\ " $` and backtick); comparisons use the
  raw names (`lang/bootstrap.ts` `buildDeviceBlock`, #65).
- Port leases: `~/Library/Caches/ultimate-synthesizer/port-leases`, one dir for every
  session of the user, never moved by `USYN_APP_SUPPORT_DIR`, `TMPDIR` or `HOME` (#40). Tests
  get their own (`tests/setup/test-port-lease-dir.ts`).
- Run dirs: the app's is `<support dir>/run` (`control.json`, `session.lock`, `pids.json`);
  each headless MCP server has its own `<support dir>/run-mcp-<pid>`, and an MCP server
  deletes those of dead MCP servers at startup (`packages/mcp/src/run-dirs.ts`, #40). Engine
  state, presets and `settings.json` sit in the support dir itself (README, Where state lives).

## Commands
- `npm test` — unit suite, CI-safe, no SC
- `npm run test:integration` — REAL SC: boots, makes sound briefly, records. Run before
  claiming any audio-path change works.
  Its device (`tests/setup/audio-device.ts`, #65): every session boots on BlackHole 16ch
  (`brew install blackhole-16ch`); without it the run fails fast, listing the outputs (no
  fallback). The device guard there fails a test that creates a session on anything else, and
  the rate guard fails one whose sessions report a `stalled` or `rateChanged` `audioDevice`
  event ("audio device changed or stalled"); `degraded` doesn't. The live default-output boot
  and the output-only pin (built-in speakers) are skipped: there is no opt-in (10-26).
- `USYN_TEST_AUDIO_DEVICE` is **test-only, never set in production** (the user's `.mcp.json`
  doesn't set it): the integration setup sets it for sessions given no `outputDevice`; the smokes
  give it to the headless MCP server (`packages/mcp/src/headless.ts`, which then pins it instead
  of the default output; honoured only with `USYN_APP_SUPPORT_DIR`, `paths.ts` `testAudioDeviceFrom`) and to hermetic app instances (`app-paths.ts`, honoured only with
  `USYN_APP_SUPPORT_DIR`: a default-mode boot goes to it). `scripts/lib/test-audio-device.mjs`
  holds the smokes' BlackHole check, the `settings.json` pin every `app-instance.mjs` launch
  writes, and the device guard (every scsynth under the run's dir has `-H BlackHole 16ch`).
- `npm run smoke` — MCP e2e (build first: `npm run build`)
- `npm run smoke:app` — app e2e over CDP (build first); driving the app by hand: the `run-app`
  skill (`.claude/skills/run-app/SKILL.md`)
- `npm run dist` — the standalone Mac app, `release/*.dmg` (electron-builder,
  `packages/app/electron-builder.yml`; README, Standalone app). Developer ID signed when the
  keychain has the certificate, else ad-hoc. `npm run smoke:dist` drives the packaged app. The
  build bundles `@usyn/sc-core`, `ws` and `zod` into `out/main` (`electron.vite.config.ts`): the
  package holds `out/` only, so **a new runtime dependency of the app goes in that list**.
- `npm run lint` / `npm run typecheck`

## MCP dogfooding
`.mcp.json` registers the built server for sessions in this repo. After changing mcp or
sc-core: `npm run build:libs` before relying on the tools. `sc_play_and_capture` is the
hear-what-you-make loop for sclang code; `synth_play_notes` with `capture: true` is the one
for the engines. With the app running, every tool relays through it (app mode) and the UI
mirrors the `synth_*` tools; otherwise the server boots its own headless SC when a tool
needs it. Headless, only `sc_boot`, `sc_eval`, `sc_set_volume`, `sc_record`,
`sc_play_and_capture`, `synth_play_notes`, `synth_variations`, `synth_load_sample`, `synth_note`
`on`, `bench_capture` and `synth_seq` with `transport.play` (`engineSide(manager, true)`; every other `synth_seq` part works with SC off) boot SC. In app mode,
`sc_boot`, `sc_eval`, `sc_record` and `sc_play_and_capture` boot the app's SC, while
`synth_play_notes`, `synth_variations` and a `synth_load_sample` with a path fail while it is off. The server
ends on stdin end/close, SIGINT/SIGTERM or a stdout EPIPE/ERR_STREAM_DESTROYED (exit 0), or
on a crash (exit 1): either way it flushes the store and disposes SC first, under one 15 s
deadline (`packages/mcp/src/process-exit.ts`), logging to stderr only. README, MCP.

## Agent skills

### Issue tracker

Issues and wayfinder maps live in this repo's GitHub Issues (`gh` CLI). Multi-session work
runs through a wayfinder map (label `wayfinder:map`) — orient to it before starting. Maps
whose Notes say they "carry execution" hold build tickets with a per-ticket branch + gate
lifecycle. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`,
`ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: the glossary is `GLOSSARY.md` at the root (engine, instrument, live note,
phrase and the performance layer's terms); `docs/adr/` is created lazily. Use its terms and
avoid the ones it lists under _Avoid_. See `docs/agents/domain.md`.
