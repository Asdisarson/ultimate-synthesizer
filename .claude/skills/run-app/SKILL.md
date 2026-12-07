---
name: run-app
description: Use when a change to the ultimate-synthesizer Electron app (renderer UI, preload, IPC, main process) must be seen working in the real app — launching it, clicking, typing keys, resizing, taking screenshots, or checking for renderer errors — including while the user's own instance is running or other agents drive their own copies.
---

# run-app

Drive the **built** Electron app over CDP with `scripts/app-driver.mjs` (zero deps). Launch and
teardown go through `scripts/app-instance.mjs`. Every run is **hermetic**: `USYN_APP_SUPPORT_DIR`
gives the instance its own run dir, recordings, control lockfile, `state.json`, `presets.json`,
`settings.json`, Electron userData (so its own single-instance lock and debug-port file), and an
ephemeral control port. Port leases are the one thing it shares with every other session: they
stay in `~/Library/Caches/ultimate-synthesizer/port-leases`, so instances never share a scsynth
port. It runs beside the
user's app and never touches their files or their control port 47110. Its SC plays on
**BlackHole 16ch** only (#65, 65.7): every launch pins `settings.json`'s `audioOutput` to it
(merged into what the dir holds) and gives the app `USYN_TEST_AUDIO_DEVICE` for default-mode
boots (`scripts/lib/test-audio-device.mjs`). Without BlackHole (`brew install blackhole-16ch`)
SC can't boot there.

## Quick check

```bash
npm run build && npm run smoke:app
```

Seven scenarios, one after another in this order: drive, post-window, presets, audio-output,
ipad-surface, auto-boot, quit-mid-boot. Each is a hermetic launch through `app-instance.mjs` (presets
relaunches once into its own dir), torn down and checked that nothing is left. Drive and
auto-boot also spawn the real, built MCP server over stdio, pointed at the instance's dir, so it
relays in app mode (`scripts/app-smoke-mcp.mjs`, #25). With SC off, `synth_select_engine fm`
moves the rail and the panel, `synth_set_params` `fm.index` shows on the Index knob, and
`synth_presets list` answers from the app's store. With SC up, `synth_play_notes` holding C4
lights its key while it plays and clears it after, and with `capture` it is heard; `synth_perform`
turns the arp on (up, 1/8, 2 octaves) and the app's state carries the block, and `synth_note`
holding C-E-G as live notes of the source `mcp` lights the arp's upper-octave C, E and G on the
keyboard strip in turn, with nothing lit after `synth_note` `release` (#58). Every MCP
clause first checks that `sc_status` says `mode: "app"`, and the MCP server must never make a
headless run dir in the instance's dir:
- **drive** (`USYN_NO_AUTOBOOT=1`): waits for the page, checks the instrument shell (11 rail
  engines, knobs, keyboard strip), asserts `errors` is empty and that the control port isn't
  47110, writes `.run/screens/app-smoke.png`, exercises every driver command, checks every engine
  panel fits 1280×800 without scrolling, turns the Cutoff knob with real keys, wheel and mouse in
  exact real-unit steps (`scripts/app-smoke-knob.mjs`: `key ArrowUp` 2000 → 2132 Hz, a wheel notch,
  a Ctrl-wheel, double-click, drag, lost capture), drags the envelope's three dots with a real mouse
  (`scripts/app-smoke-envelope.mjs`, #114: the peak sideways moves Attack alone, the decay end moves
  Decay and Sustain, the sustain end moves Release, each dot ends under the pointer and none takes
  focus), drags the sample overview's markers (`scripts/app-smoke-wave.mjs`: on the Sampler a press takes
  the nearer of Start and End, End stops just after Start, Loop tints the stretch between them; on
  Granular a press at 50% puts Position at 0.5; a double-click opens the overview over the whole
  window and leaves the markers where they were), then checks a setting changed just before quit is on disk
  (the `will-quit` flush). It also checks that a second launch into the live instance's dir is
  refused, with the first left untouched, and that an `alert()` opened by a command is dismissed.
  The engine command channel, SC off: an `sc:engine` select is mirrored to the renderer and to a
  WS client on the control server (the MCP's path), a WS `engine` command and a namespaced
  `setParams` (`fm.index`) are mirrored back to the renderer, and the preload refuses channels
  outside its allowlist. A reloaded window starts from main's snapshot (`sc:getSnapshot`): it
  comes back on the engine a WS client selected before the reload. The live panel
  (`scripts/app-smoke-panel.mjs`): a real click on FM and a real drag on its Index knob reach
  main and a WS client; a held knob ignores MCP changes until the drag ends, and window blur,
  lost capture, a button-up move and an unmount mid-drag each end it; a WS preset load and
  mod-wheel move show; a preset picked in the select lets go of focus, and keys that play no note
  never reach the select's type-ahead (no preset or Init loads); a segment click reaches main. These checks read the page, not the bridge. The preset bar (`scripts/app-smoke-presets.mjs`): Init after a preset and
  one edit never reads the old preset; Save as… typed with real keys + Enter, a factory name
  refused inline, a replace confirm, Save overwriting, Save on a factory preset opening Save as,
  a two-step Delete. The sample drop zone (`scripts/app-smoke-samples.mjs`, #31), SC off: the
  sampler names the sample it will load, a WAV dropped with real CDP drag events is refused inline,
  and a file dropped on the header neither navigates nor loads. The keyboard strip (`scripts/app-smoke-strip.mjs`, #28): `key KeyA down`
  lights C4 with SC off and `up` clears it; `key KeyZ` shifts the labels (which follow the
  keyboard layout); real clicks on octave −/+ move them; a real mouse press on C4 lights it with SC
  off and the release clears it, and a press, drag and release leave focus where it was (#167); a
  note past C7 shows an edge arrow; a blur clears a lit key; real C twice reads 60 on the velocity
  readout and in `settings.json`'s `typingVelocity`, V twice 100, Shift+C nothing, and the readout
  shares the octave's line (#163); real Option+Tab and Option+Shift+Tab walk focus and wrap at both
  ends, Option+Tab after the roll bar's Spread pick goes on from it, and a plain Tab on a button
  moves none (#162).
  The engine view (`scripts/app-smoke-views.mjs`): Settings' Engine view pick
  (`.segment[data-engine-view]`) puts every engine in slider rows that fit 1280×800 with no
  label or value cut short, a real sideways drag on Cutoff's slider reaches main and a drag
  straight down moves nothing; Performance shows the eight macro knobs and the display on
  every engine; Knobs puts the panel back. The presets scenario picks Sliders before its quit
  and the relaunched window comes up in it.
  The live display slot (`scripts/app-smoke-scope.mjs`, #38): at 1280×800 it is hidden and
  watches nothing on every engine; at 1600×1000 it shows (idle, "SuperCollider is off") on the
  engines without a sample and stays hidden on Sampler and Granular, with no panel scrolling.
  The mini scope (`.mini-scope` in the header, `window.__usynMiniScope`): at 1280×800 it is
  shown, sized and watching, the header fits with SC off and up, a real click on it opens the
  Scope view and it steps aside while that view is up; it keeps main's frames flowing where the
  slot has no room.
  The Scope view (the rail's `.scope-toggle`, the view `.scope-view`, its button `.scope-freeze`):
  at 1280×800 it replaces the panel with two sized screens, idle while SC is off, nothing
  scrolls and the rail still fits; SC up, a held A4 draws on both (`__usynScope.screens` 2),
  the waveform is locked to the note (`__usynScope.lockHz` near 440), the source list
  (`.scope-source select`) on Subtractive shows the raw engine at its own level with the master
  at −90 dB, on FM silence, and on Output the faded mix again,
  Freeze stops the watch and main's frames and holds the picture past the release, and an
  engine picked on the rail brings its panel back.
  The performance strip (`scripts/app-smoke-perform.mjs`, #60): a 32 px row over the keys, its
  pills Voice, Scale, Chord, Arp, Transpose and Clock in that order; real clicks on the Arp label and its Latch tag toggle the arp and latch in main; a pill
  opens its panel, one at a time, Esc closes it with focus back on the pill, and a press outside
  closes one; `key KeyA` still plays with a panel open; the Scale panel's Stepped wheel switch is
  disabled under chromatic, and under a scale a real click turns it on in main's block and a second
  off (#170); the Arp panel's arp pattern (#135):
  sixteen cells that all play and no row in main, real clicks on a cell (play → rest → tie) and
  on its accent mark land in main as the whole row, halving the length cuts cells and doubling
  brings them back, `key KeyA` still plays with a cell focused, the panel stays inside the
  window at both sizes and Reset leaves main with no row; with the strip, every engine panel fits
  1280×800 and 1600×1000. The Sequencer view (`scripts/app-smoke-sequencer.mjs`, #137; the transport needs SC, so it is two
  phases): with SC off, the rail's Sequencer item opens it (eleven track rows, sixteen bank slots, the
  grid), it and the rail fit both sizes with only the note grid's pitch axis scrolling, the performance
  strip keeps one row at 1280×800, real clicks on cells and Enter on a step mark write notes into main's
  pattern, Play is disabled naming SuperCollider and main refuses a play, Mute, a slot press switching
  at once, record arm, an inspector param lock reaching main, and `key KeyA` still plays; in auto-boot,
  at 20 BPM, the pill plays and the single `.seq-head` moves, a mute, a queued (dashed) slot taken back,
  and the count-in. The mixer (`scripts/app-smoke-mixer.mjs`, #96): a real click on the
  rail's Mixer item swaps the panel for the mixer (eleven strips in rail order, three returns,
  the master row, the macro bank, no current engine on the rail); the three tabs fit 1280×800 and
  1600×1000 (the strip list scrolls past seven whole rows at 1280×800 and past ten at 1600×1000); a real click on FM's M mutes in main (`mix get`)
  and a WS client's `mix` event; ArrowUp on its level fader moves main one step; a chip opens
  the inline slot editor with the returns, master and bank still in view, a type picked in its
  select (`pickWithMouse`) puts a chorus in, Later moves it to slot 1 and the editor follows,
  Bypassed and Clear work, Esc closes it; the Modulation tab's Assign to… adds an assignment
  and its × removes it; a real right-click on macro knob M1 opens the learn menu without focus,
  Learn MIDI arms main and Esc disarms; `key KeyA` still plays with the mixer open; back on the
  engine panel the effects row shows four chips and the sends, a chip opens a popover without
  taking focus, Esc closes it, and its Mixer button opens the mixer. In auto-boot, with the
  mixer open, a note held on the rail's engine (`sc:engine` noteOn) uncovers both bars of that
  strip's meter and none of another's, the frames re-render neither the mixer, App nor the
  Header, and the meter falls silent once released. In auto-boot, with the arp on (`sc:setArp`: up, 1/8, 2 octaves), typing
  a C-E-G chord lights the upper octave's C, E and G on the keyboard strip in turn and nothing
  once the keys are up (#56), and the strip's step dots move one on per arp step and go dark
  after (#60).
  In auto-boot, a WS `playNotes` (the MCP's path) lights its keys and a pedal-held note shows
  outlined. With real keys and SC up: Tab held keeps C4 E4 ringing outlined after their keys are up,
  until Tab is (#162); 1 and 2 bend −1 and +1 in main with the last pressed winning and a centre on
  release, Shift+1 bends nothing, 3 to 8 set mod 0 … 1, and a blur centres a typed bend and leaves
  the mod (#163); in D major with a triad, Shift+1 lights exactly D4 F♯4 A4 and its key-up clears
  them with Shift let go first, Shift+2 held across X plays E4 G4 B4 to its key-up, Shift+8 is
  D5 F♯5 A5, and Tab's pedal holds a pad (#164); backslash's Hold keeps C4 E4 G4 with every key up
  (strip state `hold`), D again ends E4 only, A at another octave never ends what K keeps, a pad
  stays until pressed again, backslash off releases the rest, a blur ends what Hold keeps and
  leaves it on, Panic leaves no ghost key, and the tag adds no height to the strip at 1280×800;
  four backquote taps 500 ms apart take the tempo from 90 to about 120 BPM (#165); a real mouse
  press low on C4 is a `mouse` voice, a drag C4 → E4 leaves only E4, a release above the strip, a
  blur, a pointer cancel, a lost capture and a hidden page each end it (a page shown again does
  not), and a typed and a MIDI C4 held meanwhile outlive it (#167); Settings' Typing layout pick
  makes S play D4 and W G4 in Wicki-Hayden (labels and range bar follow, saved in main), S C♯4 in
  Fourths, and Piano puts it back (#166). Web MIDI (`scripts/app-smoke-midi.mjs`, #29): in drive, the real permission —
  `requestMIDIAccess({ sysex: false })` resolves, `{ sysex: true }` is refused and reads denied;
  the velocity curve pick beside the input takes Hard by a real pick and Fixed 90 typed in its
  field (Escape there leaves the Code drawer open), and Settings' Soft pedal pick takes 40 %, each
  letting go of focus and put back after (#168, #169).
  In auto-boot the page is reloaded onto a **fake Web MIDI** put in through the driver's CDP session
  (`addScriptOnNewDocument` + `reload`; the app has no test hook), driven as
  `window.__fakeMidi.plug/unplug/send`: note-on/off and velocity 0 are midi voices and lit keys,
  CC64 sustains, bend and mod reach main and a MIDI wheel moved after the typed 2 and 8 keys takes
  over (#163), CC66 keeps only the note held as it goes down ringing past its key-up (outlined) and CC67 plays and releases
  as usual (the level is the unit tests'; #169), CC123 ends that input's notes but not an MCP phrase,
  an unplug mid-note ends it, an unplug with the pedal down lifts it (a typed note then releases at
  once), a blur releases, one input picked in the indicator plays alone (saved as `midiInput`),
  and a burst of 200 messages blinks the LED with no re-render. A WS client's `velocityCurve` is
  refused, and a knob waiting to learn binds neither CC66 nor CC67 (#168, #169).
- **post-window** (`USYN_NO_AUTOBOOT=1`, `scripts/app-smoke-post.mjs`, #6/#33): `USYN_SCLANG`
  names a fake sclang, a shell script in its own temp dir that prints in batches (each waits for
  a go file the smoke creates, so there are no guessed delays) and then exits 3, so the boot
  fails. No real SC runs. Checked in the Code drawer's post window: the boot's lines show while
  the pill reads booting, and the log follows them; scrolled up with a real wheel, new lines
  don't move it (held), and scrolled back to the end it follows again (pinned); the failed boot
  keeps every line plus `[usyn] boot failed: …`; a reloaded window shows them all again.
- **presets** (`USYN_NO_AUTOBOOT=1`), #30's acceptance: Save as… on FM, Index turned past it, a
  quit inside the store's debounce, a relaunch into the same support dir — the page is back on FM
  with the preset selected and listed, the last Index and the dirty dot. The user's own
  `state.json` / `presets.json` must be untouched by the whole run.
- **audio-output** (`USYN_NO_AUTOBOOT=1`, `scripts/app-smoke-audio.mjs`, #65): main's audio
  outputs come from a JSON file, `USYN_FAKE_AUDIO_OUTPUTS`, honoured in a hermetic instance only
  and read on every listing, so the smoke rewrites it to make a device vanish. The Settings Output
  picker lists the file's outputs (a Bluetooth headset's twins once, marked) and keeps an
  unlisted pin as "Saved: … (not connected)". Boot SC on that pin (real sclang: no such device)
  raises "<name> isn't connected" beside the session pill without taking focus, and typing still
  plays; "Change device…" opens Settings; "Use <default> this time" boots real SC (default mode,
  which a hermetic instance given `USYN_TEST_AUDIO_DEVICE` boots on that device: BlackHole 16ch)
  and keeps the pin. BlackHole 16ch, picked with the mouse, reboots SC onto it; dropped from the
  file, SC stops with "<name> disconnected"; Reboot boots it again.
- **ipad-surface** (`USYN_NO_AUTOBOOT=1`, `USYN_TEST_SURFACE_ADDRESS=127.0.0.1`,
  `scripts/app-smoke-surface.mjs`, #111): a hermetic-only seam makes main act as if a "Test iPad"
  were on the cable, on a loopback address and an ephemeral port, so no hardware is needed and no
  SC boots. The header's notice reads "iPad connected. Use it to control the instrument?" with
  Yes, Not now and an unchecked "Always for this iPad" box, takes no focus, and KeyA still lights
  C4 while it is up; a real click on Yes leads to "Ready. Open the bookmark on the iPad." with the
  address as selectable text, and that port answers. Then the smoke is the iPad's page, over
  real sockets (`ws`, with the `Origin` a browser sends): another site's Origin is refused; an
  unknown browser gets a pairing-only socket whose call is never answered; it asks to pair, the
  socket and the Mac's notice show the same four digits, a real click on They match gives it a
  ticket and its claim sets the HttpOnly cookie, once; with the cookie, Cutoff set from the page
  is in main and one set on the Mac reaches the page as a `params` event; `sc:eval`, a `noteOn`
  and `sc:surface` are refused and nothing ran. Stop takes the notice away, closes the page's
  socket with 4410 and frees the port; Settings lists the remembered "Test iPad" and Forget
  empties the list. With SC booted from the header (tempo 20 bpm), the transport row (#138) is
  driven twice: on the socket (`seq` play, queue and its cancel, a mute, stop; a `seq` naming
  steps, record, keep, chain, metronome, set or `pattern` is refused whole and nothing moves; the
  page hears the six surface fields only), and by real taps on the surface's own page, loaded in a
  headless Chrome the smoke starts itself (`scripts/lib/headless-chrome.mjs`, its own throwaway
  profile, paired by the cookie set over CDP; Electron's window can't open that page). With no
  Chrome, Chromium, Edge or Brave under `/Applications` the page clauses are NOT EXERCISED.
- **auto-boot**: boots **real SC** on launch with no click until the header's session pill
  (`.session-pill[data-state="ready"]`) reads `Ready` (`.run/screens/app-smoke-ready.png`); one
  note sent over `sc:engine` is a voice (held, released, gone after `/n_end`) in the renderer and
  a WS client, and so are a zero-gap tap (`noteOn` + `noteOff` sent in one tick, so the release
  reaches scsynth before the synth's first block) and a WS `playNotes` of a 1 ms note; the WS
  client gets no meter frames while the renderer does, and there they re-render the meter bars
  but never the engine panel, App or the Header (`window.__usynRenders`, render counts per
  component). The display slot (#38), at 1600×1000: a held A4 is drawn live (`window.__usynScope`:
  frames drawn, the drawn peak at 440 Hz within a semitone, the average draw cost under 4 ms) and
  the slot goes quiet (RMS 0) after the release; App, Header, panel and slot never re-render
  meanwhile; the WS client gets no `scope` frames; with the window hidden (a `visibilitychange`)
  and again back at 1280×800 it unwatches and main stops sending them (visible again, they flow). A held note lights its key and an engine switch dots the engine still sounding;
  an sclang error posted while the Code drawer is shut badges the Code button until it opens,
  and so does a WS (MCP) eval that fails at run time, which sclang posts no `ERROR` line for
  (main posts `[usyn] eval failed: …`);
  a knob turned after **Quit SC** is still on the knob and in main after **Boot SC**. The sample
  drop zone (#31): a 1.5 s 32 kHz WAV dropped on the sampler shows its name, 1.50 s, Mono,
  32.0 kHz and plays from a new buffer (a note is a sampler voice); a text file named `.wav` shows
  an inline error with the previous sample still shown and playing; **Use built-in** goes back
  to a11wlk01.wav. Musical
  typing through real key events:
  `key KeyA down` is a held `typing` voice and `up` ends it; ⌘ going down releases a key still
  held; X / Z move the octave (strip label and saved setting follow); a rail click selects the
  engine typing plays (Physical), and an MCP (WS) select moves the rail back (Subtractive) and
  typing follows; a window `blur` and a `visibilitychange` to hidden each release a key still
  held; the Code drawer opens without taking focus (keys still play), its editor types instead of
  playing, Esc leaves the editor (keys play again) and a second Esc closes the drawer.
  `window.open` and navigation away are blocked. Last, the renderer is crashed (CDP `Page.crash`)
  with a key held, a MIDI pedal down and the bend off-centre by the typed 2 key alone (the MIDI
  wheel moved and back at centre first, #163), and main must release that note,
  lift the pedal and centre the bend. Main then reloads the window: the new page is back on the
  live session (Ready) and main sends to it again (a WS engine select and meter frames show).
  Main's `[usyn] the window's page is back: …` line must say it sent the dead frame nothing
  between the crash and the new page's navigation. It quits through `app-instance.mjs
  teardown`, which must see every pid it recorded gone with none SIGKILLed; its sclang and
  scsynth are gone.
- **quit-mid-boot**: quits while SC is still booting; the boot is aborted and no sclang/scsynth
  survives.

Every quit gets 20 s, past the app's own 15 s quit deadline: a quit that hangs exits by itself
and logs the step it cut (`[usyn] quit took longer than …`), and that line fails the scenario.
Preset-bar clicks go through `clickBarButton` (`scripts/app-smoke-presets.mjs`), which waits
until the bar shows the button (Save as… exists only while the bar is idle) and it is enabled,
not busy with the last action.

So it needs SuperCollider installed. No sound is heard: auto-boot's notes play with the master
at −90 dB, except the MCP capture clause, which lifts it to −20 dB for its short recording. If the user's own app is running, the
smoke checks that it still answers an authenticated `status` call and that its lockfile is
untouched afterwards. A live pid alone doesn't count, because pids get reused. With no user app
running, that clause is reported `NOT EXERCISED`; pass `-- --require-user-instance` to make that a
failure. If anything hangs, the run fails at `USYN_SMOKE_DEADLINE_MS` (default 300 s) and is torn
down.

## MIDI clock probe

`node scripts/midi-clock-probe.mjs [--seconds 60] [--input <name part>] [--follow] [--out <file.json>]`
runs against a running, built app (launch a hermetic one with `app-instance.mjs`, best with
`USYN_NO_AUTOBOOT=1`: it needs no SC) while a master, Logic Pro over an IAC bus (README, Playing),
sends clock. Over CDP it listens beside the app on the page's own Web MIDI and logs every F8, FA,
FB, FC and F2 with CoreMIDI's stamp: each second the tick rate, jitter and largest gap, at the end
a JSON log (default `.run/midi-clock-probe-<time>.json`). `--follow` also switches the app's clock
source to MIDI and records main's `clock` events, then sets the source back. It reads the fit
from the built sc-core (`npm run build:libs`). Quit the app when done: its debug port is
unauthenticated. #59 tunes the follower's constants with it.

## Interactive loop

Shell state doesn't persist between calls, so every command names the dir inline.

1. `npm run build` — drive the build, never `npm run dev`.
2. Launch it with an ordinary foreground call:
   `node scripts/app-instance.mjs launch`. The command returns once the app is up.
   - **It refuses** when `.run/app` already holds a live instance, such as another agent's or one
     you forgot. A live instance is one whose lockfile's app answers, or a starting one that holds
     the dir's Electron `SingletonLock`. The refusal names the pid. Drive that instance, tear it
     down, or use another dir: `node scripts/app-instance.mjs launch .run/app-2`, then set
     `USYN_APP_SUPPORT_DIR=.run/app-2` in every command below.
   - Otherwise it removes the stale `DevToolsActivePort` and starts the built app detached with
     `--remote-debugging-port=0` and `USYN_NO_AUTOBOOT=1`. Prefix `USYN_NO_AUTOBOOT=0` to let it
     auto-boot SC. It waits for the instance's own lockfile and debug port, logs to
     `.run/app/app.log`, and fails if the app quits during launch.
   - It never deletes `.run/app/run/pids.json`. Teardown reads that file to stop an
     sclang/scsynth that a crashed run left behind, so **tear a crashed instance down before you
     relaunch into its dir**. Otherwise the new instance's first SC boot SIGKILLs the old
     run's leftover SC, with no report, where teardown would stop it gracefully and say what
     survived. The boot checks each listed pid first, as teardown does: it kills one only if
     the pid still runs the `sclang` or `scsynth` binary and started no later than the file
     was written (`killStalePids`, `isOurScProcess` in `packages/sc-core/src/session.ts`).
3. Drive the app. Each call is `USYN_APP_SUPPORT_DIR=.run/app node scripts/app-driver.mjs <command>`:

| Command | Does |
|---|---|
| `wait-text <text> [ms]` | wait until the page shows text (default 10 s). Start with `wait-text ultimate-synthesizer`. **Quote multi-word text** (`wait-text "Boot SC" 5000`): a second word is read as the timeout, so unquoted `wait-text Boot SC` exits 2 with usage |
| `ss [path]` | PNG screenshot (default `.run/screens/<time>.png`, gitignored); Read the PNG to look |
| `click-text <text>` | real mouse click on the smallest visible element showing text; says if it is disabled |
| `key <code> [down\|up\|press]` | `KeyboardEvent.code`: `KeyA`, `Digit1`, `Semicolon`, `Space`, `MetaLeft`… |
| `size <w> <h>` | outer window size, like BrowserWindow (viewport height = h − 32) |
| `js <js>` (= `eval`) | run in the renderer, promises awaited, JSON out, e.g. `window.usyn.invoke('sc:getState')`. Use `js`: worktree guards refuse command lines containing `eval` |
| `drop <selector> <file>...` | drag files from the OS onto the element's centre (CDP `Input.dispatchDragEvent` dragEnter/dragOver/drop), as a Finder drag: `webUtils.getPathForFile` resolves them. E.g. `drop .sample-area /abs/kick.wav` |
| `errors` | `window.__usynErrors` (uncaught errors, unhandled rejections, console.error); exit 1 unless `[]` |

   **JS dialogs.** An `alert`/`confirm`/`prompt` that a command opens is dismissed at once
   (`confirm` returns false) and named on stderr (`[app-driver] dismissed a JS … dialog`). A
   dialog that opens while no driver command is connected, such as one from a `setTimeout`,
   can't be dismissed over CDP. Chromium only lets the session that saw the dialog open close
   it. Every later command then fails fast, saying so. Tear the app down.
4. **Teardown — always.** The debug port is unauthenticated and reaches `sc:eval`. Run
   `node scripts/app-instance.mjs teardown` (pass the dir if you launched elsewhere). It:
   - records every pid **before** quitting, because a graceful quit deletes `control.json` and
     `pids.json`. Recorded are the app, its process tree via `pgrep -P`, and `pids.json`'s
     sclang/scsynth. The tree covers the Electron helpers, and sclang and scsynth even when the
     quit lands mid-boot, before `pids.json` exists;
   - SIGTERMs the app, which is a graceful quit: SC is disposed, the lockfile and `pids.json` are
     removed, and the debug port is closed;
   - polls `kill -0` until every recorded pid is gone. A recorded process still alive at the
     deadline is SIGKILLed only if its command line is unchanged, so a reused pid is never hit;
   - checks that the debug port no longer answers;
   - never signals a lockfile pid that isn't this checkout's Electron;
   - once the app is gone, re-reads `pids.json` and keeps only the pids that are still the
     sclang or scsynth it recorded (the check below). It removes the file when none are. A
     graceful quit has already removed it. After a crash, or a quit that fell back to SIGKILL,
     the file would otherwise still name stopped pids for the next SC boot to check and kill.
     The output says whether the file was removed or rewritten. A rewritten file
     means an SC is still running, for example one written mid-boot after teardown read the
     file. Teardown names it as STILL ALIVE and exits 1.

   **The app already crashed?** Teardown still reads `pids.json`. It SIGTERMs the sclang/scsynth
   pids listed there, polls, and SIGKILLs any that are left. A listed pid is touched only if it
   is still the SC that `pids.json` recorded:
   - its executable (argv[0], `ps -o comm=`) is the `sclang` or `scsynth` binary. Arguments never
     count, so `vim …/notes/scsynth` or `codesign -dv …/Resources/scsynth` is not SC;
   - it started (`ps -o lstart=`) no later than `pids.json` was last written. A pid reused since
     then, even by another agent's real sclang/scsynth, started after the file was written. Only
     a reuse within the write's own second gets past this, because `lstart` counts whole seconds.

   A pid that fails either check is named in the output and left alone. Teardown then drops it
   from `pids.json` along with the stopped ones.

   Exit 0 means every pid teardown recorded is gone. Exit 1 lists what survived. One gap remains:
   if the app crashed mid-boot, before `pids.json` was written, the SC processes it started have
   no record left. Teardown can't find them. `pgrep -fl "sclang|scsynth"` shows them, but other
   agents' runs show up there too, so kill only a pid you can tie to your own run.

## Sound

Clicking **Boot SC** boots real SuperCollider (recordings land in `.run/app/audio/recordings`).
Keep any test tone at amplitude ≤ 0.2 and quit SC — or the app — before you finish.

## Common mistakes

| Mistake | Result |
|---|---|
| Launching with a bare `npx electron packages/app …` | no live-instance guard: a second launch into a live dir loses the single-instance lock, quits silently, and its teardown may hit another agent's app |
| No `USYN_APP_SUPPORT_DIR` on driver calls | the driver falls back to port 9333, which is not your instance |
| Fixed `--remote-debugging-port=9333` | another agent's app may own it; the driver refuses pages from other checkouts |
| `npm run dev` | it renders, but it is not a hermetic instance: no live-instance guard, the user's real support dir (their `state.json`, presets, lockfile), port 47110, and it boots SC on launch unless the user's setting is off. Build, then launch with `app-instance.mjs` |
| `rm -rf .run/app` instead of teardown | deletes `pids.json`, so an SC a crashed run left behind is never stopped |
| Relaunching into a crashed instance's dir without teardown | the new instance's SC boot SIGKILLs the old run's leftover SC with no report (it checks each pid's binary and start time first); teardown would stop it gracefully and say what survived |
| `kill <app pid>` and walking away | nothing confirms the app's SC and helpers exited; `teardown` polls until they have |
| `alert()` from a timer or event handler | the dialog opens with no driver connected; it can't be dismissed over CDP, so tear down |
| Skipping teardown | open debug port + orphan Electron/SC processes |
