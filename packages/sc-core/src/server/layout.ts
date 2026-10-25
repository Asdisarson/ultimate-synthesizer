import { ENGINE_IDS, type EngineId } from '../engines/catalog.js'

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
 *   ├─ usyn-master                  root tail: volume, limiter, meters
 *   ├─ usyn-scope-tap 999_990_100   right after the master, while the window watches (#38)
 *   └─ recorder                     Server.record adds at the root tail, after the master
 *
 * Every voice therefore runs before the master chain, and recordings carry the
 * post-limiter mix. The ids sit above sclang's node ids (4 clients × 2^26) and
 * below Node's own blocks (allocators.ts).
 */
export const ENGINES_GROUP = 999_990_000

/**
 * The live display's tap (server/scope-tap.ts): one node per scsynth, placed
 * after the master so it reads what the speakers get. Freed by CmdPeriod with
 * everything else, and placed again on the rebuilt tree.
 */
export const SCOPE_TAP_NODE = 999_990_100

/** The group an engine's voices are spawned into (`/n_set` on it retunes every voice). */
export function engineGroupId(engine: EngineId): number {
  const index = ENGINE_IDS.indexOf(engine)
  if (index === -1) throw new Error(`unknown engine: ${engine}`)
  return ENGINES_GROUP + 1 + index
}

/** Every engine group, in engine-rail order (the order they sit inside ENGINES). */
export function engineGroupIds(): number[] {
  return ENGINE_IDS.map(engineGroupId)
}
