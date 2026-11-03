# Seams for MPE and microtuning

Research ticket #78 (map #68). Branch `research/mpe-microtuning-seams` from `origin/main`.

## Question

What would MPE (MIDI Polyphonic Expression) and microtuning need from the code?

- Web MIDI input: does it deliver MPE's per-note channels, and where would they be lost?
- The note pipeline and voice ownership: how per-note bend and pressure would reach one voice rather than an engine.
- Microtuning as a per-note frequency table (Scala `.scl` / `.kbm`): where it applies relative to scale lock, and how it interacts with glide.
- MCP mirror needs.

## Answer

Today the input path cannot carry MPE, and the rack cannot target bend at one voice.

1. **MPE is blocked at the parser.** `parseMidi` discards the channel nibble, so a note's channel is never seen. Channel pressure and CC74 fall into `other`. Pitch bend is one global value.
2. **Bend is rack-global.** `Rack.bend` stores one `#bend` and `/n_set`s the whole active engine group, so every voice reads the same `bend` control. Per-note bend needs a per-voice control path (a `/n_set` on the voice node, which already exists for pitch) plus a voice-to-channel map.
3. **Voice ownership already fits MPE.** Voices are owned by `(source, pressed note, chord index)`. An MPE note can map onto one source per member channel, or onto a key that includes the channel. No ownership redesign is required, only a choice of key.
4. **Microtuning fits at one function, but it has three call sites: `midiToFreq`.** Today `midiToFreq` (`rack.ts:103-105`, exported publicly from `sc-core/src/index.ts:77`) is applied to integer MIDI notes at the spawn `freq` (`rack.ts:1233`), the spawn `glideFrom` (`rack.ts:1236`) and the legato retune (`rack.ts:1175`). All three must use the same tuning table, or a glide starts in 12-TET while the note sounds tuned. The notes come after transpose and scale lock (`pipeline.ts:71`). A tuning table would replace that conversion. Glide already works in Hz (`glideFrom`, `rack.ts:1236`; `GLIDE_LAG`, `synthdefs.ts:146`), so Hz-valued tuning passes through unchanged. The open question is whether tuning maps a note number to Hz before scale lock or only after it.
5. **Nothing in the repo implements tuning.** A search for `tuning`, `.scl` or `.kbm` under `sc-core`, `app` and `mcp` finds no tuning code; the only hits are two comments: `sc-core/src/audio/spectrum.ts:19` (tuning checks, unrelated) and `sc-core/src/engines/defs/physical.ts:15` (a loss-filter note). Neither is microtuning code.

## Seams in the code

All paths are relative to `packages/`.

| Seam | Location | What it does today |
|---|---|---|
| MIDI parse, channel dropped | `app/src/renderer/src/input/midi-parse.ts:59-61` | `status & 0xf0` keeps the kind only; the channel nibble is never read. The header says "Every channel plays (omni)". |
| Parser message types | `midi-parse.ts` (header comment and `MidiMessage` union) | `noteOn`, `noteOff`, `bend`, `mod`, `sustain`, `allNotesOff`, `resetControllers`, `other`. No channel field, no channel-pressure variant, no CC74 variant. |
| CC routing | `midi-parse.ts` `controlChange` | CC64 becomes `sustain`, CC1 becomes `mod`, CC121 and CC120/CC123+ become resets or all-notes-off. Everything else, including CC74, is `other`. |
| Web MIDI per-source note path | `app/src/renderer/src/input/web-midi.ts:192-202` | Each input plays on source `midi:N` (`sourceOf`, line 124). `noteOn` and `noteOff` go out with `source: input.source` and no channel. |
| Web MIDI bend and mod | `web-midi.ts:211`, `:214` | Bend and mod are coalesced per frame into `send({op:'bend'})` and `send({op:'mod'})`. They are global per input, not per note. The `wheels` coalescer is keyed only by `'bend'`/`'mod'`, and the `input.bent` flag and `centreBend` (`:166`) are per input, so per-channel bend needs those keys to include the channel. |
| Web MIDI pedal | `web-midi.ts:159` | One rack pedal, `MIDI_PEDAL_SOURCE = 'midi'`. An MPE master channel's CC64 would land here. |
| Rack bend | `sc-core/src/engines/rack.ts:962-965` | `bend(value)` clamps `#bend` to -1..1 and calls `#retune(this.#active, {bend})`: one `/n_set` to the engine group. |
| Rack mod | `rack.ts:967-972` | Same shape as bend. |
| Rack noteOn | `rack.ts:988` | `noteOn(note, velocity, source)` runs `liveNotes` (transpose, scale lock, chord), then the arp, then `#noteOn`. |
| Pipeline | `sc-core/src/engines/perform/pipeline.ts:71-85` | `liveNotes`: `note + transpose`, range check 0..127, `snapDown` into the scale mask, then `expandChord`. Integer MIDI notes throughout. |
| Scale lock | `sc-core/src/engines/perform/scale.ts:87` (`snapDown`), `:99` (`noteDegree`), `:107` (`degreeNote`) | Works on integers and a 12-bit mask. |
| Voice ownership | `sc-core/src/engines/voice-manager.ts:81-87` (owner doc), `:155` (class), `:195` (`noteOn`), `:207` (`chordOn`) | Owner key is `(source, key, chordIndex)`. A legato retune moves the key. |
| Per-voice pitch fields | `voice-manager.ts:26`, `:38-39` | `VoiceIntent` carries `glideFrom` per spawn. No per-voice bend or pressure field exists. |
| Frequency conversion | `rack.ts:103-105` | `midiToFreq(note) = 440 * 2 ** ((note - 69) / 12)`: the equal-temperament conversion and the natural tuning hook. Call sites: `rack.ts:1175` (retune), `:1233` (spawn freq), `:1236` (spawn glideFrom). Exported from `sc-core/src/index.ts:77`, so a tuned version changes a public API. |
| Glide start note | `voice-manager.ts:39` (`glideFrom?: number`), `rack.ts:1236` | `VoiceIntent.glideFrom` is a MIDI note number, not Hz; it is converted to Hz only at spawn. Tuning must cover it too. |
| Spawn controls | `rack.ts:1221-1240` (`#spawnParams`) | Sets `freq: midiToFreq(note)`, `glide`, `glideFrom: midiToFreq(glideFrom)`, `bend: this.#bend` (line 1237), `mod`. Bend is copied from the rack global at spawn time. |
| Retune path | `rack.ts:1143-1146` (comment), `rack.ts:1175` | A legato retune is a per-node `/n_set freq` on `intent.nodeId`. A knob change is a coalesced group `/n_set`. Per-voice `/n_set` for pitch therefore already exists. |
| Reserved controls | `sc-core/src/engines/catalog.ts:33` (`RESERVED_CONTROLS`) | `freq gate amp bend mod out pan buf tableBase numTables glide glideFrom`. A new per-note control must be added here or use another name. |
| Generated preamble | `sc-core/src/engines/synthdefs.ts:107` (controls list), `:146` (`GLIDE_LAG`), `:150` (`freq` declaration), `:169` (`bendRange`) | `freq` is lagged, and bodies apply `bend` on top (`bend * bendRange`). `bendRange` is per engine; `catalog.ts` has 8 `bendRange` entries. The three cited (`:216`, `:288`, `:360`) are 2 semitones; the other five were not checked. |
| Bend use in bodies | `sc-core/src/engines/defs/subtractive.ts:14`, `defs/additive.ts:27`, `defs/physical.ts:42,63,87`, `defs/granular.ts:37` | Each body computes `freq * (bend * bendRange).midiratio`. A per-voice bend needs the same expression reading a per-voice control. |
| Electron MIDI permission | `app/src/main/permissions.ts:36-43` | `BlockMidiByDefault` switch so plain `midi` is granted without SysEx. MPE needs no extra permission. |
| MCP note input | `packages/mcp/src/synth-tools.ts:50-55` (`phraseNote`) | Notes are a name or an integer 0..127. No channel or cents field. |
| MCP phrase note | `synth-tools.ts:89` (`phraseFrom`) | `note: noteNumber(input.note)` for phrase notes (the `playNotes` path), not the live path. |
| MCP live note | `synth-tools.ts:548-552` | `backend.engine({op:'noteOn', note, velocity, source: LIVE_SOURCE})` (`LIVE_SOURCE = 'mcp'`, line 202). |
| MCP key release | `synth-tools.ts:571` | The normal release: `noteOff` on `LIVE_SOURCE`. `:537` is `releaseSource`, and `:555-558` is the rollback when a press fails partway. |

## Primary-source facts

### MPE (MIDI Association)

Source: https://midi.org/midi-polyphonic-expression-mpe-specification-adopted (MIDI.org page, fetched 2026-11-03; it reprints the spec's background section).

- "Wherever possible, every sounding note is temporarily assigned its own MIDI Channel between its Note On and Note Off. This allows Control Change and Pitch Bend messages to be addressed to that particular note."
- "A Registered Parameter Number is used to establish the range of Channels used for sending or receiving notes."
- "When there are more active notes in a Zone than available Channels, two or more notes will have to share the same Channel." Notes keep sounding but lose per-note control.
- "Each Zone has a dedicated extra Channel, called the Master Channel, which conveys common information including Program Change messages, pedal data, and overall Pitch Bend."

The full MMA spec is members-only. Default bend range, RPN numbers, and the exact channel-pressure and CC74 rules are therefore Unverified here (see below).

### Scala `.scl` (huygens-fokker.org)

Source: https://www.huygens-fokker.org/scala/scl_format.html (fetched 2026-11-03).

- Lines starting with `!` are comments.
- Line 1 is a description (may be empty). Line 2 is the note count. The count may be 0, because degree 0 (1/1, 0.0 cents) is implicit.
- Each pitch line is cents if it contains a period, otherwise a ratio. Ratios have one slash. An integer such as `2` means `2/1`. Anything after a valid pitch is ignored. Negative ratios are a read error.
- Scala's own guidance: without `.kbm` support a MIDI program's musical usability is "severely" limited.

### Scala `.kbm` (huygens-fokker.org help)

Source: https://www.huygens-fokker.org/scala/help.htm#mappings, read through an extraction query (not verified line by line).

- Field order: map size, first MIDI note, last MIDI note, middle note, reference note, reference frequency, degree of the reference, octave degree, then mapping lines.
- An `x` in a mapping line means that key is not tuned.

### SuperCollider Server Command Reference

Source: `/Applications/SuperCollider.app/Contents/Resources/HelpSource/Reference/Server-Command-Reference.schelp`.

- `/n_set` (around line 219): sets controls by name or index. Array values apply sequentially, as `/n_setn`.
- `/n_map` (lines ~259-269): maps controls to a control bus. "Any n_set, n_setn and n_fill command will also unmap the control." A bus-mapped bend therefore cannot also be set by `/n_set` on the same control.
- `/n_mapn` (lines ~271-282): the same, for a sequence of controls.
- `/s_new` (line ~365): controls can be set when the synth is created, with the same arguments as `/n_set`.

### npm (`npm view`, 2026-11-03)

- `webmidi` 3.3.1 (latest); `@types/webmidi` 3.0.1.
- `codemirror` 6.0.2 (not used for this question).
- `tonal` 6.5.1 and `@tonaljs/scale` 4.13.6 would provide tuning and scale helpers. Neither is a repo dependency that I checked.

The repo's Web MIDI code uses the browser `MIDIAccess` interface through the `MidiAccessLike` slice in `web-midi.ts`, not the `webmidi` package. Adding that package would be a new dependency and must pass the "no native modules" and "React pinned" checks in `CLAUDE.md`.

## Options and trade-offs

### MPE

- **A. Parser carries the channel (recommended first step).** Add `channel` to each `MidiMessage` in `midi-parse.ts` and to `noteOn`/`noteOff` in `web-midi.ts`. Keep the per-input source for non-MPE play. Cost: small, pure, testable in `midi-parse.test.ts`. No behaviour changes until something reads the field.
- **B. MPE as one source per member channel.** For example `midi:1:ch2`, so ownership, release and sustain work with no engine change. Cost: the pedal rule (`MIDI_PEDAL_SOURCE`, `web-midi.ts:159`) would need the master channel as the only pedal. The source count grows with the number of member channels.
- **C. Per-voice bend and pressure.** Add a per-voice control set with `/n_set` on `intent.nodeId` (the path that already exists at `rack.ts:1175`), not the group `/n_set`. Cost: every body must read the per-voice control instead of the global `bend`, which touches `synthdefs.ts:169` and the defs listed above. Each new control name is reserved by `RESERVED_CONTROLS` (`catalog.ts:33`), and the def must stay under `MAX_SYNTHDEF_BYTES` (16 383).
- **D. Bus mapping per voice.** Map each voice's bend to a control bus with `/n_map`. Cost: `/n_set` no longer reaches that control (see the SuperCollider facts above), and bus allocation must follow the allocator rules in `CLAUDE.md`. Not recommended unless C proves too costly.

### Microtuning

- **E. Tuning table at the `midiToFreq` step (recommended).** Replace `rack.ts:103-105` with a lookup from note number (and, for MPE, a per-note cents offset) to Hz. Everything downstream already works in Hz (`freq`, `glideFrom`). Cost: one table per engine or per session, persisted in the performance block.
- **F. Tuning before scale lock.** Map a key to a degree of the tuned scale before snapping. This changes which notes the scale allows. Cost: `snapDown` and `noteDegree` (`scale.ts:87`, `:99`) work on integer semitones and would need a tuned-degree form.
- **G. Tuning after scale lock.** Snap in 12-TET as today, then retune each note's Hz. Simpler, and the scale mask stays integer. Cost: a tuned scale cannot skip or add notes.
- **H. Glide interaction.** Glide works in Hz (`glideFrom`, `GLIDE_LAG`), so a tuned Hz value glides correctly with no change. A glide between two tuned notes is a glide in Hz, not in semitones. This is a consistent choice and must be stated.
- **I. Scala `.kbm`.** Map MIDI notes to scale degrees, with a reference frequency and a middle note. This fits E: the `.kbm` gives the note-to-degree map, and the `.scl` gives the degree-to-cents table.

### MCP

- The `phraseNote` schema (`synth-tools.ts:50-55`) takes a name or 0..127. A microtuned note needs a cents or Hz field, or a tuning selected on the engine. Option E keeps the MCP surface unchanged, because the MCP sends note numbers and the rack tunes them.

## Open decisions for the pillar grill

1. Does MPE live as channel-as-source (B) or as a per-voice control on one source (C)? This decides whether the parser change (A) must carry channel identity through `noteOn`.
2. Is bend per-voice for every engine, or only for engines that opt in? All bodies read the global `bend` today.
3. Tuning order: before scale lock (F) or after (G)? This is a musical decision.
4. Where does the tuning table live: in the engine's performance block (saved with the preset), in the session, or as a `.scl`/`.kbm` file the user loads? A `.scl` read by Node is text, not a scsynth file, so it does not touch the audio-dir rule in `CLAUDE.md`.
5. Does the MCP need a channel or cents argument, or does it select a tuning per engine?
6. Should the MPE zone be configurable (RPN-driven) or fixed at a default zone?

## Unverified

- The full MMA MPE spec text (members-only). Default bend range, RPN numbers, channel-pressure and CC74 handling, and zone-size limits are not checked against the spec.
- That Chromium's Web MIDI in Electron delivers the channel nibble to `midimessage` unchanged. The parser reads `data[0]`, which should carry it, but nothing was run on a device. No SC was booted and no sound was made.
- The `.kbm` field order comes from an extraction of the Scala help page, not a line-by-line reading. The semantics of the octave degree are not verified.
- The `tonal`, `@tonaljs/scale` and `webmidi` packages were checked by version only (`npm view`). Their APIs and suitability are not evaluated.
- CodeMirror (`codemirror.net`) was not consulted. The issue names it, but the editing path was not in scope for the seams listed.
- Per-voice `/n_set` cost at high voice counts (CPU and OSC rate) is not measured; the ≤ 60 Hz coalescing in `#retune` is the only existing bound I read.
- Whether the arp's `ARP_SOURCE` and MPE member sources interact with `releaseSource` (`voice-manager.ts:315`) was read but not tested.
