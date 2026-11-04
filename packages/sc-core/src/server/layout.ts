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
 *   ├─ ENGINES 999_990_000          added right after group 1
 *   │   ├─ subtractive 999_990_001  one child group per engine, in engine-rail order
 *   │   ├─ …
 *   │   └─ physical    999_990_007
 *   ├─ STRIPS 999_990_008           right after ENGINES: one node per engine (#87)
 *   │   ├─ subtractive 999_990_010  reads the engine's private bus, writes the mix (bus 0)
 *   │   ├─ …
 *   │   └─ physical    999_990_016
 *   ├─ usyn-master                  root tail: the master section — EQ, compressor, volume, limiter, meters (#89)
 *   ├─ usyn-scope-tap 999_990_100   right after the master, while the window watches (#38)
 *   └─ recorder                     Server.record adds at the root tail, after the master
 *
 * Every voice writes its engine's private bus (allocators.ts `engineBusFor`)
 * and runs before the strips, which run before the master chain; recordings
 * carry the post-limiter mix. A strip node outside the engine group is what
 * keeps it after every voice: the rack adds voices at their group's tail.
 *
 * The ids sit above sclang's node ids (4 clients × 2^26) and below Node's own
 * blocks (allocators.ts).
 */
export const ENGINES_GROUP = 999_990_000

/**
 * The live display's tap (server/scope-tap.ts): one node per scsynth, placed
 * after the master so it reads what the speakers get. Freed by CmdPeriod with
 * everything else, and placed again on the rebuilt tree.
 */
export const SCOPE_TAP_NODE = 999_990_100

/** The id `first + engine's rail index`: one per engine, in rail order. */
function perEngineId(first: number, engine: EngineId): number {
  const index = ENGINE_IDS.indexOf(engine)
  if (index === -1) throw new Error(`unknown engine: ${engine}`)
  return first + index
}

/** The group an engine's voices are spawned into (`/n_set` on it retunes every voice). */
export function engineGroupId(engine: EngineId): number {
  return perEngineId(ENGINES_GROUP + 1, engine)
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
 * Kept free for the returns' group (#91), which goes right after STRIPS: the
 * strips' own nodes therefore start at STRIPS_GROUP + 2.
 */
export const RETURNS_GROUP_RESERVED = 999_990_009

/** Engine's channel strip node in STRIPS_GROUP: its bus into the mix (#88). */
export function stripNodeId(engine: EngineId): number {
  return perEngineId(RETURNS_GROUP_RESERVED + 1, engine)
}

/** Every strip node, in engine-rail order (the order they sit inside STRIPS_GROUP). */
export function stripNodeIds(): number[] {
  return ENGINE_IDS.map(stripNodeId)
}

/** Insert slots per channel strip (75.2): four, in order, before the strip node. */
export const INSERT_SLOTS = 4

/** The first insert slot's id: past the strips' ids, below the scope tap. */
const FIRST_INSERT_NODE = 999_990_020

/**
 * The node id of `engine`'s insert in `slot` (0–3), constant like every id
 * here. Slots are empty until the inserts land (#90): an insert's node then
 * takes this id, in STRIPS_GROUP just before the engine's strip node, so it
 * processes the engine bus before the strip reads it.
 */
export function insertNodeId(engine: EngineId, slot: number): number {
  if (!Number.isInteger(slot) || slot < 0 || slot >= INSERT_SLOTS) {
    throw new Error(`insert slot ${slot} outside 0..${INSERT_SLOTS - 1}`)
  }
  return FIRST_INSERT_NODE + perEngineId(0, engine) * INSERT_SLOTS + slot
}

/** Every insert slot's id, in rail order, then slot order. */
export function insertNodeIds(): number[] {
  return ENGINE_IDS.flatMap((engine) =>
    Array.from({ length: INSERT_SLOTS }, (_, slot) => insertNodeId(engine, slot)),
  )
}
