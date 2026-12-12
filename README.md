# ultimate-synthesizer

A **SuperCollider workstation**: an Electron control surface and an MCP server wired to the
same live instrument. SuperCollider is the sound engine; sclang eval is a first-class
control path, so everything SC can do — synthesis in every paradigm, buffers, patterns,
NRT rendering, multichannel — is reachable from day one. Direct OSC to scsynth is the
low-latency fast path for knob control.

**Shared live instrument:** when the app is running, the MCP relays through it — Claude
turns the same knobs the user sees, and both watch the same post window. Without the app,
the MCP boots its own headless SC session.

## Layout

| Package | What it is |
|---|---|
| `packages/sc-core` | The SC connection layer: sclang process supervision, OSC codec (hand-rolled), eval protocol, recording + WAV and spectral analysis, WS control protocol schemas. Also the engines (`src/engines/`): catalog, SynthDefs, the rack and its voice manager, sample import, and the store for engine state and presets |
| `packages/mcp` | MCP server (stdio): the `sc_*`, `app_*` and `synth_*` tools (see MCP below) |
| `packages/app` | Electron app, the instrument: a header (session and storage pills, the audio-output notice, Boot/Quit SC, the mini scope (a small live waveform of the output, locked to the note, that opens the Scope view on a click and gives way first when the header is full: about 84 px wide at 1280 px with SC up), Panic, master fader and meters, Code and Settings buttons), the engine rail, the engine panel (presets, knobs, envelope view, the macro row with the one-line effects row beside it), the mixer view (the Mixer item on the rail swaps it in for the engine panel: a Mix tab with a channel-strip row for each of the eleven engines (seven show at 1280×800 and the list scrolls; the returns, the master and the macro bank stay put), the three returns and the master section, a Buses tab with the returns' and the master's insert chains, a Modulation tab, and the macro bank under all three), the performance strip, the keyboard strip (it shows every source's notes and plays with the mouse), the Scope view (the Scope item on the rail swaps it in for the engine panel: the live waveform over the live spectrum of the output, at any window size and on every engine, with a list that picks the output or one engine on its own, the waveform locked to two cycles of the note, and a Freeze button that holds the picture), a live scope slot under the panel on large windows, and the Code drawer (eval box and post window). The scope's label is the trace's true peak in whole dBFS, or "silent" once that rounds below −90 dBFS (`lib/scope-view.ts`, `scopeLabel`). A selected segment carries a 2 px accent underline, so its state doesn't rest on the fill's contrast alone (`styles/base.css`). Graphite dark with azure accents, system font, 1280×800 minimum. Main runs the WS control server the MCP connects to, and, for an iPad on a USB cable, the control surface's own server (README, Playing) |

## Requirements

- macOS with [SuperCollider](https://supercollider.github.io) installed at
  `/Applications/SuperCollider.app` (3.14+; override with `USYN_SCLANG`)
- Node ≥ 22 (to build; the standalone app needs only SuperCollider)
- For `npm run test:integration`, `npm run smoke` and `npm run smoke:app`:
  [BlackHole 16ch](https://github.com/ExistentialAudio/BlackHole) (`brew install
  blackhole-16ch`). Every test and smoke that boots SuperCollider plays on it, pinned, so a
  test's sound never depends on (or reaches) your speakers or headphones. Without it a run stops
  at once, listing your outputs; there is no fallback. A guard fails any boot on another device,
  and a test fails if its audio device stalls or changes rate mid-test ("audio device changed or
  stalled"). The two tests that must play on a real output (the system default output, and the
  built-in speakers pinned) are skipped, with no opt-in

## Commands

```bash
npm install            # once
npm run build          # tsc for libs + electron-vite for the app
npm run build:libs     # tsc for sc-core + mcp only (what the MCP server runs)
npm run dev            # launch the Electron app (dev, HMR)
npm test               # unit tests (no SC needed)
npm run test:integration  # real-SC integration suite (boots sclang+scsynth, makes sound)
npm run smoke          # end-to-end MCP smoke test (spawns the MCP like Claude Code does)
npm run smoke:app      # drives the built app over CDP beside your own instance (scripts/app-driver.mjs)
npm run dist           # the standalone Mac app: release/*.dmg (see Standalone app)
npm run smoke:dist     # drives the packaged app (after npm run dist)
npm run lint           # biome (it doesn't check Markdown)
npm run typecheck
```

`npm run dev` uses your real support dir and, unless Settings says otherwise, boots SC on
launch. To
drive the app from an agent or a script, use the `run-app` skill
(`.claude/skills/run-app/SKILL.md`): it launches the built app as a hermetic instance
(`scripts/app-instance.mjs`) and drives it over CDP (`scripts/app-driver.mjs`), beside your own
instance.

Environment: `USYN_SCLANG` (sclang's path), `USYN_APP_SUPPORT_DIR` (a hermetic support dir;
see Where state lives), `USYN_NO_AUTOBOOT=1` (don't boot SC on launch, whatever the setting
says), and, for the smokes, `USYN_SMOKE_DEADLINE_MS` and `USYN_STORE_DEBOUNCE_MS` (honoured
only in a hermetic instance). `USYN_TEST_SURFACE_ADDRESS=127.0.0.1` is the smokes' stand-in for
an iPad on the cable (hermetic instances only, loopback only, an ephemeral port), and `none`
tells a hermetic instance there is no cable at all, so an iPad plugged in during a smoke raises
no notice in it; never set it otherwise. `npm run dev` does not serve the control surface: it needs a built app.

### Standalone app

```bash
npm run dist
```

builds everything and writes `release/Ultimate Synthesizer-<version>-<arch>.dmg` (electron-builder,
`packages/app/electron-builder.yml`). Open the `.dmg`, drag **Ultimate Synthesizer** to
Applications and double-click it: it needs no repo, `npm` or terminal.

What the app requires on the Mac it runs on:

- [SuperCollider](https://supercollider.github.io/downloads) 3.14+ in `/Applications`. The app
  carries none of its own. Without it the app opens, says so and offers the download page.
- Nothing else. Node, React and the engines are inside the app. Its state is where the
  repo's build keeps it (Where state lives), so the two share presets and settings.

The MCP server is not in the app. It stays in this repo and relays through the running app,
packaged or not (MCP).

**Signing.** `npm run dist` looks in your keychain for a "Developer ID Application" certificate.

- Without one the app is ad-hoc signed and not notarized. It runs on the Mac that built it. On
  another Mac, Gatekeeper blocks the first launch until you allow it in System Settings, Privacy
  & Security.
- With one the app is signed with it under the hardened runtime, and notarized when
  notarization credentials are in the environment. Both need a paid Apple Developer account.
  One-time setup, all of it yours to run (no password goes in this repo or a chat):
  1. Create a "Developer ID Application" certificate in Xcode (Settings, Accounts, Manage
     Certificates). It lands in your keychain.
  2. Store notarization credentials in the keychain under a profile name:
     `xcrun notarytool store-credentials usyn-notary` (it asks for your Apple ID, team ID and an
     app-specific password).
  3. Build with `APPLE_KEYCHAIN_PROFILE=usyn-notary npm run dist`.

`npm run dist` builds for this Mac's architecture. `npm run dist -- --universal` builds one app
for Apple silicon and Intel. The app has no icon of its own yet (it uses Electron's).

`npm run smoke:dist` copies the packaged app out of the repo, launches it as a hermetic instance
on BlackHole 16ch and checks that its page and the control surface's load from the package,
SuperCollider boots, a typed key makes sound and a quit saves state. It does not cover
Gatekeeper or notarization.

## Engines

Eleven engines, one active at a time (the rail, `synth_select_engine`): the first seven and
the engine pack's four (Vowel, Drum, Organ, FM 4; #192). Notes held on the
old engine ring out after a switch. The catalog, `packages/sc-core/src/engines/catalog.ts`,
is the one description of every engine: the app's panels, the rack and the MCP tools all
read it. A param id is the SynthDef control name, so `/n_set` on an engine's group retunes
every voice. The SynthDef bodies are in `packages/sc-core/src/engines/defs/`. They use core
UGens only, no sc3-plugins (D4).

Every engine also has an envelope (`attack`, `decay`, `sustain`, `release`) and `level` (dB,
−60 to +6); the Drum has the level only (each piece has its own Decay, and the panel draws no
envelope for it). Pitch bend is ±2 semitones. Velocity sets the voice's `amp`, linear up to 0.3 at
127. The mod wheel acts inside the SynthDef on the engine's macro target; the knob doesn't
move.

Every engine has a **Lag** too (`slew`, 1 ms to 2 s, 30 ms unless a preset says otherwise): how
long a knob's move takes to arrive in a sounding voice. The generated preamble lags every
continuous live param by it, so a controller's steps (a Xone:K2 pot has 127) never zipper, and
a long Lag turns a move into a glide. A new voice starts on its values (a step's param locks
too), a pick, a switch and a note-on param are read as sent, and pitch has its own Glide. A
source mapped onto a knob is smoothed by the same time, so a long Lag softens a fast LFO there.
No engine body lags a knob itself: the Vowel's and the Organ's knobs follow the Lag too, and only the Vowel's mod wheel keeps a 50 ms smoothing of its own.
It is saved with the preset; no roll ever throws it.

| Engine | SynthDef · voices · mod wheel | Params (besides envelope, level and Lag) | Factory presets |
|---|---|---|---|
| subtractive | `usyn-subtractive`, or `-u1`, `-u3`…`-u7` by `unison` · 16 · cutoff +4 oct | `shape` (saw → pulse), `pw`, `detune` (ct), `unison` (1–7; read at note-on), `spread`, `sub`, `noise`, `sync` (hard sync, #197: each copy is a saw restarted at its own pitch; the shape is the saw then), `syncRatio` (1–8: how much faster the restarted saw runs), `syncEnv` (the envelope sweeps that up to two octaves more), `cutoff` (30 Hz–18 kHz), `res`, `envAmt` (−1–1, ×5 oct), `keyTrack` | Warm Pad, Acid Bass, Bright Lead |
| fm | `usyn-fm` · 16 · index +8 | `ratio` (0.25–16), `feedback` (full knob = 0.95 rad), `index` (0–20), `indexEnv`, `modDecay` (0.01–10 s) | E-Piano, Bell, Growl Bass |
| wavetable | `usyn-wavetable`, or `-u1`, `-u3`…`-u7` by `unison` · 16 · position +0.5 | `position`, `detune`, `unison` (1–7; read at note-on), `spread`, `cutoff`, `res`, `lfoRate` (0.01–20 Hz), `lfoDepth` | Morph Pad, Digital Pluck, Glass Lead |
| additive | `usyn-additive` · 16 · tilt × (1 − mod) | `partials` (1–32), `stretch` (0–0.05), `tilt` (0–3; partial k at k^−tilt), `evenLevel`, `shimmer` | Organ, Hollow Clarinet, Shimmer Choir |
| sampler | `usyn-sampler` · 16 · cutoff +4 oct | `root` (MIDI 24–96), `tune` (±24 st), `start` and `end` (what plays lies between them; both live), `loop` (that stretch repeats), `cutoff`, `res` | Tape Voice, Looped Texture, Low Drone |
| granular | `usyn-granular` · 8 · spray +0.5 | `position`, `root`, `density` (1–200/s), `lock` (#198: the grains start at the note's frequency × `lockRatio`, 0.25–4, instead of at `density`: a buzz in tune, held to 100 grains sounding at once), `size` (0.01–0.5 s), `scan` (−1–1 × real time), `spray`, `pitchJitter` (0–12 st), `spread` | Cloud, Frozen, Stutter |
| physical | `usyn-phys-string` / `-bar` / `-tube`, picked per note by `model` · 16 · brightness +0.5 | `model` (String, Bar, Tube; read at note-on), `material` (bar), `breath` (tube), `noise`, `brightness`, `decayTime` (0.1–10 s), `damping` | Nylon Pluck (string), Marimba (bar), Breathy Flute (tube) |
| vowel | `usyn-vowel` · 16 · vowel +2 | `vowel` (0–4: a, e, i, o, u, morphing between neighbours), `size` (±12 st: all three formants together), `width` (0.5–4 ×: the peaks' bandwidth), `bright` (the upper two peaks' level), `vibrato` (0–100 ct), `vibRate` (0.5–12 Hz) | Choir Ah, Ooh Pad, Vox Lead |
| drum | `usyn-drum-kick` / `-snare` / `-hat` / `-open` / `-tom` / `-clap`, picked per note · 16 · punch +0.5 | `map` (Kit: the key picks the piece; Pitched: `piece` on every key, in pitch; both read at note-on), `piece`, `punch` (the attack), and per piece a Tune (±24 st) and a Decay: `kickTune`, `kickDecay`, `snareTune`… No envelope: a piece ends by itself | Box Kit, Tight Kit, Sub Kick Bass |
| organ | `usyn-organ` · 16 · vibrato +0.5 | `draw1`…`draw9` (the drawbars: 16', 5 1/3', 8', 4', 2 2/3', 2', 1 3/5', 1 1/3', 1'), `click` (at note-on only), `vibrato` | Jazz Trio, Full Gospel, Soft Flutes (each with the rotary insert in slot 1) |
| fm4 | `usyn-fourop-a1`…`-a8`, picked per note by `algorithm` · 16 · feedback +0.5 | `algorithm` (1–8; read at note-on, held notes keep theirs), `feedback` (operator 4's own; full knob = 0.95 rad), and per operator `ratio1`…`4` (0.25–16), `level1`…`4`, `attack1`…`4`, `decay1`…`4` (to silence; at the top, 30 s, the level holds instead) | Tine Piano, Brass Stack, Glass Bells |

- **The Drum** (#194). Six pieces, each a one-shot: it rings out by its own Decay however long
  the key is held, and a key let go never cuts it. **Kit** maps every octave the same way: C
  kick, C♯ D E snare, D♯ clap, F G A B four toms, F♯ G♯ closed hat, A♯ open hat. **Pitched**
  plays the chosen piece on every key at the key's pitch, so a long kick is a bass line in
  tune. In Kit a key is a piece, not a pitch: Transpose, scale lock and chord mode leave it
  alone (a chord pad still plays its chord's notes, each a piece); a closed hat does not cut
  an open one; mono and legato both cut the ringing hit
  when a new key comes.
- **FM 4** (#196). Four sine operators and eight routings (the classic four-operator set).
  A carrier's level is its loudness; a modulator's is its index (8 rad at full). 1: 4→3→2→1.
  2: 3 and 4 into 2, then 1. 3: 3→2→1 with 4 into 1. 4: 4→3→1 with 2 into 1. 5: two pairs,
  2→1 and 4→3. 6: 4 into 1, 2 and 3. 7: 4→3, with 1 and 2 plain. 8: four plain sines. The
  operators' envelopes fire once per voice, so in legato a retuned note has no new attack.
- **The Organ** (#195). Pulling a drawbar out makes it louder (the sum is not normalized). Its
  speaker is the **rotary** insert, which any engine can use.

- **Rolls** (#142). The roll bar beside the preset bar finds a sound without turning every
  knob. **Mutate** nudges each unlocked knob by up to the Spread (Subtle 5 %, Medium 15 %, Wild
  35 % of its travel, so an `exp` knob moves evenly by ear); **Randomize** throws each anywhere in
  its safe range, and the selectors with it (the physical `model`, `unison`, the sampler's
  `loop`, the Drum's `piece`, FM 4's `algorithm`, `sync`, `lock`; never the Drum's `map`); **Back** puts back every param the last roll replaced (one step, per engine, in the
  rack's memory: forgotten on a preset load, Init or a restart). A roll is one `setParams`: a
  modulated knob moves its assignment's centre, a note-on param waits for the next note, the
  preset turns dirty. Safe ranges keep a blind roll playable: resonance and FM feedback stay in
  the lower 70 % of their range, noise in the lower half, the cutoff above 150 Hz, the level
  between −18 and 0 dB, FM 4's first operator (a carrier in every algorithm) at half or more;
  `root` and `tune` never roll. Each group's header has a lock; a locked
  group's knobs stay put. **Envelope and Amp are locked by default**, so a roll changes the tone,
  not the loudness or the feel of the keys (with the Envelope unlocked a rolled slow attack can
  open after a struck bar has rung out: silence). Locks are per engine, in `settings.json`
  (`rollLocks`), edited on the Mac; the iPad has the roll bar and rolls under the Mac's locks,
  as an MCP roll that names none does. Every roll has a seed (`engines/randomize.ts`,
  mulberry32): the same seed on the same params is the same roll, which is what
  `synth_randomize` returns and takes. `randomize.integration.test.ts` rolls every engine on
  real SuperCollider under the default locks: each roll sounds, none clips.
- **Unison** (#140). A subtractive or wavetable voice stacks `unison` copies of its oscillator,
  spread evenly over ±`detune`/2 cents and, by `spread`, across the stereo field (0 keeps them all
  in the middle). Two copies with no spread is what both engines always were, so no preset
  changed. Each count is its own SynthDef, so a voice only runs the copies it sounds; the price
  is that a `unison` change takes the next note, like the physical engine's `model`. The gain is
  1/√(2n), level in power whatever the count. Sixteen voices of seven copies measure about 20 %
  of scsynth's CPU on the subtractive engine and less on the wavetable one
  (`engines/defs/unison.ts`, `unison.integration.test.ts`).
- **Voices.** At an engine's cap, a new note steals the oldest released voice first, then the
  oldest pedal-sustained one, then the oldest held one. The stolen voice gets a 20 ms forced
  release (`engines/voice-manager.ts`). A chord (chord mode) spawns lowest note first; one wider
  than the cap plays its lowest notes and never steals its own voices. Mono and legato play one
  voice, so the cap and stealing don't apply. Knob changes reach scsynth as at most one merged
  `/n_set` per 16 ms (`engines/param-coalescer.ts`). Panic (`sc_stop_all`) is a CmdPeriod;
  voices leave the rack only on their `/n_end`. Every CmdPeriod (Panic, or a `CmdPeriod.run`
  in eval'd code) rebuilds the node tree, and on that rebuild (the session's `master` event)
  every pedal comes up, sustain, sostenuto and soft (`engines/rack.ts`). The `allNotesOff` command releases every
  voice and lifts every pedal too.
- **Performance block.** Every preset, factory or user, carries the engine's performance
  settings: voice mode, glide, scale lock and the stepped wheel, chord mode and arp, the arp pattern with it (see Playing, The performance layer;
  `engines/perform/schema.ts`). A preset load applies its block, Save writes it, Init resets it
  to the defaults (poly, no glide, chromatic, no chord, arp off,
  no arp pattern), and a change marks the preset dirty like a knob. The arp pattern is written
  only when there is one, so a block from before it existed loads as it always did. Each engine keeps the block it last had, so switching engines applies the
  new engine's own. A preset without a block plays the defaults. Four factory presets carry one
  (`catalog.ts`): Acid Bass (arp `up`, 1/16, 1 octave, gate 50 %), Digital Pluck (arp `upDown`,
  1/16, 2 octaves), Shimmer Choir (triad, spread 1) and Stutter (arp `random`, 1/32, 1 octave).
  Tempo, clock source and transpose are global and never in a preset.
- **Wavetables.** Node builds 8 single-cycle tables in server buffers (`/b_gen sine1`) once
  per scsynth: sine, triangle, sine+2nd, saw8, square32, saw32, formant, equal24. That is
  their order by brightness (spectral centroid), so brightness rises with `position`
  (`engines/wavetables.ts`).
- **Samples (sampler, granular).** The default is SuperCollider's bundled `a11wlk01.wav`.
  Load your own by dropping a file on the sample area, with **Load sample…**, or with
  `synth_load_sample`: WAV, RF64, AIFF, AIFC or FLAC, at most 10 minutes and 1 GiB. The
  header is checked first, the file is copied into `audio/samples/<sha256><ext>`, and scsynth
  reads the copy's channel 0 (`engines/samples.ts`, `engines/sample-bank.ts`). Each engine
  remembers its sample. A new sample doesn't free the old buffer while a voice still reads it.
  A voice counts as a reader from its `/s_new`, and scsynth's `/n_go` confirms it started;
  from then on it holds the buffer until its `/n_end`. A voice with no `/n_go` within 3 s (a
  `/s_new` scsynth failed) stops holding it (`VOICE_START_TIMEOUT_MS`). That is an expiry, not
  a readiness check, and the one timer there: if the `/n_go` of a voice that did start is lost,
  its old buffer can be freed under it and that voice goes silent.
- **Slices (sampler).** The Sampler's sample can be cut into up to sixteen slices, each on its
  own key from C1 up: a kit. The Slices row at the top of the Sample module cuts it in equal
  parts (**Cut in N**) or where its hits start (**Cut at onsets**), and **Clear** takes the
  slices away; on the overview a line marks where each slice starts, flagged with its note, in
  place of Start and End, and a drag moves it (sent when the drag ends). A
  slice runs to the next one's start, the last to the end of the sample. A slice plays at the
  speed it was recorded, whatever its key: Tune and the pitch wheel still shift it, Loop repeats
  it, and Start, End and Root rest while there are slices. A key with no slice plays nothing. On
  a kit, live keys skip transpose, scale lock and chord mode, so a key always plays its own
  slice; voice mode still applies, and a kit wants poly (in mono and legato one slice sounds at
  a time, and a legato key over a held one plays nothing new). The slices are saved with the
  Sampler's preset and stay when another sample loads; slices found in, or dragged on, a
  sample of another length show as **Cut from another sample**. Init clears them and keeps the
  sample. **Cut at onsets** reads the file you picked, in Node (a spectral-flux pass,
  `audio/onsets.ts`), and only a WAV of at most 64 MiB decodes there: for AIFF, FLAC or RF64 it
  says so and changes nothing, and equal parts and dragging still work. The same decode draws
  the waveform of your own WAV files; other formats load and play with no waveform
  (`engines/slices.ts`). There is no MCP tool for slices yet.
- **Granular pitch.** `GrainBuf` already applies the buffer's sample rate, so the grain rate
  is never multiplied by `BufRateScale`; only the scan `Phasor` uses it (`defs/granular.ts`).
  The sampler's reader (a `Phasor` into `BufRd`, from `start` to `end`) does need `BufRateScale`, and has it.
- **Physical.** The tube's pitch is capped at 600 Hz: its loop runs through
  `LocalIn`/`LocalOut`, so one block is its shortest period. The string and the tube take
  their loss filter's phase delay off the delay time, which keeps them in tune
  (`defs/physical.ts`).

## Playing

### Musical typing

The computer keyboard plays the active engine (`packages/app/src/renderer/src/input/`:
`qwerty.ts` is the key map, `use-musical-typing.ts` the listeners). Keys are physical
positions (`KeyboardEvent.code`), so the map is the same on every keyboard layout. The
keyboard strip labels each key with what your keyboard layout types there. The keys around the
notes follow Logic's layout (#146).

| Keys | Do |
|---|---|
| `A S D F G H J K L ;` | white keys, from C of the typing octave to the E above (the Piano typing layout) |
| `W E` · `T Y U` · `O P` | black keys (Piano) |
| `Z` / `X` | octave down / up: −1 to 8, default 4, where `A` is C4 = MIDI 60. The strip's −/+ buttons do the same. The octave is saved (`qwertyOctave` in `settings.json`) |
| `C` / `V` | typing velocity down / up the ladder 20, 40, 60, 80, 100, 127; default 100. The strip shows it beside the octave. Saved (`typingVelocity`) |
| `1` / `2` | held: bend fully down / up. Let go, the bend springs back to centre; with both held, the last pressed bends |
| `3` … `8` | the mod wheel at 0, 0.2, 0.4, 0.6, 0.8 or 1. It stays there |
| Shift + `1` … `8` | the chord pads (below) |
| `Tab` | held: the sustain pedal. Shift+`Tab` too |
| Option+`Tab` / Option+Shift+`Tab` | focus to the next / previous control, in the order Tab used to take, wrapping at either end |
| `\` | Hold on / off (below) |
| `` ` `` | one tap of tap tempo, as the Clock pill's Tap (nothing under MIDI clock) |

- **Typing layouts** (#166): Settings → Typing layout picks Piano (the default, above),
  Wicki-Hayden or Fourths, saved as `typingLayout` in `settings.json`. The two grids play on the
  A row (`A` to `'`) and the Q row above it (`Q` to `]`), and `A` plays C of the typing octave
  in all three. Wicki-Hayden steps a whole tone along a row, and `Q` is a fourth above `A`, `W`
  a fifth. Fourths steps a semitone along a row, the Q row a fourth above the A row; where two
  keys play one note, the strip labels only the A-row key. The strip's labels and range bar
  follow the pick. A key whose note would pass MIDI 127 plays nothing.
- **Velocity.** Typed notes and chord pads play at the typing velocity. MIDI notes play at
  their own, through the velocity curve (Web MIDI, below); mouse notes at the press height.
- **Bend and mod keys** move the one bend and mod value a MIDI wheel also moves: the last mover
  wins. The stuck-note releases below centre a bend these keys put on; the mod wheel stays.
- **Chord pads** (#164): Shift + `1` … `8` plays the Chord pill's voicing on that degree of the
  Scale pill's scale; `8` is the octave above `1`. The root is in the
  typing octave, and the scale is C major while the Scale pill is chromatic. A pad skips the
  chord stage (no chord of chords) and scale lock, but transpose, the arp and voice mode still
  apply; in mono and legato it plays its lowest note alone. With the Chord pill on none, a pad
  plays the degree's note alone. The key-up releases what the press started, Shift let go first
  or not. A transpose that is not whole octaves takes a pad out of the key (a played key is
  snapped back in, a pad is not). Pad notes light the strip from main's voices, so with SC off
  they don't light (`rack.ts` `padOn`, `engines/perform/pipeline.ts` `padNotes`).
- **Hold** (#165): with Hold on, a playing key or a chord pad stays on after its key-up until
  that same key is pressed again (another key at the same pitch never ends it). The tag on the
  strip's Octave line shows it and is a button too; kept notes show in their own colour. The
  notes stay the `typing` source's, so the pedal, the arp and voice mode treat them as keys
  still down. Hold off ends them. ⌘, a blur and a hidden page end them and leave Hold on;
  the Panic button and SC stopping release them. Hold never keeps a mouse note. Known limits:
  a pad kept by Hold doesn't show the hold colour, and an MCP `sc_stop_all`, a Panic from the
  iPad or a CmdPeriod from eval'd code doesn't clear what Hold keeps: each kept key then takes
  one silent press, and in a mono or legato voice mode a kept note can sound again when a
  later key is released, until Hold goes off. ("Latch"
  is the arp's.)
- **Sustain.** `Tab` held outside a text field is the `typing` source's pedal (#162), a MIDI
  pedal (CC64) the `midi` one. Each source has its own
  pedal, and a released note keeps sounding while any pedal is down, so a MIDI pedal-up never
  lifts a pedal the MCP put down (`engines/voice-manager.ts`). Every MIDI input works the one
  `midi` pedal, down while any played input holds its pedal down (`input/web-midi.ts`). A WS
  `sustain` command that names no source works the `mcp` pedal (`main/control-server.ts`);
  any other `sustain` without a source works the default pedal. A source let go
  (`releaseSource`) lifts the pedals of the same name, and Panic lifts every pedal (see Engines,
  Voices). MIDI notes play on per-input sources (`midi:1`…), so the shared `midi` pedal comes
  up only through Web MIDI's own tracking (an unplug, CC121, a blur) or Panic.
- **Stuck-note safety.** Key auto-repeat is ignored. Every typing note is released when ⌘
  goes down (macOS drops the keyups of keys let go while ⌘ is held), when the window loses
  focus and when the page is hidden, and `Tab`'s pedal comes up with them. A keyup is always
  honoured, wherever focus is.
- **Where keys type instead of play:** text fields (the Code drawer's editor, the preset
  name field, the fixed velocity field) and anything inside `[data-typing-zone]`. A select, the
  fader and buttons keep playing. A focused select gets neither a playing key nor a type-ahead
  letter, which would load a preset. In a text field `Tab` is the field's own; Option+`Tab`
  moves focus out of it (`lib/focus-order.ts`).
- **The Code drawer never takes focus.** Opening it leaves the keys playing until you click
  into its editor. In the editor, ⌘↩ (or Ctrl+↩) runs the code, and Esc leaves the editor:
  the drawer stays open and the keys play again. A second Esc closes the drawer. Esc closes
  one layer at a time, the most recently opened first: a preset replace or delete confirm,
  the settings popover, the drawer.
- **The keyboard strip**, C2–C7, lights the notes from every source (held notes filled,
  pedal-sustained ones outlined, Hold's in their own colour), shows arrows for lit notes past
  either end, and shows the MIDI input and the velocity curve. It is one row: the octave, the
  velocity and the Hold tag share its first column.
- **The strip's keys play with the mouse** (#167, `input/mouse-keys.ts`): a press on a key
  plays it as a live note on its own `mouse` source, and how low on the key it lands is the
  velocity, 127 at the bottom to 20 at the top. A drag onto another key is a glissando: the new
  note starts before the old one ends, so mono and legato slide with the glide. A drag off the
  keys ends the note, and the release ends it wherever it lands, as do a blur and a hidden page.
  A press never takes focus. Mouse and pen play; touch does not.
- **The performance strip** sits over the keyboard strip (#60): one row of pills that read the
  active engine's performance block (Voice, Scale, Chord, Arp), the transpose and the clock.
  A pill opens its controls in a panel above the row, one panel at a time; Esc or a click
  outside closes it. The Arp pill is split: its label turns the arp on and off and its Latch tag
  toggles latch in one click, while the value opens the panel. Its dots light one per arp step
  that starts a note (a rest or a tie in the arp pattern moves none), and the Clock pill's dot
  flashes on each beat (frozen, in amber, when MIDI clock is lost).
  Nothing on it takes letters, so the keys keep playing with a panel open. Every change goes
  through main, like `synth_perform` and `synth_clock`, so the strip and the MCP mirror each other.
- **The mixer view** (#96) swaps in for the engine panel from the **Mixer** item at the foot of the rail (the
  rail shows no current engine while it is open; a rail click brings the panel back). Its Mix
  tab is one row per engine in rail order: the four insert slot chips, the Reverb and Delay
  sends, Pan, a level fader with its own stereo meter under it (post-fader, from the strip's
  `SendPeakRMS`, folded into the master's 20 Hz frames) and M/S, then the Reverb and Delay
  return rows (metered the same way) and the Master row (EQ and compressor), which never
  scroll away. A chip opens the slot's editor under the row:
  its effect, On/Bypassed, Delta, Earlier/Later (a reorder, no node rebuilt), Clear and its
  knobs, Esc closes it. Every effect's last knob is **Mix** (#174), dry to wet: 100 % by default,
  50 % on the Chorus and the Phaser as before. **Delta** (#174) plays only what the effect adds or
  takes away (its wet minus its dry, whatever its Mix; silence when bypassed), for one insert at
  a time. It is a listening aid: never stored, never marks a preset dirty, and it ends when that
  insert is cleared, replaced, moved or bypassed, when its engine loads a preset, on Stop all and
  when the editor closes. It needs SC running and is on the Mac only (an iPad never sets it).
  The first ten effects are Drive, EQ, Compressor, Chorus, Bitcrusher, Phaser, Auto-filter,
  Tape, Gate and the Waveshaper (#140): drive and a bias into one of five curves (fold, rectify,
  tube, Chebyshev, hard clip), DC removed, then a tone low-pass. Its Curve is a pick, not a
  knob: a select in the editor, never a modulation target or a MIDI-learned knob (an LFO on its
  Bias is what animates a fold). It is not oversampled, so a hard drive into the fold aliases.
  The second insert pack (#173) adds six:
  - **Resonator** (#175): four tuned combs on a fixed Root in Hz (it does not follow the played
    note), a Decay, and a pick of Ratios (Harmonic, Octaves, Fifths, Minor, Major). A tone on a
    resonance is lifted a lot at a long decay: Output and the master limiter hold it.
  - **Width** (#176): Width scales the side signal from 0 (mono) to 200 %; Mono below makes the
    channels equal under a corner (at 20 Hz nothing is; the slope below it is a gentle 6 dB an
    octave); Haas delays the right up to 25 ms so a centred sound gets a side; Output is the
    trim. Neutral at its defaults.
  - **Transient shaper** (#177): Attack is the gain while a note starts and Sustain the gain
    after, each ±18 dB; Detect is how long a start counts as one; Output is the trim. It reads the strip, not a
    voice, and has no lookahead: a sound that starts at full level passes its first millisecond
    unshaped.
  - **Lo-fi bed** (#178): Crackle (impulses a second), a band of Hiss (level and tone) and a slow
    Sag of the level (depth and rate); each part is off with its amount at 0. The bed sounds with no note playing, so on
    that engine it shows on the strip meter and reaches the sends; mute silences it.
  - **Envelope filter** (#179): a resonant low-pass that opens with the level of the insert's
    own input, from Cutoff at rest up Depth octaves, by Sensitivity, Attack and Release, with
    a Resonance.
  - **Two-band dynamics** (#180): a Crossover and a compressor on each band (a threshold and a
    ratio each, one Attack and Release, a Makeup), each keyed by its own band, so a loud bass
    note never ducks the highs. Run it at Mix 100 %: the split turns the phase at the crossover,
    and blended with the dry the two cancel there.
  - **Rotary speaker** (#195): mono in, two microphones out. A horn above 800 Hz (a Doppler
    delay and a level swing) and a drum below (a level swing, a little slower). Speed runs from
    Slow (0) to Fast (1), each with its own rate, and the rotor takes about a second to get
    there: a speed change glides. Speed is a knob, so a controller or a macro can move it.
  The returns and master pack (#182) adds, on the Mix tab:
  - **Limiter light and clip finder** (#183): a *Limit* light on the Master row, lit while the
    master's limiter is holding the mix down, and a dot on each strip row that was among the
    loudest right then. The marking is approximate and says so: the strips are read before the
    master's EQ, compressor and volume, the returns are never marked, and a strip's meter falls
    over a few seconds.
  - **Loudness** (#184): on the Master row, the mix after the limiter in LUFS: **M**, the last
    400 ms, over **S**, the last 3 s (K-weighted, ungated; a 1 kHz reference tone reads within
    0.1 dB). A dash while nothing plays. There is no integrated figure. The Mac's window only.
  - **Freeze** and **Brake** on the delay's row (#185, #186). Freeze holds the loop as it is:
    nothing new goes in, it does not decay, and it keeps its time while the tempo or the
    division moves (they land when it is let go). It is stored with the mix; after a Stop all or
    a restart a frozen delay is empty until it is let go and fed again. Brake is a hold: while
    it is down the echo slows to a stop and fades, and it comes back when you let go. It is
    never stored, and it does nothing while the delay is frozen.
  - **Duck** on the reverb's row (#187): how far the reverb gets out of the way of the dry
    sound, up to 24 dB under a loud note; it swells back in the gap after. It follows every
    engine's sound before its fader, so a muted engine that plays still ducks the reverb.
  - **Width** and **Mono** on the Master row (#188). Width scales the side of the mix from 0
    (mono) to 200 %, before the limiter; it is stored and is in every recording. Mono is a
    check, not a setting: hear the mix in mono. It is never saved, it is off after a restart,
    and a recording or capture starting switches it off (the button is marked and its title
    says why, and the post window has the line). The Mac's only.
  - **The drive return** (#189): a third return beside the reverb and the delay, a saturated,
    compressed copy of what the strips send it, with its own row (Drive, level and meter). Every
    strip has a third send, **Drive**, which travels with the engine's preset like the other
    two (a preset saved before it loads with the send at 0).
  The **Buses** tab (#190) holds the insert chains that are not an engine's: four slots each
  for the reverb, the delay and the drive return (the chain runs on what the strips sent that
  return, before it: an EQ there shapes what goes into the reverb) and for the master (on the
  whole mix, before the master section, so it is in every recording). They are the mix's,
  never a preset's, and their knobs are modulation and MIDI learn targets like any insert's.
  On a mono output the master has no chain.
  The Modulation tab is one row per source (the four LFOs, the follower, the macro
  knobs) with its assignments beside it, each with its depth knob and polarity, and an
  *Assign to…* pick that adds one onto any strip control, continuous engine param or filled
  slot's param (one per target). The eight macro knobs sit in a bank along the bottom of both
  tabs. Every change goes through main (`sc:mix`, `sc:mod`), like `synth_mix` and `synth_mod`,
  so the view and the MCP mirror each other; a knob held or in flight shows what the hand did
  until main's answer lands. The engine panel keeps a one-line **effects row** beside the mod
  wheel: the four chips (a chip opens the slot's editor as a popover, without taking focus),
  the sends as text, and a Mixer button. Nothing in the view takes letters, so the keys keep
  playing with it open.

### Web MIDI

A MIDI controller plays the same engine through the same command channel
(`input/web-midi.ts`, `input/midi-parse.ts`). By default every connected input plays, on
every channel. The MIDI indicator on the strip picks one input instead, saved as `midiInput`
in `settings.json`. Inputs can be plugged in and out while the app runs.

- Note-on with velocity, note-off (and note-on at velocity 0), CC64 sustain, CC66 sostenuto
  and CC67 soft (each ≥ 64 is down), pitch bend and the CC1 mod wheel.
- CC120, CC123 and CC124–127 release that input's notes only, never the MCP's. CC121 resets
  that input's controllers: pedals up, bend centred, mod wheel at 0.
- Unplugging an input, or picking another one, releases its notes, lifts its pedals and
  centres its bend. A window blur or a hidden page does the same for every input.
- **The velocity curve** (#168), the pick beside the MIDI input: Linear (the default), Soft
  (light touches play louder), Hard (a harder strike is needed) or Fixed, where every note plays
  at the velocity in the field beside it (1–127). It shapes notes of a MIDI input only, before
  the arp, so a MIDI key's arp steps play the shaped velocity; typing, the mouse, the MCP and
  phrases play what they send. One global setting, kept with the hardware setup in the mix's
  `velocity` part (`engines/mix/velocity-curve.ts`). It is set from the window only: a WS
  request for it is refused, as MIDI learn is.
- **Sostenuto** (CC66, #169) holds the notes sounding as it goes down, ones the sustain pedal
  is keeping included, until it comes up. A note pressed after it releases as usual.
- **The soft pedal** (CC67, #169): a note started while it is down plays at its velocity times
  the soft depth, after the curve. Settings → Soft pedal picks the depth, 10 % to 100 %,
  default 60 %, kept beside the curve. It changes nothing already sounding.
- Each pedal is per source like the sustain pedal, and every input works the one `midi`
  sostenuto and soft pedal. Unlike sustain, which holds every source's notes, sostenuto and
  soft reach only the notes of their own source (the `midi` ones reach every input's).
- **The stepped wheel** is a switch in the Scale panel (The performance layer, below).
- **MIDI learn** (#93): right-click any knob, mixer fader or macro knob → *Learn MIDI*, then
  move a controller: the next CC on any channel binds that knob (a badge shows its number; *Unlearn* from the same menu;
  Escape stops a knob waiting). Mappings are keyed on (channel, controller), one per knob,
  and belong to the hardware setup, not to a preset. Pickup: a learned controller never jumps
  the knob — it takes over once it reaches or crosses the knob's value, and again after the
  knob was moved by anything else. The mod wheel (CC1), the pedals (CC64, CC66, CC67) and the
  channel-mode messages can't be learned. A learned controller on a modulated param moves the modulation's
  base, like the knob would. Mappings are saved with the mix in `state.json` (#94), never in
  a preset. A saved mapping on CC66 or CC67, from before they were pedals, is dropped when the
  app loads it, with one notice in the post log.
- **No SysEx, ever.** Electron grants the app's own page `midi` and no other permission, never
  `midiSysex` (`packages/app/src/main/permissions.ts`). Main starts Chromium with
  `--disable-features=BlockMidiByDefault`. With that feature on (it is in Electron 44), every
  `requestMIDIAccess` call, `{ sysex: false }` included, reaches the permission handler as
  `midiSysex`, so MIDI could only be granted together with SysEx.

### The Xone:K2

An Allen & Heath Xone:K2 plugged in over USB is taken as the window's controller: no setup, no
MIDI learn. Its switches are never notes, its endless encoders move values from where they are,
and its buttons light to show the mix and the sequencer. Settings → **Xone:K2 layout** switches
this off (it is on by default); with it off, a K2 is a MIDI input like any other and its pots and
faders can be MIDI-learned.

A K2 starts in **Engine mode**: its encoders and pots are the knobs of the engine on screen
(below). Hold Shift, the bottom right button (EXIT SETUP on the unit), and tap Layer, the bottom
left one, for the next mode: Engine, then Perform, then Mixer. Shift has to go down first: Layer
on its own is Play / Stop.

In **Mixer mode** the four columns are four channel strips, a **page** of the engines in rail order: page 1 is
engines 1–4, page 2 is 5–8, page 3 is 9–11 with the master on the fourth column. The mixer marks
the four strips of the page with a line at the row's edge, and the MIDI indicator's tooltip names
the page.

| Control | Does | LED |
| --- | --- | --- |
| Top encoder | The strip's pan, a twentieth a click; its push centres it | Green on the encoder of the page's number (1, 2 or 3) |
| Pots, rows 1 and 2 | The eight macro knobs (1–4, then 5–8), whatever the page | |
| Pots, row 3 | The strip's reverb send | |
| Button under row 1 | Makes the strip's engine the active one | Green on the active engine |
| Button under row 2 | Solo | Amber when soloed |
| Button under row 3 | Mute | Red when muted |
| Fader | The strip's level, −90 to +6 dB; on the master column, the volume | |
| Matrix (A–P) | The sixteen patterns: a press queues one while playing and chooses it while stopped; the queued one again cancels | Green playing, amber queued, red has steps |
| Shift (bottom right) + matrix | The tracks' mutes, one pad an engine in rail order (steps only, as the Sequencer's) | A track green, red when muted |
| Shift + Layer | The next **mode**: Engine, Perform, Mixer (below) | Shift shows the mode: amber, red, green |
| Shift + pot row 3, Shift + top encoder | The strip's delay send; its drive send (the push sets it to zero) | |
| Layer (bottom left) | Play / Stop | Green playing, amber during the count-in |
| Left bottom encoder | The page; its push goes back to page 1 | |
| Right bottom encoder | The tempo, one BPM a click (internal clock only); its push is tap tempo | |

The table above is the **Mixer mode**. Shift + Layer steps to the next of the three modes; it
never starts or stops the transport. The faders, Layer, the right bottom encoder
and Shift + matrix do the same in all three, and the buttons keep their strip jobs in Mixer and
Engine.

**Engine mode** (Shift amber), the one a K2 starts in, puts the active engine's own params on the K2, in the order the
panel shows them, sixteen a page: the four top encoders are the first four, the twelve pots the
rest, row by row. The panel marks those sixteen with a line over each (in the Knobs, Sliders and
K2 grid views; the Performance view shows no params to mark), and the MIDI indicator's tooltip names the
param page. The **K2 grid** engine view (Settings, Engine view) draws the panel as the K2 itself: the
engine's params four wide, sixteen a page, the encoders' row on top and the three rows of pots under
it, so a knob on screen sits where its K2 knob is (top left on screen, top left encoder); a slot past
the engine's last param is an empty cell that keeps its place. The grid shows the page the K2 holds;
with no K2 (or the K2 in another mode) a pager in the panel turns it. The left bottom encoder turns the param page (its push: the first). An encoder moves
a knob a hundredth of its travel a click and a pick, switch or whole number one step; its push
sets the param to its default; its LED shows the param page. A pot takes its param by pickup,
along the param's own curve. Pick another engine and the K2 holds that engine's params.

**Perform mode** (Shift red) makes the matrix play, as a source of its own (`k2`): Hold never
keeps its notes (a sustain pedal held on any input does, as for every note), and Shift + Layer or
unplugging the K2 ends them.

| Control | Does in Perform mode | LED |
| --- | --- | --- |
| Matrix | With the Drum in Kit, sixteen keys from C2, lowest at the bottom left; with a sliced Sampler, its slices; else the two lower rows are eight notes of the scale from the typing octave (C major while scale lock is off) and the two upper rows the eight chord pads | Red a note, amber a chord pad, green while held |
| Top encoders | Transpose (push: zero) · the arp's division (push: arp on/off) · the arp's mode (push: latch) · the chord shape (push: none) | Amber transposed · green arp on · amber latch · green a chord |
| Pots, row 1 | Glide · the arp's gate · the arp's swing · the pads' velocity (they have no touch of their own; 100 until moved) | |
| Pots, rows 2 and 3 | The eight macro knobs | |
| Buttons, row 1 | Arp on/off · latch · Hold · the metronome | Green · amber · green · green |
| Buttons, row 2 | Record · Keep · the voice mode (poly, mono, legato) · scale lock (off is chromatic; on is the scale it last left, major the first time) | Red armed · amber · amber mono, green legato · green locked |
| Buttons, row 3 | The arp's octaves, 1 to 4 | Green on the one set |
| Left bottom encoder | The typing octave, the pads' too | |

- **Pickup.** A pot or fader never jumps its knob. It takes over once it reaches or crosses the
  knob's value, and again after anything else moved the knob or the page turned under it. So after
  a page turn, move the fader through the strip's level to take it. A value the K2 wrote counts as
  its own for one second only (`K2_ECHO_TTL_MS`), so a value another hand later sets back to one the
  K2 wrote earlier is not mistaken for the K2's, and the pot picks it up again.
- **What you are turning lights up.** While a K2 encoder, pot or fader is turned, the control it
  holds on the screen is outlined (the param in Engine mode, the strip's knob or fader, the macro
  or the master volume elsewhere), and the outline goes about a second after the last move. It is
  dashed amber while a pot or fader is still waiting to catch the value (the control is the right
  one, it has not taken it yet), solid blue once it has. Only a control that is on the screen can
  light: in Mixer mode open the Mixer to see it. Perform mode's own settings (glide, the arp, tempo)
  do not light, and the control surface never does.
- The master column's buttons are the metronome (green when on), record (red when armed) and Keep
  (amber when there is something to keep), and its encoder is the metronome's level, a dB a click.
  Its pot does nothing. Play needs SuperCollider running, as
  the transport pill does.
- **The K2 must have latching layers off**, the state it ships in. To check: hold the top left
  encoder while plugging the USB cable in, turn it one click so switch B is lit, press it, and
  turn until only the first indicator is lit; press to store, then press the amber switch to leave.
  With layers on, the K2 sends other notes for its second and third layer and those do nothing.
- **Its MIDI channel does not matter.** A K2 ships on channel 15. The layout follows whatever
  channel the K2 sends on and remembers it, so the LEDs are right from the first touch after a
  channel change.
- The K2 is found by its port name (`XONE:K2`): its input for the controls, its output for the
  LEDs. An LED is a plain note on sent to the K2 at once; no SysEx is involved, and MIDI clock
  out is a separate path that can go to any output, the K2 included.
- While the layout is on, the K2's input plays no notes and binds no MIDI learn, even if it is the
  input chosen in the MIDI indicator. Only Perform mode's matrix sounds, as the layout's own notes. Everything the K2 changes goes through main like the
  window's own controls, so the mixer, a control surface and the MCP all see it.
- The setting is the hardware setup's: `xoneK2` in `settings.json` (`{ on, channel }`), never a
  preset's. The code is `input/xone-k2.ts` (what the K2 sends, which note lights which LED),
  `input/k2-layout.ts` (the layout) and `input/k2-controller.ts` (the ports).

### Audio output

Settings (the sliders button in the header) has two audio settings: **Boot SuperCollider on
launch** and **Output**, where SC plays (#65). Both are saved in `settings.json` (`autoBoot`,
`audioOutput`). Under them are **Typing layout** and **Soft pedal** (Musical typing and Web MIDI, above).

- **System default** (the setting's `null`, and the default) plays on whatever macOS outputs
  to, and follows it live: while SC runs, main lists the outputs every 3 s (`system_profiler`;
  the window can't see device changes without a media permission). When the macOS default
  changes and still holds 2 s later, SC reboots onto it. Held notes are cut; engine state and
  the performance block carry over. The option names the current default, e.g. "System default
  (MacBook Pro Speakers)".
- **A pinned output** is any device in the list. Picking one saves it and reboots SC onto it
  if SC is running. A pinned output that isn't connected stays in the list as "Saved: <name>
  (not connected)". The list is read again each time Settings opens. The select lets go of
  focus after a pick, so the next keys play notes.
- **Bluetooth headsets** are marked "(Bluetooth)". macOS lists a headset as two devices of
  one name (its microphone and its speakers), so SC can use a pinned headset only while it is
  the macOS output (System Settings → Sound → Output). Otherwise its notice says "<name> must be
  the macOS output to use it". SC never opens a headset's microphone, which would drop it to
  24 kHz call quality: scsynth's input side is always a zero-input device.
- The MCP's headless SC always plays on the system default and never follows a change.

When the output is a problem, a notice hangs under the session pill. It never takes focus,
and each button lets go of focus once clicked:

| Notice | When | Buttons |
|---|---|---|
| "<name> isn't connected" | Boot (or auto-boot) on a pinned output that isn't there. SC stays off, and auto-boot waits on the notice | **Use <default> this time** boots on the system default for this session only, the pin stays saved. **Change device…** opens Settings; picking an output there boots on it |
| "<name> must be the macOS output to use it" | the same, for a Bluetooth headset macOS isn't routing to | the same |
| "<name> disconnected" | a pinned output went away (or stopped running) mid-session. SC is stopped, with no switch to another device | **Reboot** boots on the pin again, which may raise "isn't connected" |
| "Audio output disconnected" | in System default mode, the output stalled again soon after one follow-reboot | **Reboot** |
| "Couldn't start <name>" | scsynth found the device but could not start it, every try | **Reboot** |
| "Audio input may use the microphone" | SC plays, but found no safe zero-input device for its input side | **Dismiss** |

### The iPad as a control surface

An iPad on a USB cable can show the instrument and control its parameters by touch (#98). The
Mac keeps making all the sound; the iPad plays no notes and runs no code.

1. Plug the iPad into the Mac with the app open. The header asks **iPad connected. Use it to
   control the instrument?** Click **Yes**. Tick **Always for this iPad** to skip the question
   from then on. The notice never takes focus: typing still plays.
2. The cable's network link takes about 20 seconds to come up ("Getting the link ready…").
   Then the notice shows the address, `http://<this Mac>.local:47111/`. Open it in Safari on
   the iPad and bookmark it; from then on, open the bookmark.
3. The first time, the iPad and the Mac show the same four digits. Click **They match** on
   the Mac. That browser is remembered (Settings → iPads lists and forgets them).
4. Unplugging the iPad turns the surface off. Nothing listens while it is off.

On the iPad: every engine's knobs, the engine macros, the mixer and its effects, the
modulation tab, the performance strip, the roll bar (Mutate, Randomize, Back, under the Mac's locks), presets (load, Init, Save; Save asks before it
overwrites) and engine switching, Stop all and the master level. Drag a knob or fader up and
down (320 px for the full range), slide the finger sideways off it for fine steps, double-tap
to reset. A control under your finger ignores changes from the Mac or the MCP until you let
go; then the last move from anywhere stands.

The sequencer's transport sits in a row above the performance strip (#138): **Play** and
**Stop** (a count-in pulses on Play), a **Pattern** pill that opens the bank's sixteen slots
(the live one filled, the queued one dashed, empty ones dimmer; tap a slot to queue it for the
bar line while it plays, or to choose it while stopped; tap the queued one again to cancel) and a
**Track mutes** pill with the eleven tracks (steps only: live keys, the arp and the mixer's mutes
are not touched; none is saved). Steps, the chain, record, Keep, the metronome and the pattern
sets stay on the Mac, and the iPad is never told them. Play needs SuperCollider running.

Not on the iPad: notes and the keyboard strip, Boot/Quit SC, the Code drawer, Settings,
loading samples, cutting or moving the Sampler's slices (they show, and stay put), deleting
presets, MIDI learn and the velocity curve, the output display. SuperCollider is booted on
the Mac; while it is off the iPad says so.

The page says where it stands, full screen, until the Mac is there: *Looking for the Mac*
(cable out, or the link still coming up), *Answer on the Mac* (the pairing code), *The Mac app
is closed*. It connects again by itself.

Code: `packages/app/src/main/surface/` (the cable watch, the switch, the server, the
remembered iPads), `packages/app/src/shared/surface-policy.ts` (what a surface may call and
hear), `packages/app/src/renderer/src/surface/` and `surface.html` (the page). Security notes
below say what is and isn't protected.

### The performance layer

Every live note, a typed key, a mouse press on the strip, a MIDI note or an MCP `synth_note`, passes the note pipeline on
its way to the active engine's voices: transpose → scale lock → chord mode → arp → voice mode
and glide (`rack.ts` `noteOn`; the pure stages are in `packages/sc-core/src/engines/perform/`,
the arp and the clock at run time in `packages/sc-core/src/perform/`). A phrase
(`synth_play_notes`) plays as written and passes none of it. A chord pad passes transpose, the
arp and voice mode, never scale lock or chord mode (Musical typing). Everything but transpose and the
clock belongs to the active engine's preset, its performance block (see Engines). The
performance strip and `synth_perform` change it, and the clock pill and `synth_clock` change the
clock.

| Stage | Does |
|---|---|
| Transpose | shifts every live note by whole semitones, ±24, in every engine. Global (`state.json`), never in a preset; the typing octave is a separate, typing-only offset (`engines/perform/pipeline.ts`) |
| Scale lock | a root (C–B) and a scale: major, natural, harmonic and melodic minor, dorian, phrygian, lydian, mixolydian, locrian, major and minor pentatonic, blues, whole tone, diminished, or a user scale of twelve toggles; chromatic is scale lock off. Every scale is a 12-bit mask from the root underneath. An out-of-scale note snaps **down** to the nearest scale note (`engines/perform/scale.ts`) |
| Chord mode | one key sounds a voicing: none, octave, fifth, triad, seventh, ninth, sus2, sus4, add9, stacked fourths, or a user shape of up to six offsets (±24; the pressed note sounds only if 0 is one of them). With a scale set, shapes count scale degrees (a triad on D in C major is D F A, on B it is diminished); under chromatic they are fixed semitones. Spread (0–3) lifts every other note (the 2nd, 4th…) that many octaves. Every chord note takes the key's velocity, the chord spawns lowest note first, and one key-up releases all of it. Poly only: in mono and legato the key plays alone (`engines/perform/chord.ts`) |
| Arp | turns the held keys into steps on the clock (below) |
| Voice mode, glide | poly, mono or legato, and a glide time of 0–2 s (below) |

A key the pipeline moves outside MIDI 0–127 sounds nothing, and a chord note out there is
dropped.

- **Voice modes** (`engines/voice-manager.ts`). Poly is a voice per note up to the engine's
  cap (see Engines, Voices). Mono and legato play one voice per engine, last-note priority over
  the keys held on every source at once: releasing the sounding key returns to the last key
  still held. Mono restarts the envelope on every pitch change, returns included. Legato retunes
  the sounding voice and restarts only from silence. The sustain pedal keeps the voice after its
  key is released, but a pedalled key is never returned to. Changing the mode releases the
  engine's keyed voices.
- **Glide** is constant time, linear in semitones, and bend is never lagged (`GLIDE_LAG` in
  `engines/synthdefs.ts`). In poly each new voice glides from the engine's last note; in legato
  the sounding voice glides to the new one. Every engine glides, the physical models included.
- **Stepped wheel** (#170, `engines/perform/wheel-steps.ts`). The Scale panel's Stepped wheel
  switch, off by default and in the performance block (`stepWheel`), works only under a scale
  (it is disabled under chromatic). With it on, the bend wheel moves each sounding note by whole
  degrees of the scale, each note to its own, so a bent C major triad sounds D minor: under a
  quarter of the wheel either way is no step, then one degree, and from three quarters two.
  The rack sends each gated voice its own `bend`, which can pass ±1 to reach a wide step; no
  SynthDef changed. Known limits: a release tail keeps the bend it had; with glide on, a legato
  retune's bend jumps at once while the pitch glides, so the pitch is off during the glide; the
  two thresholds have no hysteresis, so a wheel resting on one can flutter.
- **Arp** (`perform/arp.ts`; the step generator is `engines/perform/arp.ts`). One arp steps
  over the held set: the keys every source holds, after chord expansion, in press order. Modes:
  `up`, `down`, `upDown` and `downUp` (the turnaround notes don't repeat), `asPlayed`, `random`
  (any held note each step) and `chord` (every held note each step). Octaves 1–4 shift the whole
  set up an octave per pass; notes above MIDI 127 are dropped. The rate is one of 18 divisions,
  1/1 to 1/32, each straight, triplet (`t`) or dotted (`d`). Gate is 5–100 % of a step, never
  more, and swing (50–75 %) delays every second step. Each step plays at the velocity of the key
  it came from (an accent in the arp pattern lifts it). Steps are voices of their own source,
  `arp`, so a key-up never cuts a sounding step: it ends by its gate. Mono restarts a voice per
  step (a chord step sounds its top note); legato retunes one voice per step with glide and
  ignores the gate. An engine switch keeps the set: the arp plays the new engine from its next
  step, and the old engine's step ends by its gate.
- **Arp pattern** (#135; `engines/perform/arp-pattern.ts`). A row of 1–16 cells that cycles
  under the arp's steps. A cell **plays**, **rests** (a silent step) or **ties** (it starts no
  note: the one the step before started sounds on through it and ends by the tied step's gate),
  and can carry an **accent**, which lifts the velocity of what its step starts by 24, to 127 at
  most. The row only decides what sounds: the arp's note index moves on at every step, so a rest
  or a tie uses up the note it replaces. Step n since the arp started plays cell n mod the row's
  length; the count restarts with the held set (the first note after silence, a latched set
  replaced), so the row is not locked to the bar or to the sequencer's transport. A tie with no
  note before it on the engine it plays (the first step of a run or of a set that replaced a
  latched one, after a rest, after an engine switch) is a rest. Swapping keys between steps
  never cuts a tied note short: it keeps the length the row gives it. A tie across the end of the row holds the last cell's note into the first. In
  legato a tie does not retune and a rest ends the line. A tied note is let go wherever the arp
  lets its steps go (the set emptied, the arp off, Panic, MIDI Stop, an engine switch) and at
  the next step when the row was edited from under it. The row is part of the arp's settings,
  so it is in the preset's performance block; with no row every step plays. In the Arp panel:
  sixteen slots, each an accent mark over a cell; a click on a cell moves it play → rest → tie,
  a click on its mark accents it, Length (1–16, ÷2, ×2) shortens or lengthens the row, and Reset
  removes it. A shortened row gets its cut cells back when lengthened again in the same window.
  On the iPad the slots wrap into two rows of eight.
- **Latch.** With latch on, letting go of every key keeps the set stepping. A new key replaces
  the set when no key is held and joins it when one is. The sustain pedal never keeps a key in
  the set; it sustains each step's note-off instead. A latched set survives a window blur, a
  hidden page and a MIDI unplug. Latch off releases the keys no longer held at once; turning the
  arp off, `allNotesOff`, Panic and a renderer crash clear the set and stop the arp.
- **Clock** (`perform/clock.ts`, `engines/perform/tempo.ts`, `engines/perform/follower.ts`). The
  one tempo the arp steps on, global and saved in `state.json`. **Internal**: 20–300 BPM at
  0.1, and Tap (the average of the last 4 taps; a 2 s pause starts over). The internal clock
  always runs: the first note after silence starts a step at once and puts beat 0 there, and
  later keys join on that grid. **MIDI in** follows a MIDI clock master: timing clock (F8, 24 a
  beat), Start (FA), Continue (FB) and Stop (FC); Song Position (F2) is ignored
  (`input/midi-clock.ts`). It listens on the input the strip's MIDI indicator picked, or, with
  none picked, the first input that ticks, until that one is lost. The Clock pill's tag reads
  MIDI waiting until ticks arrive, then MIDI locked, and the tempo is the master's. Start and Continue put beat 0 at their first tick, and new notes start on the
  next step of the master's grid. Stop pauses the arp until Start or Continue. No tick for
  max(100 ms, 2.5 ticks) is a lost clock: it holds the last tempo and keeps running, the tag reads
  MIDI lost and the beat dot freezes in amber, and it locks again when ticks come back. It never falls
  back to internal by itself. The source is never picked automatically: a controller that sends
  clock can't take over the tempo. Headless, the MCP has the internal clock only.

#### MIDI clock from Logic Pro over IAC

1. Audio MIDI Setup → Window → Show MIDI Studio → IAC Driver: tick "Device is online" (one bus
   is enough).
2. Logic Pro → Project Settings → Synchronization → MIDI: turn on Clock for that IAC bus.
3. In the app, open the Clock pill and pick **MIDI in**; pick the IAC bus in the strip's MIDI
   indicator if other inputs send clock too. The tag reads MIDI waiting.
4. Play in Logic: the tag follows Logic's tempo and the arp steps on Logic's grid; Stop pauses
   the arp.

The page follows the ticks itself, where CoreMIDI's timestamps are: a least-squares fit of tick
time over the last 24 ticks (`FIT_WINDOW`), sent to main as tempo, phase and transport at most
about ten times a second (`CLOCK_SEND_INTERVAL_MS`), never tick by tick. Main maps the page's
time onto its own with a clock-offset handshake each time the source becomes MIDI. The fit
window and the loss timeout are provisional until the Logic-over-IAC probe (#59) tunes them;
`scripts/midi-clock-probe.mjs` logs what a master puts on the wire against a running, built app
(see the `run-app` skill).

#### MIDI clock out

The internal clock can drive another device: **Settings → MIDI clock out** picks one Web MIDI
output (Off by default: nothing is sent). While the clock source is **Internal** and an output is
chosen, the app sends 24 timing clocks (F8) to the quarter note, Start (FA) and Stop (FC) to it;
never Continue or Song Position. Start goes out on a whole beat of the clock's grid, with the first
pulse at the same time, so the device's beat is the app's; the first note after silence moves beat
0 on the internal clock, and a new Start follows it. A tempo change keeps the pulse phase: pulses
already queued stay and the later ones follow the new tempo. Stop goes out when the source leaves
Internal, the output is changed or Off is picked, and after the last queued pulse (Chromium has no
`MIDIOutput.clear()`, so a pulse queued up to `CLOCK_OUT_HORIZON_MS` = 100 ms ahead still plays). A
chosen output that is unplugged stops the clock; the choice is kept, and a new Start follows when
the device returns. The choice is the hardware setup's (`midiClockOut` in `settings.json`, beside
`midiInput`): never in a preset, never over WS or the MCP, and the Mac's alone on the control
surface.

Main owns the pulse grid on `wallClockMs()` (`PerformanceClock.clockOutGridForPage`) and sends the
window a `clockOut` event: tempo line, running, and a restart count, with the phase moved onto the
page's `performance.now()` by the same clock-offset handshake MIDI clock in uses (re-sent after
each handshake and on any change, not each beat). The renderer's pump
(`input/midi-clock-out.ts`) runs a `ClockOutPlanner` (`engines/perform/clock-out.ts`, pure) every
`CLOCK_OUT_PUMP_MS` and hands each message to `output.send([status], timestamp)`, at most 100 ms
ahead, so CoreMIDI does the timing. A page that stalls for more than `CLOCK_OUT_RESYNC_MS` (a
throttled hidden window) restarts on the next whole beat with a new Start instead of sending late
pulses in a burst. Details worth knowing:

- Start and Stop are derived in the renderer's planner from the grid's `running` and `epoch`, not
  sent as separate transport events (the research proposed those); the grid is the one truth.
- A re-anchor of beat 0 (the first note after silence) sends a new Start and no Stop.
- Pulses go out whenever the internal clock runs and an output is chosen, even with SuperCollider
  off: the clock is main's, not the audio server's.
- The pump is ticked by a dedicated Web Worker (`input/clock-out-tick.worker.ts`), because a hidden
  or covered window's page timers are throttled to once a second and a worker's are not; the page's
  handler still does the pumping and the `send`. `backgroundThrottling` stays on.
- `pagehide` and detach send a Stop first, so a closed or reloaded window leaves no device running.
- Clock in never follows the input that shares a name with the chosen clock out output (an IAC bus
  is one name for both directions), so the app can't follow its own pulses back.

Not yet measured against a real device: the jitter of timestamped sends
through CoreMIDI and Logic's behaviour (ticket #134 holds the manual check).

### The sequencer

The sequencer plays a pattern on the clock: eleven tracks, one per engine, each sounding through
its engine's channel strip while live keys still play the active engine. It is the model and the
runtime (`rack.sequencer`), one request, `seq` (below), which the MCP's `synth_seq`, the WS `seq`
method and the window's `sc:seq` reach (an iPad only the transport, the queue and the mutes), the
Sequencer view and the transport pill in the window (Playing, below), and the iPad's transport row.
The bank and the chain are saved (Saving, below); the live pattern, the transport and the
mutes are not. Its proof on real SuperCollider is `perform/sequencer-proof.integration.test.ts`:
all eleven tracks dense, with chords and param locks, through the full mix; a CmdPeriod from eval'd
code mid-pattern; a chain across a bar line.

- **A track** has its own length (1–64 steps) and its own division (the clock's 18), and loops
  on its own, so tracks of different lengths drift against each other. Tracks have no swing.
- **A step** holds up to eight notes, each with its velocity and its gate (in steps of its
  track, so a note can ring over later steps and over the loop), a probability, a nudge of up
  to half a step before or after its place on the grid, and up to eight param locks.
- **A param lock** gives the voices one step starts a value of one of its engine's params, and
  nothing else: the next step, a held live note and the knob keep theirs. The value rides in
  each voice's own `/s_new`, so it can never arrive before its voice. A lock is checked with the
  whole pattern: one of the engine's params, inside its range, never a control the rack sets on
  every voice (`freq`, `amp`, `out`…) and never a param that picks the voice's SynthDef
  (Unison, Model, Algorithm, the Drum's Map and Piece), which takes the knob's value before a
  lock could reach it. A lock on a modulated param wins for its own voices: their `/n_map` for
  it is left out, and the assignment and every other voice read the bus as ever. A Sampler cut
  into a kit ignores a lock on Start, End or Root, as it ignores those knobs: the slice is the
  kit's. A knob moved while a locked voice sounds still reaches it, as it reaches every voice;
  in legato a step that slides the sounding voice starts none, so its locks reach nothing.
- **The bank** is sixteen patterns and a chain. A pattern lasts a number of bars (1–64, one
  unless it says; its own, apart from its tracks' lengths). Choosing another while the transport
  plays queues it for the end of the live pattern's bars: a later choice replaces it, it can be
  cancelled, and while stopped the choice is made at once. At the switch every track of the new
  pattern starts at its first step on the switch beat; a track of the old one that was mid-loop
  is cut there (its steps from that beat on never play), and the notes it already started ring
  out their own gate, so nothing is cut. A choice made in the last 50 ms before the bar line
  waits for the next. A lone pattern's tracks keep looping on their own at its bar lines.
- **The chain** is an ordered list of up to 64 patterns, each with a repeat count (1–64): each
  play of a link is a landing, so its tracks start over, a repeat included. At its end the chain
  loops to its first link or stops; stopping ends the transport at that bar line and leaves the
  last notes to end on their gates. Choosing a pattern by hand takes the player off the chain.
- **Saving** (#131). The bank and the chain are one global block, `sequencer`, in `state.json`
  beside `mix`: restored when the rack is built (writing nothing) and stored again on every change
  (a pattern written, the whole bank, the chain; the recorder's writes, Keep and step entry go
  through the same setters), on the store's usual debounced save, so a recorded note is not a file
  write. A file from before has no block and is not rewritten. It is read part by part: a pattern,
  track, step or lock it can't read falls back alone, and a lock on a param the catalog no longer
  has is dropped with its step kept. Two stores (the app and a headless MCP) each replace only
  the parts they changed. A pattern holds steps and locks, no preset and no engine params
  beyond its locks; the arp's pattern row is not here (it travels in the performance block).
  **Pattern sets** are named copies of the whole bank in `presets.json` (`patternSets`), saved,
  listed, loaded and deleted as user presets are (`rack.savePatternSet`, `patternSets`,
  `loadPatternSet`, `deletePatternSet`; the same name rules, overwriting a name in any case, merged
  by name between stores). Loading one goes through `setBank` (checked whole) and is stored like
  any change; the live pattern stays. Reached through the `seq` request's `set` (below).
- **The `seq` request** (#136), the one way in for the MCP, the window and the iPad, shaped like
  `mix` and `mod`: `rack.seq`, `seqParamsSchema` (`sc-core/src/engines/perform/seq-request.ts`),
  the WS `seq` method, the window's `sc:seq`, the MCP's `synth_seq`. Every part is optional, and
  the whole request is checked before anything moves (the schema, every step edit played over a
  copy of the bank and the result checked as a pattern, the set's name, SC running for a play), so
  one bad part changes nothing. The parts: `steps` (set or clear a step, a track's length or
  division, a pattern's bars, a whole pattern, in a slot, the live one by default), `chain`,
  `transport` (`play`, `stop`, `queue` a slot or `null` to cancel), `mutes`, `record` (arm or
  disarm), `keep` (run Keep), `metronome`, `set` (`save`, `load` or `delete` a pattern set) and
  `pattern: n`, which only asks the answer to carry that slot's whole pattern. They apply in one
  fixed order: set load, steps, chain, mutes, metronome, record, keep, set save or delete, then
  the transport (stop, queue, play), so a request can load a set and play it. With no part it
  changes nothing and answers the state: the live pattern in full and a summary of each slot,
  the chain, current, queued, playing, counting in, record armed, the mutes, the metronome, the
  set names, how many notes Keep holds and the position (bar, beat and each track's step now;
  read on demand, never streamed). A change goes out as one `seq` event per request, and one for
  each transport change nobody asked for (the chain ending, a queued pattern landing, the
  count-in ending), never one per step or beat; the event carries the state without the position.
  **Track mutes** are the sequencer's own, global across patterns and never stored: a muted track's
  steps don't sound (live keys, the arp and phrases on that engine still do), and every start has
  them all off. `holdStep` is not in the request: holding a step is the window's.
  **The iPad** may play, stop, queue (or cancel) and mute, and hears only the transport, the live
  and queued slot, the mutes, the slots' summaries (empty or not, bars) and whether it is playing
  or counting in: no step, no chain or its place, no set name, no record or Keep state, no position. A request that names
  any other part is refused whole.
- **Step entry, record and Keep** (`rack.recorder`, #130; the window's, and Keep through `seq`).
  All three take a live key where the note pipeline hands it on: after transpose, scale lock and
  chord, before the arp, at the velocity the voice gets. Only live keys of the active engine
  (MIDI, typing, the strip's mouse keys, the pads, `synth_note`, a WS note): never a track's
  steps, the arp's, or a phrase.
  - **Step entry**: while a step is held (`holdStep`), a key played on its engine goes into the
    step at its velocity and a default gate of half a step, and still sounds. A second press of a
    note the step holds takes it out (a chord comes out whole when all its notes are in); a step
    holds eight. Entry wins over record for that press.
  - **Record** (`recordArmed`, not stored): while armed and the transport plays, a key goes onto
    its engine's track at the nearest step, the remainder as the step's nudge (a note half way
    goes to the earlier step); it is written as it starts and its gate is set when the key is
    let go, in steps of the track, at most one loop of it. Notes are added to what the step
    holds, never replace it, and a pitch the step already holds is skipped. A step written
    before the player has taken it plays what the key did not sound this pass, so a recorded
    note never sounds twice in one pass; it plays from the next loop. A stopped transport records
    nothing until the transport plays, and a count-in precedes it when `play` starts from stopped
    (below).
  - **Keep**: the rack always keeps the last eight bars of live notes (at most 2,048 notes),
    transport or not. `keep()` lays them on the tracks of the engines they were played on,
    quantised the same way, over the track's own loop (the position modulo its length), then
    empties the buffer. A time is read off the clock's grid when Keep runs: notes noodled before
    play keep their place against the beat play puts at 0. A clock with no running grid (MIDI
    clock stopped) takes the first note as beat 0. A track that plays is laid out from its own
    place, any other from the clock's beat 0.
  - **A chord played slightly spread across a step boundary**: notes within 30 ms of a chord's
    first onset are one chord, measured from that first note and never chained (onsets at 0, 25
    and 50 ms are a chord and a note). The chord goes whole to the step nearest its first
    onset, with the first note's nudge. A step has one nudge: an empty step takes the chord's,
    a step that holds notes keeps its own.
- **Steps play as written**: no transpose, scale lock, chord or arp on the way. The engine's
  voice mode and glide apply; in mono and legato a step sounds its top note.
- **The transport** is play and stop. Play starts every track from its first step; stop releases
  the tracks' voices and leaves live keys sounding. Panic and All notes off stop it.
- **The metronome and the count-in** (#133; the rack's `setMetronome({ on, level })`, `metronome`,
  `countingIn`; the transport pill's button switches the click on and off only, and `synth_seq`'s `metronome` part sets `on` and `level`: the Sequencer view's bank bar has no level control, and the iPad has none). The click is a short sine tick, higher and
  louder on the first beat of the bar (1500 Hz at the level, the other beats 1000 Hz and 4 dB
  under), one per beat of the clock, internal or MIDI, scheduled like a step. It sounds while the
  transport plays and the metronome is on, never while it is stopped. `level` is the accent's peak
  in dB (-48 to 0, -12 by default); `on` and `level` are stored in the mix (`state.json`,
  `mix.metronome`, written only off its defaults). **Heard at the output and never in a
  recording**: the click is added to the hardware bus after the master section, so it bypasses the
  master's volume, mute, EQ and limiter (audible whatever the mix does, hence modest; `level` 0 dB is the def's own ceiling, an amp of 0.5) and the mono
  check (it is delayed by the master limiter's lookahead, 20 ms, so it sits on the notes), and it comes after the recording's tap, which reads the same bus before it (two groups
  at the end of the tree, the recorder's and the click's: `server/layout.ts`). **The count-in**:
  with record armed, `play` from a stopped transport sounds one bar of four clicks first (even
  with the metronome off, at its level), then the pattern starts on the next beat, so its beat 0
  is exactly four beats after the first click and recording begins there. Keys played during it
  sound and stay in the Keep buffer but are not written. `stop` cancels it; disarming record during it lets the bar play out and starts the pattern
  without recording; on a MIDI clock that
  is not running it waits, as play does, and starts over if the clock stops and runs again. With
  record not armed, play starts at once, as before.
  A synth that eval'd code places at the root's tail after the master lands after the recorder's
  group, so it is heard but no longer in a recording (ordinary eval'd synths in the default group
  still are).
- **One grid with the arp.** On the internal clock, whichever starts from silence, the transport
  or the arp's first key, puts beat 0 at its first step, and the other joins that grid (the arp
  at its next step, the pattern at the next beat). On MIDI clock the pattern starts on the next
  beat of Logic's grid, waits while Logic is stopped, and starts from the top when Logic starts
  or jumps back.

The model is `sc-core/src/engines/perform/pattern.ts` and, for the bank and the chain,
`bank.ts` beside it (pure, browser-safe); the runtime is
`sc-core/src/perform/sequencer.ts`; the metronome is `perform/metronome.ts` (its def is
`metronome-def.ts`, its setting `engines/mix/metronome.ts`); step entry, record and Keep are `engines/perform/record.ts`
(the pure quantising and buffer) and `perform/recorder.ts`. Each track looks ahead `LOOKAHEAD_MS` on the clock and hands
the rack a whole step at once (`scheduleStepOn`), so a step's note-ons are one bundle and the
notes that end together are one more.

## The Bench

A second instrument beside the engines: a chain of processors on a bus of its own, with
modulators connected to their params. It is an original instrument with the kind of
mechanics INA GRM's Atelier has (a serial chain, modulation that moves each destination on
its own, snapshots that morph), built from SuperCollider's core UGens. It is played through
the `bench_*` MCP tools (below, MCP), in the app and headless, and in the window's Bench view (below). The patch is kept as it stands from one session to the next, and can be saved, opened
and deleted by name (Where state lives, `bench/`).

| Processor | id | What it does | Params |
|---|---|---|---|
| Generator | `gen` | up to eight oscillators and noise, added to what comes in | `freq`, `ratio`, `count`, `shape`, `noise`, `spread`, `level` |
| Player | `play` | plays a stretch of a sound file or of a recording at any speed, either way, with up to four playheads, looped or once on a trigger | `rate`, `start`, `length`, `heads`, `ratio`, `spacing`, `loop`, `level` |
| Bands | `band` | four bands that pass or reject, spaced by a ratio | `freq`, `spacing`, `width`, `reject`, `gain` |
| Pitch | `pitch` | a granular pitch shift that can feed itself | `shift`, `scatter`, `detune`, `feedback`, `mix` |
| Time | `time` | four delay taps spaced by a ratio, feedback, damping | `time`, `spacing`, `feedback`, `damp`, `mix` |
| Gain | `gain` | a level tied to distance: farther is quieter, duller, later, more reverberant | `level`, `distance` |
| Levels | `viz` | passes the sound on and reports its peak and RMS there | none |
| Comb | `comb` | four tuned comb resonators | `pitch`, `ratio`, `decay`, `damp`, `mix` |

The Player can be fed: `record { id, seconds, source }` records what reaches it on the Bench's
bus (`bench`, the default) or one engine's bus into a buffer of its own, one channel, 0.1 to 30
seconds, and the player plays that from then on. A recording lasts as long as SuperCollider
runs (it survives Panic); after a restart the player is back on its sound file. Each playhead
after the first runs `ratio` times the speed of the one before, from a point `spacing` of the
sound further in. With `loop` at 0 the player is silent until `trigger { id }`, plays its stretch
once and stops.

| Modulator | id | What it does | Params |
|---|---|---|---|
| Agitate | `agitate` | bounded random motion, stepped or smooth | `rate`, `amount`, `ease` |
| Lever | `lever` | one value, smoothed, for everything it is connected to | `value`, `smooth` |
| Peak | `peak` | a rise and a fall, looped or triggered, each with a chance of happening | `attack`, `decay`, `rate`, `chance`, `amount` |

- **The chain is serial.** Each processor hears every one before it; order is changed with
  `move`. The Bench's output joins the mix after the channel strips, so the master's
  inserts, EQ, compressor and limiter apply to it.
- **An engine can play into the chain** (#237). Each channel strip has a Bench amount,
  `toBench` (0 to 1, set with `synth_mix`): that share of the engine, after its fader and
  pan, goes into the Bench before its first processor, and the rest stays in the mix. At 1
  the engine is heard only through the Bench. It is the mix's, like level and pan, never a
  preset's. The engine's sends and meter still read the whole signal.
- **In the window** (#236) the Bench item on the rail swaps the Bench view in for the engine
  panel. The chain is a row of chips: click one to see its knobs, add one from the list, move
  it earlier or later, bypass or remove it. Under the knobs are the eight snapshots (Store,
  then a slot; a click on a filled slot recalls it over the Morph time), Roll and Nudge, and a
  small lock under each knob that the roll leaves be. The modulators sit in a column beside it.
  To connect one, press its Connect and click the knob it should move (Esc stops); each
  connection is a line under its modulator with its depth and a × that takes it off, and a
  knob that is moved carries a count. The patch row names the patch, opens a saved one, saves
  under a typed name and empties the Bench. The Inputs row has each engine's Bench amount.
- **A connection** links a modulator to one param with a depth of −200 % to 200 % of the
  param's range. Every connection moves on its own, even two from the same modulator, and
  the connections on one param add up; the param is clipped to its range. The param may be
  another modulator's (a Lever on an Agitate's amount): each of that modulator's own
  connections is then moved on its own, and a loop between modulators is refused.
- **Snapshots.** Each processor has eight. A recall puts one back at once or over a morph
  time; a roll throws new values (never a level); a locked param is left alone by both.
- **A patch** is everything above as one JSON value (`Bench.patch()`, `Bench.load()`), read
  tolerantly, and a file on disk (`BenchPatchFiles`): the working patch follows every change,
  and a saved patch has a name, never a path.

```ts
const bench = new Bench()
bench.attach(session) // an ScSession
const gen = bench.add('gen', { params: { freq: 110, count: 5 } })
const comb = bench.add('comb')
const drift = bench.add('agitate', { params: { rate: 0.3 } })
bench.connect(drift, { module: comb, param: 'pitch' }, 0.2)
bench.store(comb, 0)
bench.randomize(comb)
bench.recall(comb, 0, 8) // back over eight seconds
```

## The window

What the interface pack added ([map #206](https://github.com/Asdisarson/ultimate-synthesizer/issues/206)), by place:

- **Rail.** Each engine's row carries a hairline level meter and, while it sounds, its voice
  count. Each engine has a fixed colour on its glyph, its mixer strip and its scope trace. The
  chevron on the rail's first line folds it to icons (56 px); it is wide again while it shows a
  surface notice.
- **Header.** The mini scope; the master meters' peak ticks hold for a second, and the pair is
  outlined while the limiter holds the mix down; a record button takes a 10, 30 or 60 s take
  and can show the file in Finder. Under 1400 px of window the sample rate moves into the
  readouts' tooltip.
- **Engine panel.** Undo and redo beside the engine's name (and ⌘Z, ⇧⌘Z outside a text
  field): a history per engine of what changed its knobs, one step per run of changes. A and B
  keep two settings to flip between. A group's head can copy its knobs and paste them into the
  same group on another preset or engine. The description's line is a status line while the
  pointer is over a control: its name, exact value and what it does.
- **Knobs.** A click on a knob's value, or "Type a value…" in its right-click menu, opens a
  field: `2.5k`, `120 ms` (a bare number on a time is milliseconds), `40%`, `c4`. The menu
  also has Reset, Back to the preset's value, Copy, and a row of the thirteen modulation
  sources (a pick assigns it at a quarter depth; a pick on the one already there removes it).
  A knob off the loaded factory preset's value (or Init's) wears a dot that takes it back; a
  knob an LFO, macro or the follower drives shows that assignment's ring. Every knob has a
  one-line tooltip (`lib/param-help.ts`).
- **Pictures.** The newest held note travels the drawn envelope as a dot. The Drum's six decays
  are drawn in its Envelope group, FM 4's algorithm as a diagram beside its pick.
- **Performance strip.** A pitch-bend wheel that springs back and a mod wheel that stays, both
  following main, and the names of the notes sounding with the chord they spell. A lit key's
  tooltip says which engine and source sound it.
- **Presets.** A browser beside the select: a search field, stars, the presets loaded last
  across engines, and the user's tags (found by their start). Export writes the engine's knob
  values to `<support dir>/exports/`; Import opens main's own file dialog, sets only the params
  the engine has, each inside its range, and saves the result as a new user preset. A preset
  file carries knobs and switches only.
- **Scope view.** The upper screen is the waveform or the stereo picture (the two sides
  against each other, with their correlation); the lower the spectrum, with a peak line and a
  readout under the pointer, or the spectrum over time. The waveform is drawn through
  band-limited interpolation and its label names the note and the cents off it. Save picture
  writes both screens as one PNG to `<support dir>/pictures/`. The macro knobs sit at its foot.
- **Sequencer view.** The Sequencer item on the rail (beside the Mixer; the rail's "Mix"
  heading is a divider now) swaps it in for the engine panel. The top line is the bank of
  sixteen patterns (click queues one for the bar line while it plays and chooses it while
  stopped; the live one and the queued one are marked), the chain (chips with repeats, add,
  remove, Loop) and a Sets menu (save as, load, delete by name). Eleven track rows on the left
  (a miniature, length and division, Mute for the track's steps, a "Strip" marker when the
  mixer strip is muted); the selected track's editor on the right: a note grid (a click writes
  or takes out a note, a vertical drag on a note sets its velocity) or, for a kit (the Sampler's
  slices) or the Drum in Kit, one lane per slice or piece; the track's steps, division and the
  pattern's bars in its header; and under it the step's notes, chance, nudge and param locks.
  Every change goes to main as one `seq` request a frame; the view keeps no pattern. The
  playhead is drawn in the window from the clock and the transport, with a position read at
  most four times a second while the view is up and playing. The transport is one pill in the
  performance strip before Transpose (play and stop, record arm, Keep, metronome); the
  count-in shows on it. The Mac's window only, the iPad's surface has none of it.
- **Sheets.** ⌘K opens a search box for every action; ⌘/ shows what each key does on the
  typing layout in use. A tour of five stops is in Settings and the palette.
- **Settings.** Interface size (the page zoomed to 110 or 125 percent; larger sizes need a
  larger window) and Density (compact draws the panel lower, which gives the display under it
  its room at 1280×800). Engine view picks how the engine panel draws an engine: Knobs (the
  two rows of knobs), Sliders (every parameter as a row of label, slider and value, a choice
  as a stepped slider; a slider drags sideways and has the knob's wheel, keys, menu and MIDI
  learn), Performance (the eight macro knobs drawn large over the output display, for
  playing; no parameter groups) or K2 grid (the knobs four wide, sixteen a page, each where
  its Xone:K2 control is; see The Xone:K2). The mixer, the Scope view, the Sequencer view and the iPad surface are the same
  in all four.

## Where state lives

Everything is under `~/Library/Application Support/ultimate-synthesizer/`, or under
`USYN_APP_SUPPORT_DIR` when that is set. The variable moves every dir below, for the app and
the MCP server alike, and gives an app instance its own Electron `userData` and an
ephemeral control port (`packages/app/src/main/app-paths.ts`, `packages/mcp/src/paths.ts`).

| Path | What |
|---|---|
| `state.json` | the active engine, each engine's last params, preset, sample, performance block, effects block (its channel strip's inserts and sends, and the assignments onto the engine, #94) and, for the sampler, its slices (#132), the global clock (`bpm`, `source`) and `transpose`, and the mix (`mix`: the strips' level, pan, mute and solo, the three returns, the master section, the returns' and the master's insert chains (`inserts`, #190), the modulators, macro knobs and the assignments onto a strip's level or pan or onto one of those chains' inserts, the MIDI learn mappings, `velocity`: the velocity curve, its fixed velocity and the soft pedal's depth, #168, #169, and `metronome`: the click's on/off and level, #133), and the sequencer's bank (`sequencer`: the sixteen patterns and the chain, #131; never the live pattern, a queued one, the chain's place, the transport or record arm, so a restart begins on pattern 1). Each block and each part of the mix is written only off its defaults, and the bank only once it holds something. A build from before #131 drops the `sequencer` block and the pattern sets on its next write, as it did for `mix` when that was added; when two stores both changed the bank, the later write wins whole. `state.json` keeps what this build does not understand: top-level keys it never writes and `engines` entries for engines it does not have are not read, but every write puts them back as the file holds them at that moment, so an older build never strips a newer build's blocks or engines (the file stays version 1). Shared by the app and headless MCP (`packages/sc-core/src/engines/store.ts`) |
| `presets.json` | user presets, each with its performance block, its effects block and, on the sampler, its slices. Loading a preset restores its processing and never moves the mix; an effect change marks it dirty, and so does a moved slice. The named pattern sets (`patternSets`, #131) sit beside them: a saved copy of the whole bank, global, not an engine's. Factory presets live in the catalog, never on disk (some carry an effects block: Warm Pad, Bell, Morph Pad, Shimmer Choir, Nylon Pluck, the Vowel's and the Organ's three, Tight Kit, Tine Piano, Glass Bells) |
| `settings.json` | app only: `autoBoot`, `midiInput`, `midiClockOut` (the MIDI output the internal clock is sent to, null = off, #134), `xoneK2` (the Xone:K2 layout: `on`, default true, and the `channel` the K2 was last heard on, default 15), `qwertyOctave`, `typingVelocity` (a rung of the typing ladder, default 100, #163), `typingLayout` (`piano`, `wicki` or `fourths`, #166), `audioOutput`, `rollLocks` (the groups each engine's rolls leave alone, #142), `ui` (the window's own block, read tolerantly: `railNarrow`, `scale`, `density`, `engineView` (`knobs`, `sliders`, `performance` or `k2`), `seenTour`, `favourites`, `recents`, `tags`; `packages/app/src/shared/ui-prefs.ts`) (`packages/app/src/main/settings-store.ts`) |
| `surfaces.json` | app only, mode 0600: the remembered iPads of the control surface (#98), each with its USB serial, the SHA-256 of its browser's cookie, and whether it is **Always** (`packages/app/src/main/surface/surface-devices.ts`) |
| `bench/` | the Bench's patch (#234): `current.json` is the working patch and the name it was last opened or saved under, written a moment after every change and restored at the next start; `patches/<name>.json` is one saved patch each. Shared by the app and headless MCP. A damaged patch loads what it can (`packages/sc-core/src/bench/patch-files.ts`) |
| `run/` | the app's run dir: `control.json` (the lockfile, with the WS port and token), `session.lock`, `pids.json`, `bootstrap.scd`, `eval.scd`, `sclang_conf.yaml`, `sclang-home/` |
| `run-mcp-<pid>/` | each headless MCP server's own run dir (#40). At startup an MCP server deletes the run dirs of MCP servers that are gone, after stopping the SC each one left running (`packages/mcp/src/run-dirs.ts`) |
| `audio/` | scsynth's only file dir (`-P`): `recordings/` and `samples/` |

The port leases live outside that tree, in `~/Library/Caches/ultimate-synthesizer/port-leases`
(see Architecture notes); `USYN_APP_SUPPORT_DIR` doesn't move them.

A performance block is written only where it differs from the defaults, the sampler's slices
only when there are any, and `clock` and `transpose` only once they are set off theirs (120
BPM, internal, 0). Both files stay version 1: a file from before the performance layer, or
from before slices, loads as it was.

The stores write atomically, after a debounce, and flush on quit. A file that isn't JSON, or
is of another version, is set aside as `<file>.corrupt-<ts>` (`util/json-file.ts`). When the
engine store isn't saving, a pill beside the session pill says so, with what failed and where
in its tooltip (`components/StoragePill.tsx`, #41):

| Pill | Means |
|---|---|
| Not saving | the store could not open: nothing is saved this session |
| Read-only | a file could not be read; it is left as it is, and changes stay in memory |
| File set aside | a bad file was moved aside; saving works, but its presets are only in the copy the tooltip names |
| Not saved | a save failed after launch; the store retries on the next change and at quit |

There is no pill while saving works. It can't be focused, so it takes no keys from musical
typing. The session pill beside it reads Off, Booting…, Ready or Crashed.

## MCP

The repo's `.mcp.json` registers the server for Claude Code sessions in this repo
(build first: `npm run build`). To register globally:

```bash
claude mcp add ultimate-synthesizer -- node /Users/cy/Developer/ultimate-synthesizer/packages/mcp/dist/index.js
```

**App mode or headless, decided on every tool call** (`packages/mcp/src/backend-manager.ts`).
When the app's lockfile (`run/control.json`) names a live app that accepts a WS upgrade with
its token, every tool relays through the app: Claude turns the knobs the user sees, the rail
follows `synth_select_engine`, and `synth_play_notes` lights the keyboard strip. Before it
relays, the MCP server shuts down anything it was running headless, so there is one SC and
one live engine store at a time. With no app running, the server boots its own headless SC
session in `run-mcp-<pid>/` when a tool needs SC. An app that speaks another protocol version
is an error (`APP_PROTOCOL_MISMATCH`), never a reason to go headless beside it.

**How the server ends** (`packages/mcp/src/process-exit.ts`). stdin ending or closing, SIGINT,
SIGTERM, and stdout failing with EPIPE or ERR_STREAM_DESTROYED (the client is gone) are a clean
end: the server flushes the engine store, disposes SC and exits 0. An uncaught exception or an
unhandled rejection runs the same shutdown and exits 1, and so does a dispose that fails. A crash
during the shutdown makes the code 1 but doesn't cut the shutdown short. One 15 s deadline
(`SHUTDOWN_DEADLINE_MS`) bounds it all; past it the server exits 1, and a boot still in flight
may leave its SC running, which the next MCP server's run-dir reaper stops. It logs to stderr
only.

The killer loop: `sc_play_and_capture { code, seconds }` evals sclang, records the result and
returns the analysis (peak/RMS dB, pitch, spectral summary). Claude hears what it makes.

| Tool | Does | Boots headless SC |
|---|---|---|
| `sc_status` | mode (`app` / `headless`), session state, CPU, nodes, sample rate | never |
| `sc_boot` | make sure a session is up | yes |
| `sc_quit` | quit the headless session; refused in app mode (the app owns SC) | never |
| `sc_eval` | run sclang code; returns the result or a structured error | yes |
| `sc_stop_all` | CmdPeriod: frees every node; the node tree and master respawn | never |
| `sc_set_volume` | master volume, −90 to +6 dB; the app's fader moves | yes |
| `sc_record` | record the master output for 0.1–60 s, with analysis | yes |
| `sc_play_and_capture` | eval, record, stop (unless `stopAfter: false`), analyze | yes |
| `sc_analyze_wav` | analyze any WAV; pass `f0Hz` for harmonicity and even/odd balance | no SC needed |
| `sc_post_log` | the tail of the post window (the one the app shows) | never |
| `app_get_state` | the app's instrument state (app mode only) | never |
| `app_set_params` | `masterVolumeDb` and `<engine>.<param>` keys (app mode only) | never |
| `synth_list_engines` | every engine's params (ranges, units, current values), presets, which is active and playable | never |
| `synth_select_engine` | make an engine the active one | never |
| `synth_set_params` | `fm.index`-style keys, or bare ids with `engine`; values clamped, one bad key changes nothing | never |
| `synth_play_notes` | a timed phrase (note names, C4 = MIDI 60, or numbers; up to 128 notes within 30 s), optionally on `engine`; `capture: true` records and analyzes it | yes |
| `synth_load_sample` | load a sound file into sampler or granular by absolute path; `null` goes back to `a11wlk01.wav` | yes |
| `synth_presets` | `list`, `load`, `save`, `delete`, `init`; shared with the app's preset bar | never |
| `synth_randomize` | roll an engine's knobs: `mutate` (by a `spread`), `randomize` or `back`; `locked` groups stay put (default: the app's locks; headless, the envelope and the amp); returns the `seed`, what moved and the params, and the same seed repeats the roll | never |
| `synth_variations` | hear up to 8 seeded rolls of an engine (`mode`, `spread` and `locked` once for the round, as `synth_randomize`): `seeds`, or `count` (default 4) from one base `seed`; each plays the same phrase (within 10 s) with capture and answers its seed, peak and RMS dB, spectral centroid, `silent`, `overlap` and the WAV path; the params and the step back are as before the round, so keep one by passing its seed to `synth_randomize` | yes |
| `synth_perform` | `get`, or `set` part of an engine's performance block (voice mode, glide, scale lock, the stepped wheel, chord, arp and its arp pattern; the active engine or `engine`) and the global `transpose`; one bad field changes nothing | never |
| `synth_clock` | `get` the clock (bpm, source, locked, running, sync), `set` the tempo (20–300) and source, `tap` | never |
| `synth_mix` | `get` the mix, or `set` part of it: each strip (level, pan, mute, solo, its three sends), each insert slot (type, bypass, params, or clear) and its order (`moves`) for an engine or for `reverb`, `delay`, `drive` or `master`, the reverb (with `duck`), delay (with `freeze` and the held `brake`) and drive (`driveDb`, `levelDb`) returns, the master section (with `width`), and `delta` (delta listen on one insert, or `null`; needs SC running); one bad field changes nothing | never |
| `synth_mod` | `get` the modulation, or `set` part of it: LFOs and macro knobs by index, the follower, assignments to add (one per target) and to remove (by id or target); one bad field changes nothing | never |
| `synth_seq` | no arguments: the sequencer's state and position; otherwise the parts to change, all checked first so one bad part changes nothing: `steps` (set or clear a step, a track's length or division, a pattern's bars, a whole pattern), `chain`, `transport` (`play`, `stop`, `queue` a slot or `null`), `mutes` (silence a track's steps), `record`, `keep`, `metronome`, `set` (save, load or delete a pattern set), and `pattern: n` to read a slot in full | a play |
| `bench_state` | the Bench's patch: processors in chain order, modulators, connections, level; the name it was last opened or saved under and the saved patches' names | never |
| `bench_edit` | 1–64 Bench commands in order (`add`, `remove`, `move`, `set`, `bypass`, `level`, `connect`, `disconnect`, `depth`, `trigger`, `store`, `recall`, `randomize`, `lock`, `sample`, `record`, `load`, and the patch files' `save`, `open`, `deletePatch` by name); every shape is checked first, and a command the Bench refuses stops the run there | never (a `record` needs SC running) |
| `bench_levels` | the peak and RMS a `viz` processor hears at its place in the chain (SC must be running) | never |
| `bench_capture` | record the master for N seconds while the Bench plays; the analysis and the patch that played | boots |
| `synth_note` | `on` / `off` live notes of the source `mcp` (names or numbers, up to 16), `release` every one the MCP holds | `on` does |

The last column is headless mode. In app mode the app's SC is used: `sc_boot`, `sc_eval`,
`sc_record` and `sc_play_and_capture` boot it if it is off (`InstrumentHost` in
`packages/app/src/main/instrument-host.ts`). `synth_play_notes`, and `synth_load_sample` with a
path, fail with "SuperCollider is not running" instead, and `sc_set_volume` sets the level the
app applies at its next boot. The tools marked never work with SC off in both modes: engine
choice, knobs and presets need no SC. `synth_note` `on` and `synth_variations` boot as
`synth_play_notes` does.

**The performance layer over the MCP** (#58). `synth_perform` reads and patches the preset's
`performance` block field by field, the names the preset file uses; it marks the preset dirty,
and in app mode the window follows it (the WS `perform` event). The arp pattern is the one
field sent whole: `arp.pattern` is the row, up to sixteen `{ kind: 'play' | 'rest' | 'tie',
accent }` cells (`accent` may be left out); sending it replaces the row, `[]` removes it, and a
block with no row has no `pattern` field. It is optional on the wire, so the protocol version
did not change. `synth_clock` is global, never
in a preset. A phrase (`synth_play_notes`) plays as written; a live note (`synth_note`, like a
key or MIDI) passes the note pipeline, so `synth_perform` with the arp on and a chord held with
`synth_note` plays an arpeggio on the clock until `synth_note` `release` (or, latched, until the
arp is turned off). Headless runs the same pipeline on the internal clock only: it has no MIDI
input, so `synth_clock` refuses `source: 'midi'` there. In app mode a WS client that goes away
releases the live notes it held, one note-off each, and lifts a pedal it left down; another
client's notes on the same source ring on.

**The mix over the MCP** (#95). `synth_mix` reads and patches the whole mix in one request — the
channel strips (three sends each), the insert slots of the engines, the three returns and the
master (`inserts` and `moves` are keyed by an engine or by `reverb`, `delay`, `drive` or `master`;
a slot change is `clear: true`, or a type at its defaults plus bypass and params; changes to one
chain's slots apply in order), the three returns (the reverb's `duck`, the delay's `freeze` and its
held `brake`, which you must set back to `false`, the drive return's `driveDb`), the master
section (`width` among it) and delta listen (`delta: { engine, slot }` or `null`, applied last, #174) — and `synth_mod` the modulation: the four LFOs (eight shapes: sine, triangle, saw, square,
random, and the wander shapes of #140, which never repeat — `smooth` glides to a new random value
each cycle, `drift` is a bounded random walk, `lorenz` is the x of a Lorenz system, which has no
phase, so a sync restart doesn't move it) and eight macro knobs by index, the
follower, and the assignments (`assign` adds, one per target; `unassign` removes by id or by
target; removals run first, so one call moves an assignment). Both are checked whole before
anything moves, the semantics included (a param the insert lacks, a target that can't be
modulated, an effect whose SynthDef this scsynth couldn't install), so one bad field changes
nothing; only a control bus running out mid-set stops a set with the parts before it standing.
Headless runs the same mix: the rack restores it
from the shared store and hands the master section to every session it attaches to. In app mode
the window follows (the WS `mix` and `mod` events, sent once per request on change; the mixer
view and the effects row read them, README, Playing), and `app_get_state` carries both. MIDI learn is the app's alone, never exposed. The WS protocol is
v6: `perform`, `clock`, `mix`, `mod` and `seq` methods, the `perform`, `mix`, `mod` and `seq` events, and the first four in the app state;
the clock's per-beat event and the sequencer's steps and beats stay in the app.

Headless mode keeps engine state and user presets in the same `state.json` /
`presets.json` as the app; writes merge under the store's lock. `USYN_APP_SUPPORT_DIR` moves
every dir the MCP server touches, as it does the app's. `npm run smoke` drives the headless
side, every engine included (`scripts/e2e-smoke.mjs`). `npm run smoke:app` drives the app side
with the real, built MCP server (`scripts/app-smoke-mcp.mjs`).

## Manual E2E

1. `npm run dev`. SC boots on launch (Settings: "Boot SuperCollider on launch"; with it off,
   click **Boot SC**) and the session pill reads Ready.
2. Play `A S D F` on the computer keyboard: the strip lights the keys and the meters move.
   `X` moves up an octave. Click another engine in the rail and play again.
3. Click the Arp pill's label on the performance strip and hold `A D G` (C, E, G): the notes
   step up in turn on the clock, the Arp pill's dots follow, and the Clock pill's dot flashes on
   each beat. Let go and the arp stops; click the label again to turn it off.
4. Click **Mixer** in the rail. Put a chorus in the first engine's slot 1 (its chip, then the
   editor's select) and play: the sound thickens; turn its Reverb send up and the tail follows.
   On the Modulation tab, assign LFO 1 to the engine's cutoff and hear it sweep; right-click
   macro knob M1 → *Learn MIDI* and turn a controller to bind it. Click the engine in the rail
   to come back; the effects row beside the mod wheel shows the chorus chip.
5. Open **Code**, click into the editor, type `{ SinOsc.ar(440, 0, 0.2) ! 2 }.play`, press
   ⌘↩ and hear the tone. Esc, then play the keys again; Panic stops everything.
6. With the app still running, open Claude Code in this repo and ask Claude to check
   `sc_status` (expect `mode: "app"`), select the FM engine, set `fm.index`, and play a
   chord with `synth_play_notes`. The rail, the Index knob and the strip follow, and the
   post window shows Claude's evals.
7. Quit the app; `sc_status` now reports headless; `sc_play_and_capture` and
   `synth_play_notes` still work.
8. After quitting everything: `pgrep -fl "sclang|scsynth"` shows nothing of yours.

## Architecture notes

- **sclang-first:** one sclang process boots and owns scsynth (`maxLogins 4`); Node speaks
  raw OSC to scsynth from an ephemeral port for knobs/meters/status.
- **No stdin:** SC 3.14's terminal client ignores piped stdin, so all control reaches
  sclang as token-authenticated OSC to its own UDP port; eval code travels via a scratch
  file (no UDP size limit, no symbol-interning leak); results return over OSC. stdout is
  a display-only post stream, line-split per stream: partial lines are flushed when sclang
  exits, and anything a pipe still delivers after that is flushed when its stream ends.
- **Eval replies:** `/usyn/eval` carries a status: 0 the code threw, 1 it ran, 2 it didn't
  compile (`EVAL_REPLY_STATUS` in `sc-core/src/lang/eval-protocol.ts`, sent by
  `bootstrap.ts`). A syntax error sets `EvalResult.syntaxError`. In the app, main posts
  `[usyn] eval failed: …` for an eval that threw or got no answer, whoever ran it, the window
  or the MCP (`packages/app/src/main/instrument-host.ts`): sclang posts nothing for those, and
  that line is what badges the Code button. A syntax error isn't posted again, since sclang
  posts its own `ERROR:` lines for it, so it counts once.
- **CmdPeriod-safe:** control OSCdefs are `permanent`; the node tree respawns via
  `ServerTree` (`~usynSpawnTree` in `sc-core/src/lang/bootstrap.ts`, see the layout below).
  `stopAll` resolves once that rebuild is on the server.
- **Node/group layout** (`sc-core/src/server/layout.ts`), built on boot and after every
  CmdPeriod:

  ```
  root 0
  ├─ sclang's default groups (1 is the default target for eval'd synths)
  ├─ MODULATION 999_989_999        right before ENGINES: LFOs, macros, assignments (#92; the follower sits in STRIPS)
  ├─ ENGINES 999_990_000           right after group 1
  │   ├─ subtractive 999_990_001   one child group per engine, in rail order
  │   ├─ …
  │   ├─ physical    999_990_007
  │   └─ vowel 999_990_020, drum 021, organ 022, fm4 023   an engine past the seventh: its own id block (#193)
  ├─ STRIPS 999_990_008            after ENGINES: one channel strip per engine (#88); 009 kept for the returns
  │   ├─ (each engine's inserts, up to 4, in slot order just before its strip; ids from the effect node allocator)
  │   ├─ subtractive 999_990_010   its engine's private bus → level, pan, mute/solo → the mix (bus 0)
  │   ├─ …
  │   ├─ physical    999_990_016
  │   └─ vowel 999_990_040, drum 041, organ 042, fm4 043
  ├─ BENCH 999_990_060             after STRIPS: the Bench's chain, in node order; only `usyn-bench-out` writes bus 0 (#231)
  ├─ RETURNS 999_990_009           after BENCH: what the strips send to (#91)
  │   ├─ usyn-return-duck          first: the reverb's duck detector, on the engines' buses (#187)
  │   ├─ RETURN INSERTS 999_990_017  the returns' insert chains, each on its return's bus (#190)
  │   └─ the reverb, the delay and the drive return (#189), at the tail
  ├─ MASTER INSERTS 999_990_018    after RETURNS: the master's insert chain, on the mix (#190)
  ├─ usyn-master                   root tail: master section (#89) — 3-band EQ, glue compressor,
  │                                volume, width (#188), Limiter (0.99), then the SendPeakRMS meters (a peak tap before the limiter and the loudness figures ride in the same frame, #183, #184)
  ├─ usyn-scope-tap 999_990_100    after the master, only while the window watches (#38);
  │                                 for an engine source it is usyn-scope-tap-bus at the head of STRIPS
  ├─ RECORDER 999_990_101          the recorder's group: `/usyn/record` puts Server.record's synth in it (#133)
  └─ CLICK 999_990_102             the metronome's click synths (#133), after the recorder
  ```

  So every voice runs before the strips and the master, and recordings carry the
  post-limiter mix, never the metronome's click (it is added to bus 0 after the recorder has read it). Each voice writes its engine's private bus, never bus 0. Voices
  are `/s_new`'d into their engine's group, and `/n_set` on the group retunes every voice.
  The scope tap (`sc-core/src/server/scope-tap.ts`) counts as placed only once its own `/n_go`
  comes, and as gone on any `/n_end` for its id (CmdPeriod, or its own `/n_free`). A
  re-placed tap waits for the `/done` of a `/b_zero` on its ring, so the first frame after a
  re-watch is never the old one.
  Node's own node ids are far above sclang's (4 clients × 2^26): ad-hoc nodes from
  1 000 000 000, voices from 1 500 000 000, never reused (`sc-core/src/server/allocators.ts`).
- **Bufnums: Node uses 256–1023, never below 256.** sclang divides scsynth's 1024 buffers
  among `maxLogins` (4) clients, 256 each. sclang registers with scsynth first, during its
  boot, so it is client 0 and its allocator hands out 0–255: every `Buffer.alloc` or
  `Buffer.read` in eval'd code, and `Server.record`'s buffer. Node registers after
  `/usyn/ready` and takes its bufnums from `BufnumAllocator` (`BUFNUM_BASE = 256`,
  `allocators.ts`). A Node buffer below 256 would land on one sclang hands out, and sclang
  code that names a fixed bufnum of 256 or more lands on Node's. Buffers survive CmdPeriod,
  so Node's bufnums start over only for a new scsynth, never on Panic. The session keeps one
  set per scsynth (`ScSession.bufnums` in `sc-core/src/session.ts`, required on `RackPort`),
  and each rack generation allocates in its own `view()` of it, so a rack that attaches after
  another left can't take a bufnum still occupied. A bufnum goes back to the set only on
  scsynth's `/done` for its `/b_free`; one never confirmed stays taken. A rack that detaches
  while scsynth is still up `/b_free`s every block it holds (samples, wavetables, the scope
  ring), so the release tails of the sample and wavetable voices it just let go are cut short
  (`engines/rack.ts`). The wavetables take
  the first free block of 9 (8 tables and one guard bufnum that `VOsc` must never read;
  256–264 when nothing else has allocated yet), each sample load takes a fresh bufnum, and the
  scope ring takes one.
- **Scheduled notes** (`sc-core/src/perform/scheduler.ts`, #54). Live notes go out the moment
  they come, as plain messages, and so do phrases, which a Node-timer player runs
  (`engines/capture.ts`). Clock-driven notes, the arp's steps and the sequencer's, go
  out as NTP-timetagged OSC bundles that scsynth plays at their timetag, `LOOKAHEAD_MS` (50 ms)
  ahead: the measured 25 ms floor plus Node's jitter. The time base is wall time in ms,
  `performance.timeOrigin + performance.now()` (`wallClockMs`, which the clock's `mainClockNow`
  is), because scsynth's clock is wall time and `Date.now()` would quantize a timetag by up to
  1 ms. A bundle can't be recalled, and a late one plays at once with nothing but a stdout `late`
  line, so nothing is scheduled further ahead than the lookahead: a step or two in flight, and a
  tempo change or stop takes effect at the next step not yet sent. A bundle over macOS's
  9216-byte UDP ceiling (`MAX_BUNDLE_DATAGRAM`, `osc/encode.ts`) goes out as several at the same
  timetag, and the scheduler keeps at most `MAX_SCHEDULED_BUNDLES` (1024) datagrams queued, under
  scsynth's 2048. Timing is proven by onset-spacing tests on real SC
  (`perform/scheduler.integration.test.ts`, `perform/arp.integration.test.ts`), never by watching
  stdout.
- **Pending voices** (`engines/voice-manager.ts`). A scheduled voice is `pending` from its
  `/s_new` until its `/n_go`. A message to a node scsynth hasn't made yet fails ("Node not
  found") and leaves the note stuck, so a release or steal of a pending voice is itself scheduled,
  at or after its start. A scheduled note-on counts the cap at its start time. Every engine def
  writes its bus with `OffsetOut.ar`, so a scheduled onset lands on its exact sample (`Out.ar` is
  only block-accurate, up to 63 samples early).
- **CmdPeriod and scheduled notes.** CmdPeriod's `/clearSched` drops every queued bundle, and a
  voice whose `/s_new` it dropped never sends `/n_go` or `/n_end`. So sclang tells Node first: a
  `CmdPeriod.add` sends `/usyn/cmdperiod [token, era]` before the `/clearSched`
  (`lang/bootstrap.ts`), the session emits `cmdPeriod`, and the rack stops the arp without
  sending anything and marks the voices spawned so far (`VoiceManager.cmdPeriod`). On the rebuilt
  tree it forgets the marked ones that never started (`dropUnstarted`); one spawned after the mark
  still plays. Panic in the app stops the arp before its CmdPeriod, so no step lands between the
  `/clearSched` and the rebuild (`packages/app/src/main/instrument-host.ts`).
- **CmdPeriod and the mix** (#97). CmdPeriod frees every insert, return and modulation node with
  the rest of the tree. The rack keeps their state, so on the rebuilt tree (a new `usyn-master`
  id) it spawns each strip's inserts in slot order, the returns' and the master's chains, the three returns and the duck detector, the modulators, the macro knobs and
  every assignment again, re-sends the strips and the master section, and re-maps what an
  assignment targets. An effect `/s_new` the rack sent just before it heard of the CmdPeriod can
  still reach scsynth after the rebuild and land on the new tree, where the rack no longer knows
  it. Effect node ids only grow, so the rack takes one when the CmdPeriod begins, asks scsynth
  for the synths in MODULATION, STRIPS and RETURNS once the tree is back (`/g_queryTree`,
  `RackPort.synthsIn`) and frees any effect node with an older id (`#freeStrays` in
  `engines/rack.ts`). `engines/mix-proof.integration.test.ts` runs the whole mix at once: seven
  strips with the four heaviest inserts each, the GVerb and ping-pong delay returns, the master
  section and the modulation, a CmdPeriod under a held note, a stray insert, and scsynth's CPU
  against the budget #85 measured. The Bench does the same for BENCH_GROUP: its CmdPeriod handler
  takes a marker id from `effectNodeIds`, and after the patch is respawned on the new master it
  frees every synth in BENCH_GROUP with an id below the marker (`#freeStrays` in `bench/bench.ts`).
- **The clock** (`sc-core/src/perform/clock.ts`, #55). In the app, main owns one clock
  (`InstrumentHost`), the rack's arp steps on it, and its step times are on the scheduler's time
  base, so nothing is converted. The renderer only follows MIDI clock and sends main the fit
  (see Playing). Main sends the window a `clock` event at each beat and on any change, and a `clockOut` event (the pulse grid on the page's time base) for MIDI clock out; both stay
  off the MCP broadcast, and the MCP reads the clock with `synth_clock`. `Clock` and `Scheduler`
  are the seam the sequencer steps on too (`perform/sequencer.ts`).
- **Engine SynthDefs** are a generated NamedControl preamble (one control per catalog
  param) plus a hand-written body; the session installs them in one eval after
  `/usyn/ready`, then `/sync`s from Node before it reports ready. Failures are listed by
  name (`session.synthDefFailures`), not a boot timeout. The preamble declares `glide` and
  `glideFrom` before `freq` and hands the body `freq` already lagged (`GLIDE_LAG`): a `VarLag`
  on the note number that starts at `glideFrom` when the rack sets one, the engine's last note.
  It has to be a control, since a new synth reads its lag's start once, at its first block, after
  every message of its bundle. A def must compile under 16 383 bytes (`MAX_SYNTHDEF_BYTES`;
  `npm run smoke` prints each one's size).
- **Ports:** scsynth scans from 57117 (57110 left for a user-launched SC IDE); sclang gets
  an explicit port from 57200+; local UDP is always ephemeral (never 57120 — that's
  sclang's own default port); the WS control server tries 47110 (a hermetic
  `USYN_APP_SUPPORT_DIR` instance listens on an ephemeral port only, leaving 47110 to the
  user's app), and the lockfile at
  `~/Library/Application Support/ultimate-synthesizer/run/control.json` is the source of
  truth. WS upgrades require the lockfile token and reject any browser `Origin`. The control
  surface's server, while an iPad is in use, listens on **47111** on the cable's address only
  (never another port; Security notes).
- **Sessions side by side** (the app beside a headless MCP, two app instances, two test
  runs): each session leases its scsynth port, with a lock file per port kept until the
  session is disposed (`sc-core/src/server/port-lease.ts`). So two sessions never pick one
  port, even while the first one's scsynth is still starting. Every session of a user shares
  one lease dir, `~/Library/Caches/ultimate-synthesizer/port-leases` (`~/.cache/…`
  elsewhere), whatever its support dir, `TMPDIR` or `HOME`: the home dir comes from the user
  database (`os.userInfo()`), not from the environment (#40). It is not in `/tmp`, where
  another user could create the name first. The dir must be a real dir (no symlink), ours,
  mode 0700, or every lease is refused; lease files are created exclusively, mode 0600. The
  unit tests use a lease dir of their own (`tests/setup/test-port-lease-dir.ts`); `npm run
  smoke` uses the real one. sclang boots only the scsynth it starts on that port: never `Server.boot`,
  whose ping `/quit`s whatever already answers there and boots again. If its scsynth ends
  before the boot is done (its port was taken), sclang says so with `/usyn/bootfailed` and
  the boot fails at once, adopting nothing. One live session per run dir (`run/session.lock`);
  the stale-pid reaping at boot kills a listed pid only while it still runs the sclang or
  scsynth binary and started no later than `pids.json` was written (`killStalePids`,
  `isOurScProcess` in `sc-core/src/session.ts`).
- **Renderer crash** (`packages/app/src/main/ipc.ts`, `recoverWhenRendererGone`): main
  releases the notes the window was playing, lifts the pedals it left down and centres the
  bend. It stops sending to the dead frame, but keeps numbering events, so the new page's
  snapshot covers what it missed, and reloads the window. Events flow again once the new page
  starts navigating, and main logs `[usyn] the window's page is back: N events held back while
  its renderer was gone, 0 sent to it`. At most 2 automatic reloads in 60 s; one more crash
  asks with a Reload/Quit dialog (`main/reload-prompt.ts`). Nothing is reloaded after a clean
  exit or once the app is quitting.
- **Quit** (`packages/app/src/main/quit-sequence.ts`, `index.ts`): the first `will-quit` runs
  the quit sequence (save settings, close the control server, dispose SC and flush the engine
  store) under one 15 s deadline (`QUIT_DEADLINE_MS`). Past it the app exits anyway and logs
  the step it cut. `quitOnce` holds any `will-quit` that comes while the sequence runs (a
  second ⌘Q, another `app.quit()`), so none exits early. The crash dialog never cuts it short:
  an answer given once the app is quitting does nothing.

## Security notes

The control channel between Node and sclang (Node's commands to sclang and sclang's replies)
resists attacks from other users' processes and from the network: they can't share its
ports, sniff it or read its token. It is **not** protected against code running as you.
**scsynth's command port is not protected:** any local process, under any user, can command
scsynth: play sound, feed Node meters and status of its choosing, and quit it. Since #37,
the file commands of this app's scsynth reach only the app's audio dir, and the only UGen
plugins it loads are SuperCollider's core ones, none of which opens a file. So nothing that
this app's scsynth can write is read as code or config by sclang or scsynth. **A scsynth
of yours that runs without `-P` is not confined that way.** Code you evaluate can boot one
(`Server.local.boot`), and so can the SuperCollider IDE. While one runs, any local user can
use it to write any file you can write, files that this app loads at its next boot
included (see "Not protected: a scsynth of yours without `-P`" below). What is checked and
what is not:

- **Node → sclang.** Every control message (`/usyn/evalfile|record|shutdown`) carries a
  random token as its first argument. sclang's control OSCdefs act on a message only if
  that token matches and the datagram comes from Node's own socket
  (`127.0.0.1:<nodePort>`, the OSCdef `srcID` filter). The token is drawn afresh on
  every boot, including crash reboots.
- **sclang → Node.** Node accepts sclang's replies (`/usyn/scsynthpid|ready|bootfailed|eval|master|recstarted|recdone|serverdied`)
  only from `127.0.0.1`, only from the port sclang proved it holds, and only with the
  current boot's token as the first argument. Replies and meters from scsynth are accepted
  from the scsynth address and port only. That check proves which socket sent a datagram,
  not what it says: anyone who can command scsynth (see below) can make scsynth itself send
  Node replies of their choosing, such as `/usyn/meter`, or a `/status.reply` carrying
  their own numbers.
- **A dead scsynth's port is not trusted.** If scsynth dies while sclang lives, sclang
  reports it with a token-verified `/usyn/serverdied`. Node then stops polling scsynth's
  old port, sending to it and accepting from it, and fails any request still waiting on it.
  That includes the voice handles taken before the death: they go silent. A report that
  arrives once the session is ready sends it `crashed`. The app and the MCP replace a
  crashed session the next time it is booted or used. A report that arrives during a boot,
  after `/usyn/ready`, fails that boot, so the session never reports ready (a crash-reboot
  ends `crashed`). Until the report arrives (4.7 ms after a `SIGKILL` in one
  integration-test run), a process that binds the freed port first is still taken for
  scsynth.
- **sclang's port is learned, not assumed.** When its `-u` port is taken, sclang silently
  binds one of the next nine. Node learns the real port from the token-verified
  `/usyn/ready` and sends nothing to sclang before that. A boot that fails or times out
  before `/usyn/ready` kills sclang without the graceful `/usyn/shutdown`. That way the
  token never reaches whoever holds the requested port.
- **sclang can't be bound to loopback.** SuperCollider 3.14.1 has no bind-address option
  (`sclang -h` offers only `-u <port>`). sclang listens on all interfaces
  (`*:<langPort>`), and scsynth inherits that socket and keeps it after sclang dies.
  scsynth's own port binds `127.0.0.1`. A sender on the network needs both the token and
  Node's source address. The token itself only ever travels over loopback.
- **Not protected: scsynth's command port.** `127.0.0.1:<scsynthPort>` accepts every OSC
  command from any local process of any user, with no token. scsynth has no UDP
  authentication: its `-p` session password applies to TCP only, and this app talks to it
  over UDP. Such a process can:
  - load and start its own synths (`/d_recv`, `/s_new`), including after `usyn-master`,
    where the limiter no longer guards your speakers;
  - free or change the master and every other node (`/n_free`, `/n_set`), or stop scsynth
    (`/quit`);
  - make scsynth send Node messages of its choosing through a `SendReply` synth (any
    command name; replies go to every notified client, Node included), such as
    `/usyn/meter` or a `/status.reply` whose numbers Node takes as scsynth's status;
  - use every core UGen, the UI ones included. Those read the pointer position, the mouse
    buttons and which keys are down (`MouseX`, `MouseY`, `MouseButton`, `KeyState`), and a
    `SendReply` synth can send what they read back to the process. Whether macOS asks for
    a permission before `KeyState` can read keys was not checked;
  - read and write files, but only in the app's **audio dir**,
    `~/Library/Application Support/ultimate-synthesizer/audio/` (see the next point). There
    it can still write any bytes (`/b_alloc`, `/b_setn`, then `/b_write` with header
    format `raw`). So it can replace or add recordings and sample copies, and fill the
    disk.
- **scsynth's files are confined to the audio dir.** scsynth runs with
  `-P <support dir>/audio/`, which confines every file command (`/b_write`, which
  recording uses, `/b_read`, `/b_readChannel`, `/b_allocRead`, `/b_allocReadChannel`,
  `/d_load`, `/d_loadDir`). scsynth doesn't refuse a path outside that dir. It puts the
  dir in front of the path and drops every `..`, so the result names nothing that exists
  and the command fails. Its check is a plain string prefix, so the dir is passed with a
  trailing slash. Without it, a sibling such as `audio-x/` would pass. The audio dir holds
  only `recordings/` and the sampler's copies of sample files. Nothing in it is read as
  code or config: the run files (bootstrap, eval scratch file, generated conf, pids,
  control lockfile) and `settings.json` all live outside it. scsynth can't read a sample
  where it lies, SuperCollider's bundled `a11wlk01.wav` included, so the sampler copies a
  sample into the audio dir before it loads it. A copy already there is reused only if
  it is a regular file whose bytes hash to its name; anything else under that name is
  replaced. Copies nothing plays are removed once untouched for 10 minutes.
- **scsynth loads the core UGen plugins only.** `-P` confines scsynth's own file commands.
  It does not confine a plugin: a plugin is native code inside scsynth and can open any
  file you can. sc3-plugins' `FeatureSave` is one example. Its `createfile` unit command
  opens the path it is given for writing, with no check. So scsynth runs with
  `-U <core plugins dir>`, the install's own plugins, which is `Contents/Resources/plugins`
  in SuperCollider.app and is derived from sclang's path. A `-U` dir is exclusive. With it,
  scsynth loads no plugin from the system Extensions dir
  (`/Library/Application Support/SuperCollider/Extensions`, where sc3-plugins usually
  lives), from the user one or from `SC_PLUGIN_PATH`, whatever the environment says. None
  of the core plugins imports a function that opens a file. `DiskIO_UGens` (`DiskIn`,
  `DiskOut`) reads and writes only sound files that `/b_read` or `/b_write` opened, and
  `-P` checks those. The engines use core UGens only (D4). An engine that needed another
  plugin would need its dir added to `-U`, and with it that plugin's code trusted.
- **sclang loads nothing that another user can plant through this app's scsynth.** Before
  #37, a write through this app's scsynth could plant code that this app's sclang ran at
  its next boot, and that code had the whole Node↔sclang channel, token included. Each
  place found is now either one that sclang no longer loads from (listed here), or one
  that this app's scsynth can't write (see "What is left"). A scsynth of yours without `-P`
  can still write the latter (see "Not protected: a scsynth of yours without `-P`"):
  - **Class files.** The generated `sclang_conf.yaml` sets `excludeDefaultPaths` and names
    the core `SCClassLibrary` dir as its only include path. sclang compiles no class from
    the user Extensions dir (`~/Library/Application Support/SuperCollider/Extensions`) or
    the system one (`/Library/Application Support/SuperCollider/Extensions`, which may be
    writable by you). The engines use core UGens only, so sc3-plugins' classes aren't
    needed either.
  - **Startup files.** `-D` (daemon mode) does not skip the user's startup files. At every
    boot, sclang runs `startup.scd` from `Platform.userConfigDir`, plus a deprecated
    `startup.rtf` from `Platform.userAppSupportDir`. It also *executes* `archive.sctxar`
    from `Platform.userAppSupportDir`, because `Archive.read` loads it as code. The two
    dirs are `$XDG_CONFIG_HOME/SuperCollider` and `$XDG_DATA_HOME/SuperCollider` when those
    variables are set, and under `HOME` only when they are not. So sclang runs with
    `HOME=<support dir>/run/sclang-home`, which is emptied before every boot, and the app
    removes `XDG_CONFIG_HOME` and `XDG_DATA_HOME` from sclang's environment as well as
    replacing `HOME`.
  - **scsynth's SynthDefs.** scsynth inherits sclang's environment. At boot it loads
    SynthDefs from the user's `synthdefs` dir, or from the dirs in `SC_SYNTHDEF_PATH`
    instead. The user dir follows `XDG_DATA_HOME` and `HOME`, so it resolves into the empty
    sandbox. The app also removes `SC_SYNTHDEF_PATH` from sclang's environment. It removes
    `SC_PLUGIN_PATH` as well, though `-U` already overrides that one (see the point above).

  Those four variables and `HOME` are the only ones SuperCollider 3.14.1 itself reads
  from its environment, apart from JACK port names on Linux.

  What is left: sclang still runs `/Library/Application Support/SuperCollider/startup.rtf`
  if one exists and compiles every class in the core `SCClassLibrary` dir, and scsynth
  loads every plugin in the core plugins dir. Whoever can write any of those dirs can put
  code into sclang or scsynth. On the machine this was checked on, all three are
  `drwxr-xr-x` and owned by the user who installed SuperCollider:
  `/Library/Application Support/SuperCollider` with group `admin`, and
  `SuperCollider.app/Contents/Resources/SCClassLibrary` and `…/Resources/plugins` with
  group `staff`. So only that user and root can write them, and this app's scsynth (`-P`)
  can write none of them. A scsynth without `-P` that runs as that user can write all
  three, for any local user (see the next point, "Not protected: a scsynth of yours without
  `-P`"). Variables that SuperCollider doesn't read itself still pass from whatever starts
  the app to sclang and scsynth, such as `QT_PLUGIN_PATH`, which the Qt libraries sclang
  links read. Another user can't set them. (`DYLD_*` doesn't reach the loader: both
  binaries use the hardened runtime without the entitlement that would allow it.)

  Code you evaluate (`sc_eval`, the Code drawer) runs under the same rules, except in a
  server it boots itself, which has no `-P` (see the next point). `~` expands to
  `run/sclang-home`, and `Buffer.read` on this app's server of a file outside the audio dir
  fails, so copy the file into the audio dir first.
- **Not protected: a scsynth of yours without `-P`.** Any scsynth you start without `-P`
  counts, whether by hand, from another app or from an sclang other than this app's. Two
  you are likely to run: a server that code you evaluate boots itself, such as
  `Server.local.boot` in `sc_eval` or the Code drawer, and the server that a SuperCollider
  IDE you run yourself boots (`s.boot`, port 57110). Both start with SuperCollider's
  default options: no `-P` and no `-U`, so they also load plugins from the system
  Extensions dir. Their command ports take OSC from any local process of any user, as this
  app's does. So while one runs, any local user can write any bytes, as you, to any file
  you can write (`/b_alloc`, `/b_setn`, then `/b_write` with header format `raw`). A
  server that this app's sclang boots inherits the sandboxed `HOME`, but that only moves
  `~`: an absolute path is written where it points. Among the files it can write are ones
  this app loads at its next boot: `/Library/Application Support/SuperCollider/startup.rtf`,
  which sclang runs; a new `.sc` file in the core `SCClassLibrary` dir, which sclang
  compiles; and a new `.scx` in the core plugins dir, which scsynth loads
  (`disable-library-validation` lets it load a plugin that SuperCollider didn't sign). So
  the path #37 closed, another user's code in this app's sclang with the Node↔sclang
  token, is open again while such a server runs. Quitting the server stops new files from
  being planted through it, but not a file already planted: that one runs at every boot of
  this app until someone deletes it. The same writes reach everything else you own as well,
  such as your shell's startup files and `~/Library/LaunchAgents`.
- **Not protected: another process running as you.** It can bind `127.0.0.1:<langPort>`
  with `SO_REUSEADDR` next to sclang's wildcard socket. From then on it receives every
  datagram Node sends to sclang, token included, and sclang receives none. It can also send
  replies from `<langPort>` that pass every check on the Node side. In the same way, it can
  bind the wildcard address on Node's or scsynth's port and send datagrams that appear to
  come from them. That passes the `srcID` filter and Node's scsynth check, although it
  cannot receive those sockets' traffic. If it is not sandboxed, it can also just read the
  token from `run/bootstrap.scd` under
  `~/Library/Application Support/ultimate-synthesizer/`.
- **Another user can't attack the channel directly.** XNU refuses these co-binds across
  users for non-root processes, `~/Library` is `0700`, and capturing loopback traffic needs
  root by default (`/dev/bpf*` is `root`-only unless a packet-capture tool has opened it
  up). So another user can't intercept the Node↔sclang channel or read the token
  *directly*. Nor can they get there through this app's scsynth any more. Its file commands
  stay inside the audio dir, which nothing reads as code. It loads no plugin that opens
  files. And nothing it can write is read as code or config by sclang or scsynth (see
  above). They still can through a scsynth of yours without `-P`, while one runs (see "Not
  protected: a scsynth of yours without `-P`" above).
- **What the per-boot token limits.** A token stolen during one boot stops working at the
  next boot. It can't forge the next boot's `/usyn/ready`, so it can't pick the scsynth pid
  that the session's `dispose()` kills, or point Node's scsynth traffic elsewhere.
  Rotation doesn't stop the interception itself. Nor does it stop code running inside
  sclang, which sees every boot's token.

Evidence: `docs/research/sc-reply-facts.md` on the `research/sc-reply-facts` branch, the
review notes on issues #5, #36 and #37, and `scsynth -h` (SuperCollider 3.14.1) for `-p`
and `-P`. `-P` was checked against scsynth's source
(`allocAndRestrictPath` in `server/scsynth/SC_SequencedCommand.cpp`, tag `Version-3.14.1`)
and by experiment. A raw `/b_write` of `Hi!\n` outside the dir fails with "No such file or
directory", and its re-rooted path appears in the error. Without the trailing slash, the
same write into a sibling dir succeeds. `-U` was checked against scsynth's source
(`initialize_library` in `server/scsynth/SC_Lib_Cintf.cpp`, same tag). A supplied plugin
path "is exclusive". Without one, scsynth loads its Resources `plugins` dir, both
Extensions dirs and `SC_PLUGIN_PATH`. sclang passes each `-U` dir through
`formatPathForCmdLine` (`Platform.sc`), which escapes spaces only, so the app
backslash-escapes every other shell character itself. `nm -u` was run on each scsynth
plugin in `Contents/Resources/plugins`. None imports a symbol that opens, creates, links,
renames, removes or truncates a file: no `open`, `fopen`, C++ file stream, `opendir`,
`mkstemp`, `link`, `rename`, `unlink`, `mkdir`, `chmod` or `truncate`. `DiskIO_UGens`
imports only `sf_readf_float`, `sf_writef_float` and `sf_seek` for file I/O. `UIUGens`
imports `NSEvent`, `CGEventSourceKeyState` and `CGDisplayBounds`. sc3-plugins'
`FeatureSave.scx` imports `fopen` and `fwrite`, and its source
(`source/SCMIRUGens/FeatureSave.cpp`) opens the `createfile` argument in mode `wb+`. The
hardening test runs on a machine with sc3-plugins in the system Extensions dir. It boots
scsynth with a copy of the core plugins under a dir whose name has a space and an
apostrophe. `lsof` shows every plugin scsynth has mapped coming from that copy, and every
engine SynthDef instantiates. `src/session.integration.test.ts` checks that a default boot
gives scsynth the install's own plugins dir. For what sclang loads, sclang 3.14.1 was started
with this app's flags (`-D -u <port> -l <generated conf>`) and `HOME` pointed at a scratch
dir holding a marker `startup.scd`, a marker `archive.sctxar` and a marker Extensions
class. With the old conf (`includePaths: []`), all three ran, and 3372 classes compiled
(sc3-plugins included). With `excludeDefaultPaths` plus the class library, 2264 classes
compiled and the class was gone, but both startup files still ran. Only the separate
`HOME` stops those, and only with the XDG variables removed. With `XDG_CONFIG_HOME` and
`XDG_DATA_HOME` pointed at a second planted tree, that tree's `startup.scd` and
`archive.sctxar` both ran under the sandboxed `HOME`. SuperCollider reads them first
(`SC_Filesystem_macos.cpp`, tag `Version-3.14.1`). The list of variables comes from every
`getenv` in SuperCollider's `common/`, `lang/`, `server/` (scsynth and its plugins) and
`QtCollider/` sources at that tag, and every `.getenv` in its class library. For both
binaries, `codesign -dv` shows the hardened runtime flag, and
`codesign -d --entitlements -` lists no `allow-dyld-environment-variables`.
`src/session.hardening.integration.test.ts` checks all of this against real SuperCollider,
both plants included. `src/session.test.ts` checks that sclang starts without any of the
four variables. `sclang -h` describes `-D` as "Enter daemon mode". For a scsynth without
`-P`: in the 3.14.1 class library, `ServerOptions` (in `Server.sc`) defaults
`restrictedPath` and `ugenPluginsPath` to nil, and `asOptionsString` passes `-P` and `-U`
only when they are set. `Server.local` is built with those defaults, on port 57110.
`OSXPlatform.startupFiles` lists `startup.rtf` in both `Platform.systemAppSupportDir` and
`Platform.userAppSupportDir`, and `Platform.loadStartupFiles` loads each one that exists.
A scsynth started without `-P` from a terminal, on the machine this was checked on, created
a file with a raw `/b_write` (reply `/done`) in each of
`/Library/Application Support/SuperCollider`, the core `SCClassLibrary` dir and the core
plugins dir, the last two inside SuperCollider.app. The probe files had names that
nothing loads, and were removed. `codesign -d --entitlements -` lists
`disable-library-validation` for scsynth. Booted with `-U` on a dir holding a plugin that
carries only the linker's ad-hoc signature, scsynth ran that plugin's `load`.

### The Mac window's page

The window's built page carries a Content-Security-Policy as a `<meta>` tag (`packages/app/src/main/renderer-csp.ts`, added by a Vite plugin to `index.html` only and only in a build, so the dev server is untouched): scripts, workers, fonts and everything else from the page's own files only, pictures from the page or `data:`, styles from the page plus inline style attributes, and no connections, plugins, forms, base or frames at all (the window reaches main over IPC; the iPad's page keeps its own policy from the surface server).

### The control surface (the iPad's page)

The surface (#98) is a second server in the app's main process, separate from the MCP's
control server, which is unchanged (`127.0.0.1`, header token, any `Origin` refused, no
meters or clock beats). What it does and doesn't protect:

- **Off means no listener.** The server exists only while an iPad is on the cable *and* you
  said Yes on the Mac (or that iPad is remembered with **Always**). It closes when the iPad is
  unplugged, when you click Stop, and at quit.
- **One address, one port.** It listens on the cable's link-local IPv4 address only
  (`169.254.x.x`, a point-to-point link between the Mac and that iPad), never `0.0.0.0`, on
  port 47111. If the port is taken it does not try another: the notice says the link could not
  start. The address is taken from the interface the USB registry lists under the iPad; when
  the registry lists none, from the one link-local interface that appeared with the iPad, and
  if that is ambiguous the surface does not start.
- **Host and Origin are checked exactly.** Every request's `Host` must be that address or the
  Mac's `.local` name, with the port. An `Origin`, when sent, must be the same origin; the
  socket and the pairing claim require one. A page from another site, in Safari on the iPad or
  in a browser on the Mac, is refused, and so is a DNS-rebinding name.
- **A browser is known by a cookie.** Pairing sets an `HttpOnly`, `SameSite=Strict`,
  host-only cookie holding 32 random bytes. The Mac stores only its SHA-256, in
  `surfaces.json` (mode 0600, in the support dir, never the audio dir), next to the iPad's USB
  serial. Forgetting an iPad in Settings closes its sockets at once.
- **Pairing is approved on the Mac.** An unknown browser gets a pairing-only socket: no
  state, no events, one request. It puts a 4-digit code on both screens and waits (60 s) for
  **They match** on the Mac. Only one pairing runs at a time. The approval gives that socket
  a single-use ticket, which the page trades for the cookie.
- **An allowlist, enforced in main.** `surface-policy.ts` classifies every IPC channel, engine
  op, preset action and event kind (`satisfies Record<…>`: a new one fails the typecheck until
  it has a row). A surface reaches engine params, the mix, modulation, the performance strip,
  the clock, presets (list, load, Init, save), engine select, Stop all, the mod wheel and the
  master level. It never reaches `eval`, the post log, notes, pitch bend, MIDI learn, sample
  paths, the Sampler's slices (the `slices` op is the Mac's), boot/quit, recording, settings or
  the surface's own switch. The server's host type
  does not contain those methods.
- **What crosses to the iPad is projected.** No eval'd code (`lastEval`), no post log, no
  scope frames, no device notice. A storage notice keeps its kind and loses its path, the
  rack's sample records keep the name (and a waveform's peaks, plain numbers) and lose the
  path, the Sampler's slices cross as the numbers they are, and a host error's text never
  crosses: the page hears "failed" and the detail goes to the app's log.
- **Not protected: the link is plain `http` and `ws`.** Anything that can read the cable's
  traffic reads the cookie and the parameters. That is accepted for a cable between two of
  your own devices; it is why the surface never listens on Wi-Fi, which would need TLS and a
  certificate installed on the iPad first.
- **Not protected: code running as you, on either device.** A process on the Mac can read
  `surfaces.json`'s hashes but not the tokens; it could, like any local process, connect to
  the surface with a forged `Origin` and ask to pair. So can an app on the iPad. It then
  holds the one pairing slot (the real page sees "busy") and the Mac shows *its* code. **Click
  They match only when the iPad's Safari shows the same four digits.** A browser you approve
  can do everything the allowlist allows, for as long as it is remembered.
- **Cookies are not port-isolated.** Another server on the Mac, on the same address and a
  different port, would be sent the cookie by Safari. Nothing else of this app listens on the
  cable's address.

Checked: `packages/app/src/main/surface/*.test.ts` (the refusals, the pairing's races, the
file's mode and hash, the keepalive), `packages/app/src/shared/surface-policy.test.ts`, and
`npm run smoke:app`'s surface clause.

## Roadmap

The **engine pack** ([#192](https://github.com/Asdisarson/ultimate-synthesizer/issues/192)) added the Vowel, Drum, Organ and FM 4 engines, the rotary insert, hard sync on Subtractive and the grain lock on Granular: eleven engines in all.

**P2**, the seven engines and the instrument-first UI described above, is on `main` (wayfinder
map [#1](https://github.com/Asdisarson/ultimate-synthesizer/issues/1), PR
[#42](https://github.com/Asdisarson/ultimate-synthesizer/pull/42)). The **performance layer**
(transpose, scale lock, chord mode, the arp, voice modes and glide, the clock, the performance
strip and the MCP mirror) is on `main` (wayfinder
map [#43](https://github.com/Asdisarson/ultimate-synthesizer/issues/43), PR
[#66](https://github.com/Asdisarson/ultimate-synthesizer/pull/66)); the Logic-over-IAC probe
([#59](https://github.com/Asdisarson/ultimate-synthesizer/issues/59)) tunes the MIDI clock
follower.

**P3**, the step sequencer, is built on the same `Clock` and `Scheduler` the arp steps on (map
[#120](https://github.com/Asdisarson/ultimate-synthesizer/issues/120): the pattern model and runtime, param
locks, the bank and chain, record and Keep, the metronome and count-in, MIDI clock out, the `seq`
request and `synth_seq`, the Sequencer view and the iPad's transport row) and is on `main`. PR
[#241](https://github.com/Asdisarson/ultimate-synthesizer/pull/241) brought the groundwork (glossary,
multitimbral play, Sampler slices, the pattern model and runtime, param locks); the rest came in
later PRs: the pattern bank and chain (#251), MIDI clock out (#252), record, Keep and the stored bank
(#254), the metronome and the `seq` request (#255), the Sequencer view (#256), the iPad's transport row
(#257) and the proof on real SuperCollider (#258).

Next: **P4** modular patch editor
→ **P5** live-code pane (CodeMirror; the Code drawer's editor is a plain text area today),
plus workstation views (server dashboard, node tree, buffer manager) along the way. A live
spectrum/scope landed in #38. It shows only when the window leaves room beside the panel
(not at 1280×800), and not on Sampler and Granular. The Scope view on the rail shows both
at any size: the waveform over the spectrum (20 Hz to 20 kHz). The waveform locks to the
note: when the sound has a steady pitch it shows two cycles of it, measured from the sound
itself (`lib/scope-view.ts`, `findPeriod`), from about 70 Hz up at 48 kHz (two cycles and a
stable start must fit the 2048-sample capture); a lower note, noise or a drum gets the fixed
21 ms. Its list picks what is read: the output, or one engine's voices before its inserts,
strip, sends and the master (`usyn-scope-tap-bus` at the head of STRIPS). The pick is the
window's, never stored. Frozen, it watches nothing and costs nothing.
