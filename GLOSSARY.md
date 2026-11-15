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

### The performance layer

**Performance block**:
One engine's performance settings as its preset stores them: voice mode, glide, scale lock, chord mode and arp. Tempo, clock source and transpose are global, never in a preset.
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

**Chord mode**:
The stage that expands one note into a voicing.
_Avoid_: Chord memory, harmonizer

**Arp**:
The stage that turns held notes into a timed sequence on the clock.
_Avoid_: Arpeggio, sequencer

**Arp pattern**:
The arp's row of up to sixteen cells that play, rest or tie, each optionally accented. Always two words: a bare "pattern" is the sequencer's.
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
_Avoid_: Hold, sustain

**Clock**:
The tempo source the arp and the sequencer step on: internal tempo, or MIDI clock in.
_Avoid_: Transport, timer, metronome

**Voice mode**:
How an engine allocates voices to notes: poly, mono or legato.
_Avoid_: Play mode, polyphony mode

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
Seven tracks of steps that play together and loop. A bare "pattern" always means this.
_Avoid_: Sequence, phrase, clip, arp pattern

**Track**:
One engine's line of steps in a pattern, with its own length and division, sounding through that engine's channel strip.
_Avoid_: Channel, part, lane, strip

**Step**:
One position on a track: up to eight notes, each with velocity and gate, plus a probability, a nudge and param locks.
_Avoid_: Cell, slot, trig

**Param lock**:
A param value that one step gives the voices it starts, and nothing else.
_Avoid_: Automation, p-lock, assignment

**Nudge**:
How far a step sounds before or after its place on the grid, up to half a step.
_Avoid_: Micro-timing, offset, swing

**Bank**:
The sixteen patterns and the chain that are live now, kept with the instrument's state.
_Avoid_: Song, pattern set, project

**Chain**:
An ordered list of patterns from the bank, each with a repeat count, played one after another.
_Avoid_: Song, playlist, note pipeline

**Pattern set**:
A named, saved copy of a bank. Loading one replaces the bank.
_Avoid_: Set, song, held set

**Transport**:
The sequencer's play, stop and record state. The clock keeps time whether or not the transport is playing.
_Avoid_: Clock, playback

**Metronome**:
The click that sounds the clock's beats, heard at the output and never recorded.
_Avoid_: Click track, clock

**Count-in**:
One bar of metronome before recording starts from a stopped transport.
_Avoid_: Pre-roll, lead-in

**Keep**:
Writing the last eight bars of live notes onto a track, as if record had been on.
_Avoid_: Capture, retro record, undo

**Slice**:
One cut of the Sampler's sample, from one point to the next.
_Avoid_: Chop, region, marker

**Kit**:
The Sampler's sample as slices, each given a note.
_Avoid_: Drum map, sample set

**Lane**:
One slice's row of steps in the drum track's editor.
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

**Send**:
A channel strip's amount of its signal fed to a return.
_Avoid_: Aux, bus

**Return**:
A shared effect, the reverb or the delay, that every channel strip can send to, mixed back in beside the strips.
_Avoid_: Aux effect, send effect, bus

**Master section**:
The fixed processing after every strip and return: EQ, then compressor, then the master volume and the limiter.
_Avoid_: Master chain, master bus, mastering

**Mixer view**:
The screen that swaps in for the engine panel from the rail's Mixer item: a Mix tab with every channel strip as a row, the returns and the master section under them, a Modulation tab, and the macro bank under both.
_Avoid_: Mixer window, console

**Modulation tab**:
The mixer view's tab that lists every modulator and the macro knobs with their assignments beside them.
_Avoid_: Mod page, matrix, routing page

**Effects row**:
The engine panel's one line beside the mod wheel that shows the engine's four insert slots and its sends, and opens the mixer view.
_Avoid_: FX strip, effects panel

**Macro bank**:
The row of the eight macro knobs along the bottom of the mixer view, under both tabs.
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
The global state every preset plays into: each channel strip's level, pan, mute and solo, the returns, the master section, the modulators, the macro knobs, the assignments onto a strip's level or pan, and the MIDI learn mappings. Loading a preset never moves it.
_Avoid_: Mixer state, session, global preset
