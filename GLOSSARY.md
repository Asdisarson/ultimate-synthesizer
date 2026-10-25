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
A noteOn or noteOff from a source (musical typing, MIDI, an MCP `noteOn`), which passes through the note pipeline.
_Avoid_: Key press, event

**Phrase**:
A timed list of notes (`playNotes`) that plays as written, bypassing the note pipeline.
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

**Held set**:
The notes the arp steps over: the keys every source holds, after chord expansion, in press order, plus the latched ones; the sustain pedal never keeps a key in it.
_Avoid_: Arp buffer, note list

**Latch**:
The arp keeps running after the keys are released.
_Avoid_: Hold, sustain

**Clock**:
The tempo source the arp steps on: internal tempo, or MIDI clock in.
_Avoid_: Transport, timer, metronome

**Voice mode**:
How an engine allocates voices to notes: poly, mono or legato.
_Avoid_: Play mode, polyphony mode

**Glide**:
The pitch slide time between successive notes of one voice.
_Avoid_: Portamento, slide

**Performance strip**:
The row of summary pills over the keyboard strip that shows and changes the active engine's performance block, the transpose and the clock.
_Avoid_: Perform bar, toolbar, arp lane
