# ultimate-synthesizer

A SuperCollider workstation: one live instrument that the Electron app and the MCP server both play, with a performance layer between the notes people play and the voices that sound.

## Language

### The instrument

**Engine**:
One synthesis type: its SynthDef(s), its param schema and its presets.
_Avoid_: Synth, patch, instrument

**Instrument**:
The whole live SuperCollider session that every engine plays in.
_Avoid_: Engine, synth, server

**Vowel**, **Drum**, **Organ**, **FM 4**:
The engine pack's four engines, by the names on the rail (ids `vowel`, `drum`, `organ`, `fm4`): three formant peaks morphing through the vowels; six drum pieces; nine drawbars and a key click; four operators in eight algorithms.
_Avoid_: Formant engine, drum machine, Hammond, DX

**Piece**:
One drum of the Drum engine (kick, snare, closed hat, open hat, tom, clap): its own SynthDef, Tune and Decay.
_Avoid_: Drum voice, instrument, sample

**One-shot**:
A voice that ends by its own envelope and ignores the key's release, as every piece does.
_Avoid_: Trigger, hit (for the voice)

**Kit** (the Drum's):
The Drum's Map setting where each key plays a piece, the same in every octave; the other setting, Pitched, plays one piece in pitch on every key.
_Avoid_: GM map
See also: **Kit** (the Sampler's), a different thing.

**Drawbar**:
One of the Organ's nine levels, named by its footage (16' to 1'): a sine partial at a fixed multiple of the note.
_Avoid_: Partial, stop, slider

**Operator**:
One of FM 4's four sines, with its own ratio, level and envelope; it is a carrier (heard) or a modulator (it moves another's phase), by the algorithm.
_Avoid_: Oscillator, op

**Algorithm**:
Which FM 4 operators modulate which, and which are heard: one of eight, read when a note starts.
_Avoid_: Routing (in the UI), mode

**Hard sync**:
Subtractive's Sync switch: each oscillator copy is a saw restarted at the note's pitch while running faster, so the note stays and the tone sweeps.
_Avoid_: Oscillator sync, sync (alone, beside the clock's sync)

**Lock** (grains):
Granular's switch that starts the grains at the note's own frequency instead of at Density.
_Avoid_: Sync (the grains'), pitch lock

### Playing

**Live note**:
A note-on or note-off from a source (musical typing, a MIDI input, the MCP playing a key), which passes through the note pipeline and sounds when it arrives.
_Avoid_: Key press, event

**Scheduled note**:
A note sent ahead of time to sound at an exact moment on the clock, as the arp's steps and a track's steps are; live notes and phrases sound when they are sent.
_Avoid_: Queued note, future note

**Phrase**:
A timed list of notes the MCP sends as one score, which plays as written, bypassing the note pipeline.
_Avoid_: Sequence, pattern, live note

**Typing layout**:
Which computer key plays which note in musical typing: Piano, Wicki-Hayden or Fourths. The keyboard layout only names the keys.
_Avoid_: Keyboard layout, key map

**Chord pad**:
Shift and a digit, 1 to 8: one press plays the Chord pill's voicing on that degree of the Scale pill's scale, past the chord stage.
_Avoid_: Chord key, chord mode

**Hold**:
The typing mode where a key stays on after its key-up until the same key is pressed again.
_Avoid_: Latch

**Sostenuto**:
A pedal (CC66) that keeps ringing only the notes of its source sounding as it goes down.
_Avoid_: Sustain

**Soft pedal**:
A pedal (CC67) under which a new note of its source plays at a share of its velocity, the soft depth.
_Avoid_: Una corda

**Velocity curve**:
How a MIDI input's key velocity is shaped before it sounds: Soft, Linear, Hard or Fixed. One global setting, kept with the hardware setup.
_Avoid_: Velocity sensitivity

### The performance layer

**Performance block**:
One engine's performance settings as its preset stores them: voice mode, glide, scale lock and the stepped wheel, chord mode and arp. Tempo, clock source and transpose are global, never in a preset.
_Avoid_: Perform settings, performance preset

**Note pipeline**:
The ordered stages a live note passes through between the engine command channel and the voice manager.
_Avoid_: Chain, effects chain, processor

**Transpose**:
The note pipeline's first stage: a global shift of every live note by whole semitones (±24); phrases play as written.
_Avoid_: Octave shift, pitch shift

**Scale lock**:
The stage that snaps notes to a key and scale.
_Avoid_: Quantizer, key lock

**Stepped wheel**:
The bend wheel under scale lock moving each sounding note by whole degrees of the scale, up to two either way, each note to its own.

**Chord mode**:
The stage that expands one note into a voicing.
_Avoid_: Chord memory, harmonizer

**Arp**:
The stage that turns held notes into a timed sequence on the clock.
_Avoid_: Arpeggio, sequencer

**Arp pattern**:
The arp's row of up to sixteen cells that play, rest or tie, each optionally accented; it cycles under the arp's steps and decides only which of them sound. Always two words: a bare "pattern" is the sequencer's.
_Avoid_: Pattern, arp rhythm, gate row

**Held set**:
The notes the arp steps over: the keys every source holds, after chord expansion, in press order, plus the latched ones; the sustain pedal never keeps a key in it.
_Avoid_: Arp buffer, note list

**Division**:
The length of one step, of the arp or of a track, as a note value, from a whole note to a thirty-second, straight, triplet or dotted.
_Avoid_: Step size, resolution

**Swing**:
How late every second step falls, from even (50 %) to a hard shuffle (75 %).
_Avoid_: Shuffle, groove

**Latch**:
The arp keeps running after the keys are released.
_Avoid_: Sustain

**Clock**:
The tempo source the arp and the sequencer step on: internal tempo, or MIDI clock in.
_Avoid_: Transport, timer, metronome

**MIDI clock out**:
The internal clock sent to one chosen MIDI output as 24 pulses a quarter note, with Start and Stop, so another device follows the app's tempo. The hardware setup's, never a preset's.
_Avoid_: MIDI sync, clock send

**Voice mode**:
How an engine allocates voices to notes: poly, mono or legato.
_Avoid_: Play mode, polyphony mode

**Roll**:
A change of an engine's unlocked knobs in one go, from a seed: a Mutate (a nudge around where they are) or a Randomize (anywhere in their safe ranges). Back undoes the last one.
_Avoid_: Dice, shuffle, random patch

**Roll lock**:
A param group kept out of an engine's rolls; the Envelope and the Amp are locked until unlocked.
_Avoid_: Freeze, pin, protect

**Unison**:
How many detuned copies of its oscillator one voice of the subtractive or wavetable engine stacks (one to seven); a copy is not a voice.
_Avoid_: Unison voices, supersaw, stack size

**Lag**:
An engine's own knob (the param `slew`): how long a move of any of its continuous knobs takes to arrive in a sounding voice, 1 ms to 2 s. It hides a controller's steps when short and glides when long; saved with the preset. Pitch is not under it: that is **Glide**.
_Avoid_: smoothing, slew (the param id only), portamento

**Glide**:
The pitch slide time from one note to the next on an engine: a sounding voice sliding to its new note, or a new voice sliding in from the engine's last note.
_Avoid_: Portamento, slide

**Performance strip**:
The row of summary pills over the keyboard strip that shows and changes the active engine's performance block, the transpose and the clock.
_Avoid_: Perform bar, toolbar, arp lane

### The sequencer

**Sequencer**:
The part of the instrument that plays patterns on the clock, one track per engine.
_Avoid_: Groovebox, arp, step sequencer

**Pattern**:
One track per engine, eleven in all, of steps that play together and loop, and last a number of bars. A bare "pattern" always means this.
_Avoid_: Sequence, phrase, clip, arp pattern

**Track**:
One engine's line of steps in a pattern, with its own length and division, sounding through that engine's channel strip.
_Avoid_: Channel, part, lane, strip

**Step**:
One position on a track: up to eight notes, each with velocity and gate, plus a probability, a nudge and param locks.
_Avoid_: Cell, trig, "slot" (a slot is a place in the bank)

**Param lock**:
A param value that one step gives the voices it starts, and nothing else.
_Avoid_: Automation, p-lock, assignment

**Gate**:
How long a step's note is held, in steps of its track, so a note can ring over later steps and over the loop.
_Avoid_: Length, duration

**Probability**:
The chance, 0 to 1, that a step plays each time round. A certain step takes no draw.
_Avoid_: Chance, condition

**Nudge**:
How far a step sounds before or after its place on the grid, up to half a step.
_Avoid_: Micro-timing, offset, swing

**Bank**:
The sixteen patterns and the chain that are live now, kept with the instrument's state.
_Avoid_: Song, pattern set, project

**Slot** (of the bank):
One of the bank's sixteen places for a pattern, lettered A to P. The live slot plays; a queued slot takes over at the live pattern's bar line.
_Avoid_: Pattern number, memory, scene

**Chain** (of patterns):
An ordered list of patterns from the bank, each with a repeat count, played one after another.
_Avoid_: Song, playlist, note pipeline

**Following**:
Whether the player is on the chain: it is while the chain plays the patterns, and choosing a pattern by hand takes it off. The `seq` state calls it `following`.
_Avoid_: Chain mode, auto

**Loop** (of the chain):
What the chain does at its last link: back to the first (on) or stop the transport at that bar line (off).
_Avoid_: Repeat (that is a link's count)

**Bars**:
How long a pattern lasts, 1 to 64, one unless it says. It is apart from its tracks' own lengths, which loop on their own; the queue and the chain count in bars.
_Avoid_: Pattern length, loop length

**Queue** (a pattern):
Choosing another slot while the transport plays: it waits for the live pattern's bar line, a later choice replaces it and it can be cancelled. Stopped, the choice is made at once. A choice in the last 50 ms before the bar line waits for the next.
_Avoid_: Cue, arm, next

**Landing**:
The bar line where a queued pattern or the chain's next link takes over: every track of the new pattern starts at its first step, and the old pattern's steps from that beat on never play. A repeat of a link lands too.
_Avoid_: Switch, jump

**Link**:
One entry of the chain: a slot and how many times it plays.
_Avoid_: Step, section, arrangement item

**Pattern set**:
A named, saved copy of a bank. Loading one replaces the bank. The Sequencer view's menu and the `seq` request's `set` part use the short form "set" for it, and mean this.
_Avoid_: Song, held set

**Playhead** (the Sequencer view's):
The line the Sequencer view draws over a track's steps at the step now playing. The window reads the position from main at most four times a second and carries it forward between reads on the clock's grid; main never streams it.
_Avoid_: Cursor, position marker

**Position**:
Where the sequencer is now: the bar (from 1; 0 during the count-in), the beat of the bar (1 to 4) and each track's step. Read on demand with `seq`, never streamed.
_Avoid_: Time, cursor

**Transport pill**:
The sequencer's controls in the performance strip, before Transpose: the live pattern's letter, Play and Stop, record arm, Keep and the metronome's on and off. The count-in shows on it.
_Avoid_: Transport bar, play button

**Transport**:
The sequencer's play, stop and record state. The clock keeps time whether or not the transport is playing.
_Avoid_: Clock, playback

**Track mute**:
Silencing one track's steps. Live keys, the arp and phrases on that engine still sound, it holds across patterns, and it is never saved: every start has all tracks unmuted.
_Avoid_: Strip mute, solo, disable

**Metronome**:
The click that sounds the clock's beats while the transport plays, higher and louder on the first beat of the bar, heard at the output and never recorded. It does not click while the transport is stopped.
_Avoid_: Click track, clock

**Count-in**:
One bar of metronome, four clicks, before the transport starts when play is pressed from a stopped transport with record armed; it sounds even when the metronome is off, and the pattern starts on the beat after its last click.
_Avoid_: Pre-roll, lead-in

**Keep**:
Writing the last eight bars of live notes onto the tracks of the engines they were played on, as if record had been on. The instrument always keeps those eight bars, played or not; Keep empties them.
_Avoid_: Capture, retro record, undo

**Step entry**:
Writing notes into a step by holding it and playing keys: a key played on its engine goes into the step and still sounds, and a second press of a note the step holds takes it out.
_Avoid_: Step record, step input

**Record**:
While armed and the transport plays, the active engine's live notes go onto its track at the nearest step, the remainder as the step's nudge, and are added to what the steps hold.
_Avoid_: Overdub, capture

**Chord window**:
The 30 ms from a chord's first note in which later notes count as the same chord: all go to the step nearest the first, with the first's nudge, so a chord spread across a step boundary never splits.
_Avoid_: Strum window, grace time

**Slice**:
One cut of the Sampler's sample, from one point to the next.
_Avoid_: Chop, region, marker

**Kit** (the Sampler's):
The Sampler's sample as slices, each given a note from C1. It is cut by the user. Not the Drum's Kit, a fixed map where each pitch class (C to B, in every octave) plays one of its synthesized pieces; see **Kit** (the Drum's). The Sequencer view draws lanes for either, one per slice or per piece.
_Avoid_: Drum map, sample set

**Lane**:
One slice's row of steps in the drum track's editor, or one piece's in the Drum's Kit.
_Avoid_: Track, row, arp lane

**Drum track**:
The Sampler's track while its switch shows lanes instead of the note grid. The switch changes how steps are shown, never how they sound.
_Avoid_: Drum machine, kit track

**Sequencer view**:
The screen that swaps in for the engine panel from the rail's Sequencer item: the track rows, the selected track's editor, the bank and the chain.
_Avoid_: Pattern editor, piano roll

### The mix and modulation

**Channel strip**:
One engine's path from its voices to the mix: its inserts in order, then its level, pan, mute and solo, and its sends.
_Avoid_: Channel, track, effects chain

**Insert**:
An effect in one of a channel strip's four ordered slots, processing all of that engine's sound.
_Avoid_: Plugin, FX unit, processor

**Pick**:
An insert param that chooses one of a few named options (the waveshaper's curve, the resonator's ratios), not a knob: it can't be modulated or MIDI-learned.
_Avoid_: Mode knob, selector knob

**Mix** (of an insert):
The dry/wet blend every insert has as its last knob: 0 is the sound before the insert, 1 the insert's own.
_Avoid_: Blend, amount, wet level

**Delta listen**:
Hearing only what one insert adds or takes away: its wet minus its dry. A listening aid for one insert at a time, on the Mac, never stored.
_Avoid_: Solo effect, difference mode, wet solo

**Resonator**:
The insert of four tuned combs on a fixed root, with a pick of ratio sets.
_Avoid_: Comb bank, string resonator

**Width** (insert):
The insert that scales the side signal, makes the low band mono and can delay one side by a few milliseconds (the Haas delay), which gives a centred sound a side.
_Avoid_: Widener, stereo enhancer, imager

**Transient shaper**:
The insert that sets the gain of a note's start (Attack) apart from what follows (Sustain).
_Avoid_: Transient designer, envelope shaper

**Lo-fi bed**:
The insert that adds crackle and hiss under the sound and sags its level; it sounds with or without a note.
_Avoid_: Vinyl, noise layer, tape hiss

**Envelope filter**:
The insert whose low-pass opens with the level of its own input.
_Avoid_: Auto-wah, envelope follower filter

**Two-band dynamics**:
The insert that splits the sound at a crossover and compresses each band by itself.
_Avoid_: Multiband compressor, split compressor

**Rotary speaker**:
The insert that swings a sound in level and pitch as a turning horn and drum do, at a slow or a fast speed with a glide between them; the Organ's presets carry it.
_Avoid_: Leslie, tremolo, rotor (for the insert)

**Send**:
A channel strip's amount of its signal fed to a return.
_Avoid_: Aux, bus

**Return**:
A shared effect, the reverb, the delay or the drive return, that every channel strip can send to, mixed back in beside the strips.
_Avoid_: Aux effect, send effect, bus

**Drive return**:
The return that saturates and compresses what the strips send it, in parallel with the mix.
_Avoid_: Parallel distortion, crush bus, saturation send

**Freeze** (of the delay):
Holding the delay's loop as it is: nothing new goes in and it does not decay, until it is let go.
_Avoid_: Hold, loop lock, infinite repeat

**Brake** (of the delay):
Slowing the echo to a stop while a control is held; it comes back on release.
_Avoid_: Tape stop, spin-down

**Duck** (of the reverb):
How far the reverb falls while the dry sound is loud, to swell back in the gaps.
_Avoid_: Sidechain, pump

**Bus chain**:
An insert chain that is not an engine's: one on each return (before the return) and one on the master (on the whole mix). The mix's, never a preset's; on the mixer's Buses tab.
_Avoid_: Return effects, master effects, master inserts rack

**Master section**:
The fixed processing after every strip and return: EQ, then compressor, then the master volume, the width and the limiter.
_Avoid_: Master chain, master bus, mastering

**Mono check**:
Hearing the mix in mono for a moment, to check it survives a mono speaker. A listening aid, never a setting: it is not saved, and a recording switches it off.
_Avoid_: Mono mode, mono switch, mono sum

**Loudness**:
How loud the mix measures after the limiter, in LUFS: momentary (the last 400 ms) and short-term (the last 3 s).
_Avoid_: Volume, level, RMS

**Engine view**:
How the engine panel draws an engine, picked in Settings: Knobs (two rows of knobs), Sliders (every parameter a row of label, slider and value), Performance (the macro knobs large over the output display) or K2 grid (the params four wide, sixteen a page, each knob where its Xone:K2 control is). The Mac window's; it changes nothing an engine plays.
_Avoid_: Skin, theme, layout mode (the Mixer view and the Scope view are other screens, not engine views)

**Limiter light**:
The light that is on while the master's limiter is holding the mix down; the strips marked with it are the loudest right then (approximate).
_Avoid_: Clip light, overload, peak LED

**Mixer view**:
The screen that swaps in for the engine panel from the rail's Mixer item: a Mix tab with every channel strip as a row, the returns and the master section under them, a Buses tab with the bus chains, a Modulation tab, and the macro bank under all three.
_Avoid_: Mixer window, console

**Modulation tab**:
The mixer view's tab that lists every modulator and the macro knobs with their assignments beside them.
_Avoid_: Mod page, matrix, routing page

**Effects row**:
The engine panel's one line beside the mod wheel that shows the engine's four insert slots and its sends, and opens the mixer view.
_Avoid_: FX strip, effects panel

**Macro bank**:
The row of the eight macro knobs along the bottom of the mixer view, under every tab.
_Avoid_: Macro row, macro strip

**Modulator**:
A source that moves params over time on its own: an LFO or the envelope follower.
_Avoid_: Mod source, automation

**Macro knob**:
One of eight global knobs that each move any params they are assigned to, by a depth per assignment.
_Avoid_: Macro, engine macro, controller

**Engine macro**:
The single fixed target each engine gives the mod wheel and its macro row, built into the engine's sound.
_Avoid_: Macro knob, macro

**Assignment**:
One link from a modulator or macro knob to a param, with its depth.
_Avoid_: Route, mapping, modulation slot

**MIDI learn mapping**:
A link from one controller on one MIDI channel to one knob, kept with the hardware setup rather than with any preset.
_Avoid_: Assignment, MIDI map, CC binding

**Xone:K2 layout**:
The fixed job each control of an Allen & Heath Xone:K2 has in the window: macros, a page of channel strips, the patterns, the transport. On while its switch in Settings is on and a K2 is connected; its switches are then never notes.
_Avoid_: K2 mapping, K2 template, controller script

**Mode** (of the Xone:K2 layout):
What the K2's encoders, pots, buttons and matrix do now: **Mixer** (the strips, the macros, the patterns), **Engine** (sixteen of the active engine's params a param page, marked in the panel) or **Perform** (the matrix plays as the source `k2`; the rest runs the performance layer). A K2 starts in Engine. Stepped with Shift + Layer, shown on Shift's LED, the layout's own and never stored.
_Avoid_: layer (the K2's own latching layers stay off), bank

**Page** (of the Xone:K2 layout):
The four channel strips the K2's four columns hold at one time: engines 1–4, 5–8, or 9–11 with the master.
_Avoid_: Bank (that is the sequencer's sixteen patterns), layer (that is the K2's own latching layers, which must be off)

**Pickup**:
How a controller with a fixed position takes over a knob without making it jump: it moves the knob only once it has reached or crossed the knob's value. A learned controller and the K2's pots and faders do this.
_Avoid_: Soft takeover, catch

**Effects block**:
The part of a preset that carries the engine's processing: its channel strip's inserts, its send amounts and the assignments onto the engine. Loading a preset restores it; changing it makes the preset dirty.
_Avoid_: FX preset, effects preset, chain

**Control surface**:
The instrument's page on an iPad wired to the Mac: it shows the instrument and controls its parameters by touch, while the Mac makes all the sound. It plays no keys, writes no steps and runs no code; it can start and stop the transport, queue a pattern and mute tracks.
_Avoid_: Remote, iPad app, second screen, web UI

**Remembered iPad**:
An iPad the Mac knows: its USB serial and the cookie of its browser, kept after one pairing. "Always for this iPad" lets it turn the control surface on with no question.
_Avoid_: Paired device, trusted device, client

**Pairing**:
The one-time step that makes an iPad's browser remembered: both screens show the same four digits and the user clicks "They match" on the Mac.
_Avoid_: Login, authentication, approval

**Mix**:
The global state every preset plays into: each channel strip's level, pan, mute and solo, the returns, the master section, the modulators, the macro knobs, the assignments onto a strip's level or pan, the MIDI learn mappings and the velocity curve. Loading a preset never moves it.
_Avoid_: Mixer state, session, global preset

### The Bench

**Bench**:
The second instrument beside the rack: a chain of processors on a bus of its own, with modulators connected to their params. It joins the mix after the channel strips.
_Avoid_: Atelier, workshop, modular, patcher, effects rack

**Processor** (the Bench's):
One module of the Bench's chain: it reads what the processors before it made and passes on what it makes of it. A source (Generator, Player) adds its sound to what comes in.
_Avoid_: Insert, effect, engine, module (alone, when a processor is meant)

**Generator**, **Player**, **Bands**, **Pitch**, **Time**, **Gain**, **Levels**, **Comb**:
The Bench's eight processors, by their labels (ids `gen`, `play`, `band`, `pitch`, `time`, `gain`, `viz`, `comb`): oscillators and noise; a sound file or a recording played by up to four playheads; four bands that pass or reject; a granular pitch shift; four delay taps; a level tied to distance; a peak and RMS read-out; four tuned combs.
_Avoid_: Oscillator, sampler, EQ, delay, visualizer, resonator (as their names)

**Chain** (the Bench's):
The Bench's processors in order: each one hears every one before it. Not an insert chain, which belongs to a channel strip, a return or the master.
_Avoid_: Signal path, rack, pipeline

**Bench modulator**:
A module of the Bench that makes motion instead of sound: Agitate (bounded random motion), Lever (one value for everything it holds), Peak (a rise and a fall, looped or triggered, with a chance of happening). Not one of the mix's modulators (the LFOs and the follower).
_Avoid_: LFO, macro, envelope (as their names), modulator (alone, when the mix's is meant)

**Connection**:
One link from a Bench modulator to one param of a processor or of another Bench modulator, with its depth (−200 % to 200 % of the param's range). Every connection moves on its own, even two from the same modulator, and the connections on one param add up. A connection onto a modulator's param moves each of that modulator's own connections on its own; a loop between modulators is refused.
_Avoid_: Assignment (the mix's), wire, cable, route

**Snapshot**:
One of a processor's eight kept sets of param values. A recall puts one back, at once or over a morph time.
_Avoid_: Preset (an engine's), scene, state

**Morph**:
A recall or a roll that glides to its values over a time instead of jumping.
_Avoid_: Interpolation, crossfade, glide (the performance layer's)

**Bench amount** (a strip's):
How much of an engine plays into the Bench's chain instead of straight into the mix, 0 to 1, taken after the strip's fader and pan. At 1 the engine is heard only through the Bench. The mix's, like level and pan: no preset moves it.
_Avoid_: Bench send (the rest does not stay in the mix, as it does with a send)

**Bench patch**:
Everything the Bench holds: the chain, each processor's params, snapshots and locks, the Bench modulators and the connections. Stored whole, apart from every preset and from the mix: the working patch is kept as it stands between sessions, and a saved one is a file with a name.
_Avoid_: Preset, session, patch (alone, for an engine's sound)

