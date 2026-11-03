# Seams for a modular patch editor within the def rules

Research for issue #72 (map #68, music workstation roadmap). Code cited at `origin/main` (`aa08d9b`). Nothing was booted, no SuperCollider process was started, and no sound was made. Def sizes are not measured here; see Unverified.

## Question

What can a node-graph patch editor generate safely? Specifically: how a def is built and installed today (preamble, bodies, size limit, `OffsetOut.ar`, reserved controls), whether a user graph could become a def body without arbitrary sclang eval, the module set a patcher needs in core UGens, how a graph would become an engine in the catalog and preset store, the def-size budget per module, and prior art (SC NodeProxy/JITLib, VCV Rack's module model).

## Answer

A user graph can become a SynthDef only if a generator compiles it, the same generator that builds today's defs: a generated control preamble plus a body that is a closed expression over known UGens and the preamble's control vars. The generator already gives the contract a graph needs: every param is a `\name.kr` control, reserved controls are declared once, and `OffsetOut.ar` writes the bus. What does not exist is any graph model, any graph-to-sclang compiler, or any persistence field for a graph. Those are the decisions for the pillar grill. A graph must never reach `session.eval` or the `sc_eval` MCP tool: the sclang escape hatch is an agent tool, not a patch path.

The size limit is the binding constraint. The repo's additive def comment says 32 written-out partials measured 23 KB on SC 3.14.1 before its rewrite, and the rewritten def measures 15.2 KB (`defs/additive.ts:8-19`), about 93% of the 16 383-byte limit. One existing engine already uses most of the budget, so a graph that expands per module into sclang text can exceed the limit with a few dozen modules. The install eval refuses an oversized def by name; it does not split it.

## Seams in the code

| Seam | Location | What it gives a patch editor |
|---|---|---|
| Size limit | `engines/synthdefs.ts:49` `MAX_SYNTHDEF_BYTES = 16_383` | Hard cap per def, checked in the install eval at `:202-203` (`def.asBytes.size`), refused with a named failure, never written to disk |
| Size check in smoke | `scripts/e2e-smoke.mjs:38`, `:310-322` | `npm run smoke` prints each def's compiled size and fails at or above the limit |
| Preamble | `engines/synthdefs.ts:162-171` `controlPreamble` (param names checked by `assertControlName`, `:88-95`) | One `var <id> = \<id>.kr(<default>);` per catalog param, reserved declarations first, then `var bendRange = <n>;`. A param id is the control name, so a graph's knobs would be the same thing |
| Reserved controls | `engines/catalog.ts:33-46` `RESERVED_CONTROLS`; `synthdefs.ts:106-112` `reservedFor` | `freq gate amp bend mod out pan buf tableBase numTables glide glideFrom`. Buffers and wavetables only for engines that declare `needs` |
| Gate latch | `engines/synthdefs.ts:130` `GATE_LATCH = 'Impulse.kr(0)'` | Added to `gate`, so an EnvGen always opens on the first block. A graph must put the gate into an envelope, never use it as a level |
| Glide | `engines/synthdefs.ts:146` `GLIDE_LAG` | `freq` arrives already lagged; a graph body must not lag `freq` or `bend` itself |
| Output contract | last line of each body, e.g. `defs/subtractive.ts:22`, `defs/fm.ts:47`, `defs/granular.ts:45` | Every body ends in `OffsetOut.ar(out, ...)`, and `synthdefs.test.ts` checks it. A graph compiler must emit this |
| Body assembly | `engines/synthdefs.ts:173-175` `synthDefCode` | `SynthDef("name", { <preamble> <body> })`. A graph compiler would replace only `<body>` |
| Bodies table | `engines/synthdefs.ts:55-65` `BODIES` | Name to hand-written body. A graph def needs a second source, or a generated body keyed by a graph id |
| Engine list | `engines/catalog.ts:208` `ENGINES`; `synthDef` field at `:212` | Seven hard-coded engines, each with a def name; `synthDefFor` selects a def by a param. `ENGINE_IDS` is `catalog.ts:18-26` |
| Install | `engines/synthdefs.ts:194-215` `buildInstallCode`; `engineSynthDefs` `:178-187` | One eval per boot: each def in its own `try`, `.add` synchronously, failures reported by name. A generated def could join the same eval, but the eval grows with the graph set. `engineSynthDefs` silently skips any engine whose name has no `BODIES` entry (`:181-183`), so a graph def that is not registered there is never installed and reports no failure |
| Rack def set | `engines/rack.ts:463` `#installedDefs`, `:429` `#defFailures` | The rack only plays defs it installed; a graph engine must be in this set. Installers are a second seam: `opts.installers` defaults to `[wavetableInstaller]` (`rack.ts:462`, `engines/wavetables.ts`), so a separate install step for a generated def would be its own `EngineInstaller` |
| Preset store | `engines/store.ts:60` (presets.json shape `{version, user: {engineId: [{name, params, samplePath?, performance?}]}}`) | No graph field. A patch needs a new key or a new file, and a version bump |
| Eval path (to avoid) | `session.ts:443` `eval(code)`; MCP `sc_eval` at `packages/mcp/src/tools.ts:79` | Arbitrary sclang. A patch editor must never route through this. Graph text must be data, compiled to a fixed body grammar |
| Engine group | `server/layout.ts` (ENGINES constant group, CLAUDE.md) | One group per engine; a graph engine takes a child id from `allocators.ts` |
| UGen plugins | scsynth loads core plugins only (`ugenPluginsPath`, CLAUDE.md) | Module set limited to core UGens; presence checked below |

## Core UGens a patcher needs

Checked against `/Applications/SuperCollider.app/Contents/Resources/plugins/*.scx` by name only (a binary string match, not a registration test; see Unverified). Help files checked under `HelpSource/Classes/`.

| Module | UGens | Found in plugin | Help file |
|---|---|---|---|
| Oscillators | SinOsc, Saw, Pulse, LFSaw, LFPulse, VarSaw, LFTri | OscUGens (SinOsc, Saw, Pulse), LFUGens (LFSaw, LFPulse, VarSaw, LFTri), plus _supernova twins | SinOsc, Saw, Pulse, LFSaw, VarSaw .schelp |
| Noise | WhiteNoise, PinkNoise, BrownNoise, LFNoise0/1/2 | NoiseUGens, NoiseUGens_supernova | present (not opened) |
| Filters | RLPF, RHPF, BPF, MoogFF, LPF, HPF, BLowPass | FilterUGens, FilterUGens_supernova | RLPF, MoogFF .schelp |
| Envelopes | EnvGen, Linen | LFUGens, LFUGens_supernova | EnvGen .schelp |
| Smoothing | Lag, VarLag | FilterUGens, FilterUGens_supernova | Lag, VarLag .schelp |
| VCA / mixing | `*` (BinaryOpUGen), Sum3, Select, Pan2 | BinaryOpUGens, MulAddUGens (Sum3), OscUGens (Select), PanUGens (Pan2), plus _supernova twins | Pan2, Select .schelp |
| Mix | Mix | sclang class, not a UGen | Mix .schelp |
| Delay / FX | DelayC, CombC, AllpassC | DelayUGens_supernova | not opened |
| Output | OffsetOut | IOUGens, IOUGens_supernova | OffsetOut .schelp (sample-accurate bus write) |

Notes: `SelectX` was not found as a plugin string, but `HelpSource/Classes/SelectX.schelp` exists, so it may live in another binary or be unregistered; not resolved. `Mix` is an sclang class built from `Sum` and `*`, so a compiler emits those, not `Mix`. An LFO is an oscillator at control rate (`.kr`) of one of the above. A VCA is `*`, not a separate UGen.

## Options and trade-offs

**A. Fixed module library, graph as data (recommended shape).** A patch is a list of module instances and cables. The compiler maps each module type to a fixed sclang fragment with named inputs, sums cables into the next input, and ends with `OffsetOut.ar`. The body text comes only from the compiler's templates, never from patch data. Pros: the def grammar is closed, so the safety rule is checkable by a test; size can be bounded per module. Cons: each module type is a hand-written template; cables must be topologically sorted; no feedback without an explicit delay module.

**B. Generate sclang text from the graph directly.** Same compiler, but template strings assembled from user-named fields. Rejected: user data would reach the interpreter as code, against the hard rule on sclang eval from user data.

**C. Share the NodeProxy model (JITLib).** `NodeProxy` and `Ndef` (`HelpSource/Classes/NodeProxy.schelp`, `Ndef.schelp`) replace sources while they play and crossfade by `fadeTime`. Prior art for live replacement, but the proxy takes sclang source (a function or a Pbind), so using it means evaluating sclang. It is a model to copy (named slots, crossfade on replace), not a runtime to use.

**D. VCV Rack-style module model.** Modules with typed ports and a cable graph, processed in a fixed order. Same shape as A; the difference is per-sample C++ processing in Rack versus a single SynthDef here. Nothing in the repo maps to it directly.

## Open decisions for the pillar grill

1. Module set for v1 (table above is a starting list). Is an LFO a module, or an oscillator at `.kr`?
2. Graph model: cables by port name or by module index? Is feedback allowed (it would need an explicit delay)?
3. Compile target: one SynthDef per patch (the catalog's `synthDef` string gets a generated name) or one fixed def with a per-patch switch? The size cap points to one def per patch with a module budget.
4. Size budget per module: a measured cost per module template on SC 3.14.1, plus a patch-level cap enforced before install, not only by the install eval's refusal.
5. Storage: a new `patches` key in presets.json (store version bump) or a separate file; does a patch sit in the engine catalog or beside it?
6. Reserved names: a graph's param ids must not reuse `RESERVED_CONTROLS`; the compiler refuses them as `assertControlName` does (`synthdefs.ts:117-123`).
7. Install path: a graph def joins `buildInstallCode`'s eval, or gets its own eval on patch change (and how a patch swap interacts with a playing voice under the CmdPeriod rules).
8. Whether a patch engine takes one of the seven engine slots or a new id in `ENGINE_IDS` (`catalog.ts:20-27`).
9. Panel control: a patch's knobs are catalog params (so the existing knob path works), which means the param set is generated per patch.

## Unverified

- Def sizes for any proposed module: not measured. The 15.2 KB (current additive) and 23 KB (pre-rewrite write-out) figures are the repo's own comments (`defs/additive.ts:8-19`); no SC boot was run, as instructed.
- UGen presence is a binary string match against each `.scx`, not a registration test; plugin names can also appear in other binaries. A boot test would confirm each name registers.
- `SelectX` was not found as a plugin string; `Mix` is sclang, not a UGen. Not checked further.
- No npm facts were needed: no new dependency is proposed, and CLAUDE.md forbids native Node modules. No `npm view` lookups were run for prior-art libraries.
- VCV Rack behavior is from general knowledge, not a primary source; no Rack source was read.
- Whether `OffsetOut.ar` is the only bus write a graph body needs (e.g. an FX send) was not checked against the effects research branch.
