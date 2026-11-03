# Control-bus modulation: base value vs modulator, `/n_map`, CmdPeriod

Research ticket #84 of map #83 (effects and modulation). Output feeds the modulators build ticket.

Source key (repo paths are relative to the repo root):

- `HS:` `/Applications/SuperCollider.app/Contents/Resources/HelpSource/` (SC 3.14.1 help)
- `SCL:` `/Applications/SuperCollider.app/Contents/Resources/SCClassLibrary/` (SC class library sources)
- `packages/sc-core/src/...` (this repo)

## Question

How should a modulated param combine the knob's base value with a modulator, given that a later `/n_set` unmaps an `/n_map`ped control? Sub-questions:

1. Compare (a) the modulator node writes base + depth·signal to a bus and the knob sets the modulator's base; (b) a per-control modulation input in the generated preamble (cost against the 16 383-byte cap); (c) a summing node per assignment.
2. Do control-bus values and `/n_map` survive CmdPeriod (nodes freed, buses not)?
3. How many control buses does scsynth have by default?
4. Does a voice spawned after a map inherit nothing?
5. How does an `/n_map` on a group apply to voices that start later?

## Answer

- **Unmap on set (confirmed, HS).** `/n_map` maps controls to a bus; "Any n_set, n_setn and n_fill command will also unmap the control." (`HS:Reference/Server-Command-Reference.schelp:259-269`, also `/n_mapn` 271-282.) So any knob path that `/n_set`s a mapped control silently drops the modulation. The knob must never write a control that is mapped.
- **Rack already does exactly that.** `#retune` sends `/n_set` on the whole engine group, which applies to every voice in the group (`packages/sc-core/src/engines/rack.ts:1243-1252`). A group `/n_set` also unmaps any mapped control in those voices (per the rule above). Any option that maps a live param therefore needs the rack to route that param's knob writes elsewhere.
- **Group map applies to current children only (HS, partly inferred).** `/n_map` on a group "maps the controls of every node in the group" (`HS:Classes/Node.schelp:150`; Reference line 269). The help does not say what happens to nodes created later. The sources only describe the act of mapping at send time.
- **Voices inherit nothing (inferred, unmeasured in scsynth).** The help does not describe inheritance either way. The rack spawns each voice with `/s_new` and an explicit param dictionary (`rack.ts:1186-1188`, `#spawnParams` 1223-1239). No `/n_map` exists anywhere in `packages/` (grep returned none). A voice mapped on a group before its spawn is not mapped by that fact alone; each voice needs its own `/n_map` after its `/s_new`, either in the same bundle using the explicit id or via `-1`, which "refers to the most recently created node by /s_new" (Reference line 393).
- **CmdPeriod frees nodes, not buses.**
  - `Server.freeAll` sends `/g_freeAll 0` then `/clearSched` and touches no bus (`SCL:Common/Control/Server.sc:1186-1188`).
  - `Clock.cmdPeriod` calls `clear(false)` on every scheduler and stops the non-permanent clocks (`SCL:Common/Core/Clock.sc:194-199`). That snippet does not show the registered CmdPeriod actions. The order between them is taken from `bootstrap.ts:413-417`, whose comment says `CmdPeriod.run` calls its objects before `Server.freeAll` sends `/clearSched`. The `CmdPeriod.sc` source was not read.
  - `Bus.free` only returns indices to the allocator, and clears a control bus only when `clear == true` (`SCL:Common/Control/Bus.sc:207-215`). CmdPeriod does not call it.
  - So the client-side bus allocation survives CmdPeriod, and the nodes (modulators, maps, voices) are freed. Whether the control-bus *values* survive scsynth's `/g_freeAll` is not stated in any source read here (see Unverified).
  - The repo's `~usynSpawnTree` rebuilds the engine groups and master on boot and on every CmdPeriod (`packages/sc-core/src/lang/bootstrap.ts:287-292`, registered by `ServerTree.add` at 414 and `CmdPeriod.add` at 417). Any modulator node must therefore be re-created from that tree, and every voice map re-applied by the rack after the rebuild.
- **Default control-bus count: 16 384 (confirmed).** `numControlBusChannels` defaults to 16384 (`SCL:Common/Control/Server.sc:66`; `HS:Classes/ServerOptions.schelp:74-75`). The repo does not set it: `opts.*` in `packages/sc-core/src/lang/bootstrap.ts:297-303` covers output/input channels, maxLogins, numWireBufs, memSize, bindAddress, restrictedPath and ugenPluginsPath only. The default applies.
- **One server-wide bus pool.** Control buses are a single pool per server, shared by all clients. The rack allocates none today, so the whole pool is free for modulation.

### Seams in the code

| Seam | Location | Relevance |
|---|---|---|
| Reserved controls | `packages/sc-core/src/engines/catalog.ts:33-46` | `freq gate amp bend mod out pan buf tableBase numTables glide glideFrom` are rack-owned. The modulation path must not map these without changing the rack's voice sets. |
| Generated preamble | `packages/sc-core/src/engines/synthdefs.ts:162-171` (`controlPreamble`) | One `var <id> = \<id>.kr(<default>);` per catalog param. A def-side modulation input (option b) would be generated here. |
| Reserved declarations | `synthdefs.ts:106-111` (`reservedFor`), 149-153 (`reservedDeclaration`) | `freq` carries the glide; `gate` carries the latch. |
| Glide lag as a template | `synthdefs.ts:146` (`GLIDE_LAG`) | Precedent for a control-rate expression built into the def. |
| Byte cap | `synthdefs.ts:49` (`MAX_SYNTHDEF_BYTES = 16_383`); install refusal at `synthdefs.ts:202-203` | Over the cap, the def is refused with a named failure; the boot does not stall. |
| Retune path | `packages/sc-core/src/engines/rack.ts:1243-1252` (`#retune`, coalesced in a 16 ms window via `ParamCoalescer` and `KNOB_WINDOW_MS`, `param-coalescer.ts:2`, 12-50) | Group `/n_set`. This is the seam that would unmap a mapped control in every voice. |
| Note retune | `rack.ts:1143-1146` (doc), `rack.ts:1175-1182` | Per-node `/n_set freq`. Also unmaps `freq` if mapped. |
| Voice spawn | `rack.ts:1186-1188` (`port.sNew` / `sNewMessage` at 1195 with `ADD_TO_TAIL`, `engineGroupId`) and `rack.ts:1223-1239` (`#spawnParams`) | Where a per-voice `/n_map` (or `-1` reference) would go. |
| Group layout | `packages/sc-core/src/server/layout.ts:23`, `33-37` (`ENGINES_GROUP`, `engineGroupId`) | Each engine has its own group. A group-level map would hit only that engine's voices. |
| Tree rebuild after CmdPeriod | `packages/sc-core/src/lang/bootstrap.ts:215-217` (`treeGroups`), `287-292` (`~usynSpawnTree`), `413-417` | Where a modulator node would be re-created after CmdPeriod. |
| Current rack contract for live params | `rack.ts:346-347` (doc: "every voice spawns with the rack's full current params … a knob `/n_set`s its engine group") | Documents that knob → group `/n_set` is the design today. Any mapping change must amend this contract. |

## Options

Notation: "bytes" means the per-def increase, estimated from the preamble template (`synthdefs.ts:150-171`). I did not measure it (see Unverified).

### (a) Modulator node writes `base + depth·signal` to a control bus; knob sets the modulator's base

- Mechanics: one modulator node per source (LFO, envelope and so on) writes `base + depth * sig` to an allocated control bus. Each modulated voice param gets an `/n_map` to that bus. The knob's `/n_set` goes to the modulator's own base control, not to the voice.
- Def-byte cost: **no change** to voice defs. The only cost is the modulator def itself (small, one per source type).
- Unmap interaction: the voice param is mapped, so the rack must never `/n_set` that param on the voice. `#retune` (`rack.ts:1243`) must skip mapped params and route them to the modulator's base. This is the main code change.
- Per-voice cost: one `/n_map` per voice per mapped param, sent after the `/s_new` (in the same bundle, using the explicit id or `-1`, Reference line 393).
- CmdPeriod: buses survive (allocation side); the modulator and maps are freed; `~usynSpawnTree` must re-create the modulator; the rack must re-map all voices after the rebuild (its live-voice state is gone).
- Scale: a shared modulator per engine group means one bus per (source, param) pair, drawn from the 16 384 pool.

### (b) Per-control modulation input in the generated preamble

- Mechanics: each modulatable control gets a second control (for example a bus index) and an `In.kr` term, so the def computes `base + depth * In.kr(bus)` itself. No `/n_map` at all.
- Def-byte cost: the preamble grows by one declaration plus one term per modulatable param. The existing per-param declaration is `var X = \X.kr(D);` (`synthdefs.ts:166`); the modulation adds a second declaration and an expression for each such param. Exact bytes are unmeasured; the rough scale is tens of bytes per modulatable param.
- Cap pressure: the cap is 16 383 bytes per def (`synthdefs.ts:49`), enforced by the installer (`synthdefs.ts:202-203`). The case to measure first is the largest engine with many modulatable params. Over the cap, that engine's def is refused.
- Unmap interaction: none. The knob path (`#retune`, group `/n_set`) is unchanged and does not unmap anything, since no `/n_map` is used.
- CmdPeriod: the def's mod input is a bus index, so the modulator must still be re-created; voices need no re-map (the sum is inside the def, so a fresh voice reads the bus again).
- The reserved-name rule (`catalog.ts:33-46`, `assertControlName`) needs extending to the new mod-input control names.

### (c) Summing node per assignment

- Mechanics: for each (source → param) assignment, one summing node reads the base (a control on the sum node, which the knob `/n_set`s) and the modulator bus, and writes the result to an output bus that the voice param then maps to.
- Def-byte cost: none on voice defs; one small sum def.
- Unmap interaction: the voice param is still mapped, so the same routing rule as (a) applies: the knob writes the sum node's base, not the voice.
- Per-voice cost: one extra node per assignment per voice (or per engine group if shared), plus the map.
- CmdPeriod: the sum nodes are freed and must be re-created by the tree rebuild, as in (a).
- Relative to (a), it adds one node and one bus per assignment, and keeps the base value where the sum is computed.

### Comparison

| | (a) modulator writes bus | (b) def-side input | (c) summing node |
|---|---|---|---|
| Voice def bytes | unchanged | grows per modulatable param (cap risk) | unchanged |
| Needs `/n_map` | yes, per voice/param | no | yes, per voice/param |
| Group `/n_set` retune unmaps | yes, must route around | no | yes, must route around |
| Extra nodes per assignment | 0 (shared modulator) | 0 | 1 |
| Buses per assignment | 1 | 0 | 1 |
| CmdPeriod | nodes freed; re-tree + re-map | nodes freed; re-tree only | nodes freed; re-tree + re-map |
| Code change | rack `#retune` / `#spawnParams` / bootstrap tree | `synthdefs.ts` preamble + `catalog.ts` names | rack + bootstrap tree |

## Recommendation

Option (a): the modulator writes `base + depth·signal` to a control bus, and the knob writes the modulator's base. It keeps every voice def at its current byte size and uses scsynth's native mapping. The cost is a rack rule: a mapped param's knob writes go to its modulator, not to the voice group, and every voice spawn carries an `/n_map` (in-bundle, using the explicit id). The build ticket should:

1. Add a per-(engine, param) mapped set in the rack. `#retune` routes mapped params to the modulator base and only unmapped params to the group `/n_set`.
2. Map each voice after its `/s_new`, in the same bundle, and re-map every live voice after the post-CmdPeriod rebuild.
3. Re-create the modulator nodes from `~usynSpawnTree`.
4. Re-map after the rebuild only when its `/usyn/master` reply arrives (`bootstrap.ts:293`), never on a timer (CLAUDE.md reply-driven rule). Keep the arp stopped before any CmdPeriod. A steal or release of a still-pending mapped voice goes through the scheduled path, never a bare `/n_map`.

Fallback: if the measured preamble growth of (b) for the largest engine stays well under the 16 383-byte cap, (b) removes the unmap problem entirely and is simpler at the rack. Measure before choosing.

## Open decisions

1. Shared modulator per engine group (one bus per source, many voices) versus one modulator per voice (one bus per voice per source). Shared is cheaper in buses; per-voice is simpler for CmdPeriod and voice steal.
2. Whether the group-level `/n_map` (which applies to current children only) is used at all, or only per-voice maps. Recommendation: per-voice only, to avoid the "current children" ambiguity.
3. Whether `numControlBusChannels` stays at the default 16 384, given the bus pool is shared server-wide.
4. Whether the knob's live writes stay coalesced (16 ms window, `param-coalescer.ts:2`) when they go to a modulator base instead of the group.

## Unverified

- **Whether control-bus values survive CmdPeriod on the scsynth side.** Client sources show only that allocation survives (`Bus.sc:207-215`, `Server.sc:1186-1188`). Whether scsynth zeroes control buses on `/g_freeAll` or `/clearSched` is not in the help or class sources read here. It needs a run on scsynth 3.14.1, which this reading ticket does not do.
- **Whether a group `/n_map` applies to nodes created later.** The help says it maps "every node in the group" at send time (`Node.schelp:150`); the behaviour for later nodes is not stated. Assumed no (no inheritance), to be confirmed on scsynth.
- **Exact def-byte cost of option (b).** Not measured. It would need the installed defs built and sized (`buildInstallCode`, `synthdefs.ts:179-206`), which needs sclang. Not done, since the ticket forbids booting SC.
- **Interaction of `/n_map` with the rack's glide path.** `GLIDE_LAG` (`synthdefs.ts:146`) reads `freq` once per synth start, so a mapped `freq` would change that. Not analysed beyond noting that reserved controls should not be mapped.
- **Bundle ordering of `/s_new` plus `/n_map(-1, …)`.** The help documents `-1` (Reference line 393), but the same-bundle ordering guarantee was not confirmed on scsynth. Partial evidence: `synthdefs.ts:137-146` (`GLIDE_LAG`) says a `/s_new` and a `/n_set` in one bundle take effect at the synth's first block, and that this was measured on scsynth 3.14.1. That covers `/n_set` only, not `/n_map`.
