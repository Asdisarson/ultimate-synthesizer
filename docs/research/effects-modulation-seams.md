# Seams for effects sends, a master effects section and modulators

Issue: #70 (map #68, music workstation roadmap). Branch: `research/effects-modulation-seams` (from `origin/main`).

## Question

Where can an effects path and modulators live? Specifically: where an effects group and per-engine send buses would sit in the node tree; which core UGens give reverb, delay, chorus, distortion and EQ; how effects survive CmdPeriod and a rack rebuild; how LFOs and macros could modulate any param (control buses with `/n_map` vs per-def LFOs; the macro row and mod wheel); and the CPU cost on this machine.

## Answer (short)

- The tree has one natural seam for a master effects section: the root tail, between `usyn-master` and the scope tap. Today there is no send bus and no effects group. Every voice writes hardware bus 0 directly (`OffsetOut.ar(out, …)`), and `usyn-master` reads bus 0 with `In.ar`, applies volume and a Limiter, then `ReplaceOut`s bus 0.
- Per-engine sends fit either as a private bus per voice read by an effects group inside `ENGINES` after the engine groups, or as one summed send bus read at the root tail. Both need changes to `~usynSpawnTree` and to the voice's `out` routing.
- Core UGens cover the basics: `FreeVerb`/`GVerb` (reverb, ReverbUGens plugin), `DelayC`/`CombC` (delay and chorus base, DelayUGens), `BLowShelf`/`MidEQ`/`BPF` (EQ, FilterUGens), and waveshaping or `tanh`/`clip` for distortion. JPverb is excluded (sc3-plugins).
- Modulation has no bus mechanism today. The rack only uses `/n_set` (no `/n_map` in `rack.ts`). The mod wheel is a reserved control applied inside each def body. The macro is a per-engine target string, not a routed source.
- Effects groups must be rebuilt by `~usynSpawnTree` after every CmdPeriod, like the master (`bootstrap.ts:414`, `ServerTree.add`). Modulation mappings must be re-sent in that rebuild, because CmdPeriod frees nodes. Only Buffer-backed effects (a `Shaper` wavetable) go through `BufnumAllocator`; `DelayC`/`CombC` delay lines do not (see Bufnums below).
- CPU cost is not measured here (no SuperCollider boot for this ticket). All cost statements are unverified.

## Seams in the code (file:line)

Node tree and ids
- `packages/sc-core/src/server/layout.ts:15-22`: the documented tree. Engines group after group 1, `usyn-master` at root tail, scope tap after master, recorder at root tail. "Every voice therefore runs before the master chain."
- `packages/sc-core/src/server/layout.ts:23`: `ENGINES_GROUP = 999_990_000`.
- `packages/sc-core/src/server/layout.ts:30`: `SCOPE_TAP_NODE = 999_990_100`, placed right after the master.
- `packages/sc-core/src/server/layout.ts:33-37`: `engineGroupId()` = `ENGINES_GROUP + 1 + index`. `layout.ts:40-42` lists them.
- `packages/sc-core/src/lang/bootstrap.ts:215-217`: the `/g_new` for the ENGINES group (addAfter 3) and each engine group (addToTail ENGINES).
- `packages/sc-core/src/lang/bootstrap.ts:287-294`: `~usynSpawnTree` rebuilds the groups on boot and after each CmdPeriod (via ServerTree), then `Synth.tail(RootNode(server), "usyn-master", …)`, then `server.sync`, then `/usyn/master`.
- `packages/sc-core/src/lang/bootstrap.ts:385-397`: the `usyn-master` def. `In.ar(0, numOut)`, `volumeDb.dbamp`, `Limiter.ar(sig, 0.99)`, `SendPeakRMS`, `ReplaceOut.ar(0, sig)`. This is the only master processing today.
- `packages/sc-core/src/lang/bootstrap.ts:300`: `opts.numWireBufs = 256`; the comment says delay lines need RT memory (KB). `memSize = 65536` follows it.
- `packages/sc-core/src/lang/bootstrap.ts:296-307`: `maxLogins = 4`; `ugenPluginsPath` is the core plugins dir only (`-U`, exclusive).

Voice output and defs
- `packages/sc-core/src/engines/defs/subtractive.ts:22`, `additive.ts:41`, `fm.ts:47`, `physical.ts:53,75,102`, `sampler.ts:23`, `wavetable.ts:24`, `granular.ts:45`: every def writes its bus with `OffsetOut.ar(out, …)`. CLAUDE.md states this as a hard rule.
- `packages/sc-core/src/engines/synthdefs.ts:49`: `MAX_SYNTHDEF_BYTES = 16_383`.
- `packages/sc-core/src/engines/synthdefs.ts:70-84`: `RESERVED_DEFAULTS` includes `mod: 0` (line 73), `out: 0`, `pan: 0`, `buf`, `tableBase`, `numTables`, `glide`, `glideFrom`.
- `packages/sc-core/src/engines/synthdefs.ts:105-111`: `reservedFor(engine)` builds the per-engine reserved control list (`glide, glideFrom, freq, gate, amp, bend, mod, out, pan`, plus `buf` or the wavetable controls).
- `packages/sc-core/src/engines/synthdefs.ts:146`: `GLIDE_LAG`. A reserved control is lagged once in the preamble, and bodies never lag `freq` themselves. The same preamble mechanism could carry a shared modulation input.
- `packages/sc-core/src/engines/synthdefs.ts:202-203`: the size check at `.add`.

Reserved controls, mod and macro
- `packages/sc-core/src/engines/catalog.ts:33`: `RESERVED_CONTROLS`, which includes `mod` (line 38). A new modulation control name must join this list, and no param may reuse a reserved name.
- `packages/sc-core/src/engines/catalog.ts:92`: the mod wheel's target is applied "inside the SynthDef via `mod`; the knob never moves."
- `packages/sc-core/src/engines/catalog.ts:115`: `macro: MacroDef` on each engine. Examples at lines 214, 286, 358, 428, 486, 536, 619 (`target` and `label`, e.g. "Cutoff +4 oct", "Tilt × (1 − mod)"). Each engine has one target, with no source routing.

Rack (Node side)
- `packages/sc-core/src/engines/rack.ts:969-971`: `mod(value)` clamps to 0..1 and calls `#retune(active, { mod })`.
- `packages/sc-core/src/engines/rack.ts:1238` and `1460`: `mod: this.#mod` is passed with each voice's params.
- `packages/sc-core/src/engines/rack.ts:1242`: the engine-group `/n_set` (coalesced to 60 Hz) is the only group-level control path. Every voice in an engine group retunes together.
- `packages/sc-core/src/engines/rack.ts`: no `/n_map` and no control-bus allocation. A grep for `n_map`, `bus` and `Bus` finds only `n_set`.
- `packages/sc-core/src/engines/rack.ts:179`, `344`, `357`, `364`, `368`, `388`: CmdPeriod handling of voices, pedals and the arp. Voices end only by `/n_end`. A CmdPeriod drops unstarted voices (`VoiceManager.cmdPeriod`, `dropUnstarted`, per CLAUDE.md).

Bufnums and the allocator
- `packages/sc-core/src/server/allocators.ts:13-14`: `BUFNUM_BASE = 256`, `BUFNUM_MAX = 1023`.
- `packages/sc-core/src/server/allocators.ts:92`: `BufnumAllocator`. CLAUDE.md says buffers survive CmdPeriod and a rack gets a `view()` of the session's set. A `Shaper` wavetable is a Buffer (`Shaper.schelp`, category UGens>Buffer), so it takes a bufnum from this path.
- `DelayC` and `CombC` take no bufnum. `DelayC.schelp:26` says the max delay time "used to initialize the delay buffer size": that is a line the UGen allocates in RT memory, not a Buffer object. `memSize` (`bootstrap.ts:301`) is what sizes it.

Scope tap (existing post-master tap, a model for a post-master node)
- `packages/sc-core/src/server/scope-tap.ts:1-8`: `SCOPE_TAP_DEF` reads the post-master mix and is placed at `SCOPE_TAP_NODE`.

## Options and trade-offs

### A. Master effects section (serial, after the mix)
- Add an `usyn-fx` group at root tail between `usyn-master` and the scope tap, or ahead of the master's Limiter.
- Pros: small change, matches the existing master pattern. The scope tap already shows the placement.
- Cons: after the Limiter, an effect that adds level can exceed the 0.99 ceiling. Before the Limiter avoids that but changes the master def, and the limiter comment says master-path recordings are "by design" never clipped.
- Cons: the meter (`SendPeakRMS` in `usyn-master`, `bootstrap.ts:390`) reads before any effect placed after the master, so the meter would show the dry signal. The recorder is added at root tail after the master (`layout.ts:21`), so recordings do carry the effect.
- The new group needs a constant id in `server/layout.ts` (CLAUDE.md: engine nodes sit in constant groups), outside ENGINES `999_990_001-007` and `SCOPE_TAP_NODE` `999_990_100`.

### B. Per-engine sends (parallel, summed into a send bus)
- Each voice writes a second `OffsetOut.ar(sendBus, …)` scaled by a send level. The write must stay `OffsetOut.ar`: CLAUDE.md's hard rule covers every engine def's bus write, and a plain `Out.ar` would break the sample-exact onsets (`synthdefs.test.ts`). The send bus is an audio bus outside the hardware range. An effects group reads it and sums into bus 0.
- Needs a bus allocator (none found; `BufnumAllocator` is for buffers only) and a `send` reserved control (a `RESERVED_CONTROLS` change).
- Pros: independent wet level per engine.
- Cons: every def grows a second `Out` against the 16 383-byte cap (`synthdefs.ts:49`).

### C. Hybrid: one effects child per engine group
- Each engine group (`layout.ts:33-37`) gets an effects child after its voices, so per-engine effects sit inside `ENGINES`. The master sums the engine effect outputs.
- Pros: keeps "effects run before master" and the engine grouping. Cons: more groups, and the ENGINES `/g_new` (`bootstrap.ts:215-217`) changes.

### Effect UGen shortlist (core plugins)
Plugin list read from `/Applications/SuperCollider.app/Contents/Resources/plugins`: `DelayUGens`, `FilterUGens`, `ReverbUGens`, `NoiseUGens`, `LFUGens`, `PanUGens`, `UnaryOpUGens`, `BinaryOpUGens`, `OscUGens`, `TriggerUGens`, `MulAddUGens`, `GrainUGens`, `PhysicalModelingUGens`, `IOUGens` (plus `_supernova` variants, not used by scsynth here).
- Reverb: `FreeVerb` (mono in; `in, mix, room, damp`, each 0..1, clipped by the UGen; `FreeVerb.schelp`). Cheap and simple. `GVerb` (mono in; `roomsize`, `revtime`, `damping`, `inputbw`, `spread`, `drylevel`, `earlyreflevel`, `taillevel`; `GVerb.schelp`) gives a richer room, but its help file documents a large CPU spike when instantiated with zeroed delay lines, and pitch shifting and noise when `roomsize` changes. `FreeVerb2` also exists.
- Delay: `DelayC` (DelayUGens). Its delay lines use RT memory, which `bootstrap.ts:300` already raised for. `CombC` gives a feedback comb (metallic or resonant delay).
- Chorus and flanger: no single chorus UGen in the list read. Compose from `DelayC` with a slow LFO (`SinOsc` or `LFNoise1`) on the delay time.
- Distortion: `Shaper` (needs a wavetable buffer, so it goes through `BufnumAllocator`), or math-only `tanh`/`clip` in the def body (no buffer).
- EQ: `BLowShelf`, `BPF`, `MidEQ` (all FilterUGens).

## Modulators

- Per-def LFO: an LFO inside each def body (`LFNoise1`, `SinOsc`) is the current style for internal motion. Cost is per voice, and one node cannot retune it without `/n_set` on each voice. The preamble mechanism (`synthdefs.ts:146`) is the place to add a shared modulator input.
- Control bus with `/n_map`: one control-rate LFO node writes a control bus, and target nodes map a param to it. Not used today, so it is new code: bus allocation, a reserved-name entry (`catalog.ts:33`), and a map lifecycle that survives CmdPeriod. CmdPeriod frees all nodes, so the mapping must be re-sent in the rebuild path (`bootstrap.ts:287-294`).
- Macro row and mod wheel: the macro is a per-engine transform with one target (`catalog.ts:115`, `214`, …). The mod wheel is a reserved `mod` control (`catalog.ts:92`, `rack.ts:969-971`). A general modulator would generalize these two, not replace them.

## Open decisions for the pillar grill

1. Effects placement: before the master limiter (changes `usyn-master` and the 0.99 ceiling rule) or after it (simpler, risks clipping)?
2. Send model: one global send bus (B) or per-engine effects children (C)? This changes the def size budget (`synthdefs.ts:49`).
3. Reverb: FreeVerb (cheap, stable) or GVerb (richer, documented CPU spike and roomsize artefacts)?
4. Modulation: per-def LFOs (no new plumbing) or `/n_map` control buses (general, but a new allocator and CmdPeriod lifecycle)?
5. Whether modulators and effects get reserved-name entries (`RESERVED_CONTROLS`) or live outside the catalog.
6. Delay lines: `DelayC`/`CombC` need no bufnum (RT memory, sized by `memSize`). Only a `Shaper` wavetable or sample-based effect goes through `BufnumAllocator` with a view per rack generation (CLAUDE.md).
7. Chorus and distortion: compose from core UGens (no new dependency), since sc3-plugins is excluded by CLAUDE.md.

## Verify pass (#70)

Checked by opening every cited file:line, the plugin binaries and HelpSource, and CLAUDE.md. Corrected:

- Delay-line buffers do not go through `BufnumAllocator`. `DelayC`/`CombC` allocate RT memory inside the UGen (DelayC.schelp:26, :33); only Buffer-backed UGens (Shaper, BufRd-style tables) take bufnums.
- Per-engine send `Out.ar` changed to `OffsetOut.ar`, because CLAUDE.md requires it for every engine def write.
- The voice's `out` is never set by rack or voice code: voices take the reserved default `out: 0` (`synthdefs.ts:74`). Any send routing must add `out` to the voice params built in `rack.ts` (~1450-1460, which carry amp, glide, glideFrom, bend, mod only).
- Added seams: meter ordering (meter reads pre-fx after a master-tail effect), recorder captures post-master effects, constant layout id for the fx group, ServerTree rebuild at `bootstrap.ts:414`.

Confirmed as written: the root-tail tree (`layout.ts:15-22`), ENGINES and engine group ids (`layout.ts:23`, `33-37`), `bootstrap.ts:215-217` and `287-294` tree spawn, `usyn-master` def (`bootstrap.ts:385-397`), OffsetOut in all seven engine defs, `MAX_SYNTHDEF_BYTES` 16 383 (`synthdefs.ts:49`), `RESERVED_CONTROLS` and `mod` (`catalog.ts:33`, `38`), the macro targets (`catalog.ts:214`, `286`, `358`, `428`, `486`, `536`, `619`), `rack.ts:969-971` and `#retune`, no `n_map` or bus in `rack.ts`, `BUFNUM_BASE`/`MAX` (`allocators.ts:13-14`), the core plugin list, the FreeVerb args (in, mix, room, damp; clipped by the UGen), the GVerb args and CPU-spike and roomsize notes, BLowShelf/MidEQ/BPF/CombC/DelayC/FreeVerb/GVerb/Shaper/LFNoise1 in core binaries or HelpSource, and JPverb absent from core. No npm package is named, so no `npm view` check applies.

## Unverified

- CPU cost on this machine for any effect or modulator. No SuperCollider boot was run, per the ticket. Needs a measured boot on BlackHole 16ch in a later ticket.
- Whether control buses survive CmdPeriod is not verified; the doc assumes only nodes are freed. `n_map` and control-bus semantics as documented in SC's Node and Bus help. The HelpSource grep for `n_map` hit SynthDef, Server and related files; the Node help was not read.
- Whether a `Shaper`-based or `tanh` distortion has a size or CPU problem against the 16 383-byte cap.
- `FreeVerb2`, `DelayC` and `CombC` argument lists were not read in full; only the file list and the FreeVerb and GVerb help text were.
- No single chorus UGen was confirmed in the core list; the composed approach is an inference.
- CmdPeriod behaviour of the `Limiter`/`ReplaceOut` chain is taken from the master def and CLAUDE.md, not tested.
- No npm package is named in the ticket, so no `npm view` check was run.
