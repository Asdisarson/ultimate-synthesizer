import { ENGINE_IDS, type EngineId } from '../engines/catalog.js'
import { type AudioBusSet, createAudioBusSet } from './allocators.js'

/**
 * scsynth's input buses: none, ever — the input side is a zero-input donor
 * device (#65). Node's bus range is derived from it (allocators.ts
 * `nodeAudioBusRange`), so the bootstrap and the session use this one number.
 */
export const BOOT_INPUT_CHANNELS = 0

/**
 * A new scsynth's buses as the bootstrap lays them out for `numOut` output
 * channels: Node's share, each engine's private stereo bus reserved first in
 * rail order — the buses the channel strip nodes read (#87, #88).
 */
export function createSessionBuses(numOut: number): AudioBusSet {
  return createAudioBusSet({ numOut, numIn: BOOT_INPUT_CHANNELS }, ENGINE_IDS.length)
}

/**
 * The engines' home on the server — constant node ids, so Node can `/s_new`
 * into an engine's group and `/n_set` it without asking sclang. The tree, as
 * `~usynSpawnTree` (lang/bootstrap.ts) rebuilds it on boot and after every
 * CmdPeriod:
 *
 *   root 0
 *   ├─ … sclang's default groups (1 is the default target for eval'd synths)
 *   ├─ MODULATION 999_989_999       right before ENGINES: the LFOs, the follower, the macros and the
 *   │                                assignments, control-rate nodes the targets read via /n_map (#92)
 *   ├─ ENGINES 999_990_000          after MODULATION (added right after group 1)
 *   │   ├─ subtractive 999_990_001  one child group per engine, in engine-rail order
 *   │   ├─ …
 *   │   ├─ physical    999_990_007
 *   │   └─ vowel       999_990_020  an engine past the seventh: ids from a block of its own (#193)
 *   ├─ STRIPS 999_990_008           right after ENGINES: one strip per engine (#87, #88)
 *   │   (returns 999_990_009 follows: the reverb and the delay the strips send to, #91)
 *   │   ├─ (subtractive's inserts)  up to four, slot order, just before its strip (#90)
 *   │   ├─ subtractive 999_990_010  reads the engine's private bus, writes the mix (bus 0)
 *   │   ├─ …
 *   │   ├─ physical    999_990_016
 *   │   └─ vowel       999_990_040
 *   ├─ BENCH 999_990_060            right after STRIPS: the Bench's chain, on a bus of its own, joins the mix (#231)
 *   ├─ (RETURNS 999_990_009: the duck detector first, then the returns' inserts 999_990_017, then the returns)
 *   ├─ MASTER INSERTS 999_990_018   right after RETURNS: the master's insert chain, on the mix (#190)
 *   ├─ usyn-master                  root tail: the master section — EQ, compressor, volume, limiter, meters (#89)
 *   ├─ usyn-scope-tap 999_990_100   right after the master, while the window watches (#38)
 *   ├─ RECORDER 999_990_101         the root tail's first group: `/usyn/record` puts the recorder in it (#133)
 *   └─ CLICK 999_990_102            the root tail's last group: the metronome's click, after the recorder (#133)
 *
 * Every voice writes its engine's private bus (allocators.ts `engineBusFor`)
 * and runs before the strips, which run before the master chain; recordings
 * carry the post-limiter mix, and never the click (below). A strip node outside the engine group is what
 * keeps it after every voice: the rack adds voices at their group's tail.
 *
 * The ids sit above sclang's node ids (4 clients × 2^26) and below Node's own
 * blocks (allocators.ts).
 */
export const ENGINES_GROUP = 999_990_000

/**
 * The modulation group (#92), right before ENGINES so a source and its
 * assignments have written their buses before the voices, inserts and strips
 * read them in the same block (the follower, after its strip, is a block
 * behind). Node-owned nodes, spawned on every new tree (engines/modulation.ts).
 */
export const MODULATION_GROUP = 999_989_999

/**
 * The live display's tap (server/scope-tap.ts): one node per scsynth, placed
 * after the master so it reads what the speakers get. Freed by CmdPeriod with
 * everything else, and placed again on the rebuilt tree.
 */
export const SCOPE_TAP_NODE = 999_990_100

/**
 * Where the metronome's click enters the signal path (#133), and why the
 * recorder never hears it. `Server.record` adds its recorder synth at the tail
 * of whatever group it is given (the root, when none is) and reads the hardware
 * buses 0…numOut-1, so a click written to bus 0 by any node before it would be
 * in every take. Two groups at the root tail, in this order, make the order
 * certain: RECORDER (`/usyn/record` passes it as the recorder's `node`) and then
 * CLICK. The recorder reads bus 0 after the master and its limiter, as it always
 * did; the click synth is added to CLICK, runs after the recorder in the same
 * block and adds itself to bus 0, so it reaches the speakers and nothing that
 * was recorded. Both are built by `~usynSpawnTree` right after `usyn-master`,
 * and so are rebuilt after a CmdPeriod. Eval'd code that adds a synth at the
 * root tail after the boot lands after both: it is no longer in a recording.
 */
export const RECORDER_GROUP = 999_990_101
export const CLICK_GROUP = 999_990_102

/**
 * The first seven engines' ids are `first + rail index`, as they always were
 * (groups 999_990_001…007, strips 999_990_010…016). Those two runs are packed
 * against STRIPS 008, RETURNS 009 and the insert groups 017 and 018, so an
 * engine past the seventh (#193) takes its ids from a block of its own, by its
 * index past the seventh: groups from 999_990_020, strips from 999_990_040.
 * Twenty each, well under the scope tap's 999_990_100.
 */
const PACKED_ENGINES = 7
export const LATER_ENGINE_GROUPS = 999_990_020
export const LATER_STRIP_NODES = 999_990_040
const LATER_ENGINES_MAX = 20

function perEngineId(first: number, later: number, engine: EngineId): number {
  const index = ENGINE_IDS.indexOf(engine)
  if (index === -1) throw new Error(`unknown engine: ${engine}`)
  if (index < PACKED_ENGINES) return first + index
  if (index - PACKED_ENGINES >= LATER_ENGINES_MAX) throw new Error(`no node ids left for ${engine}`)
  return later + (index - PACKED_ENGINES)
}

/** The group an engine's voices are spawned into (`/n_set` on it retunes every voice). */
export function engineGroupId(engine: EngineId): number {
  return perEngineId(ENGINES_GROUP + 1, LATER_ENGINE_GROUPS, engine)
}

/** Every engine group, in engine-rail order (the order they sit inside ENGINES). */
export function engineGroupIds(): number[] {
  return ENGINE_IDS.map(engineGroupId)
}

/**
 * The channel strips' group, right after ENGINES (#87): one `usyn-strip` node
 * per engine (#88). An engine's inserts (#90) go just before its strip node.
 */
export const STRIPS_GROUP = 999_990_008

/**
 * The returns' group (#91), right after STRIPS and before the master: the
 * reverb and the delay, Node-owned nodes the rack spawns on every new tree
 * (engines/returns.ts). The strips' own nodes start right after it.
 */
export const RETURNS_GROUP = 999_990_009

/**
 * The Bench's group (#231), right after STRIPS and before RETURNS: its
 * processors in chain order on the Bench's own bus, its output node last,
 * adding that bus to the mix ahead of the master's inserts. Node-owned nodes
 * (bench/bench.ts), spawned on every new tree. An id from the gap between the
 * later strips' block and the scope tap.
 */
export const BENCH_GROUP = 999_990_060

/**
 * The returns' insert chains (#190): a group at the head of RETURNS, so an
 * insert on a return's bus always runs before that return, whenever either
 * was built. And the master's chain: a group right after RETURNS, before
 * `usyn-master`, on the mix itself. Both hold Node-owned insert nodes; the
 * ids sit right after the strips' (999_990_010…016).
 */
export const RETURN_INSERTS_GROUP = 999_990_017
export const MASTER_INSERTS_GROUP = 999_990_018

/** Engine's channel strip node in STRIPS_GROUP: its bus into the mix (#88). */
export function stripNodeId(engine: EngineId): number {
  return perEngineId(RETURNS_GROUP + 1, LATER_STRIP_NODES, engine)
}

/** Every strip node, in engine-rail order (the order they sit inside STRIPS_GROUP). */
export function stripNodeIds(): number[] {
  return ENGINE_IDS.map(stripNodeId)
}

/**
 * Insert slots per channel strip (75.2): four, in order. An insert's node sits
 * in STRIPS_GROUP just before its engine's strip node, slot order, so it
 * processes the engine bus before the strip reads it (#90). Its id comes from
 * the effect node allocator (allocators.ts), never reused: a removed insert still
 * fading out can't share an id with the one taking its slot.
 */
export const INSERT_SLOTS = 4
