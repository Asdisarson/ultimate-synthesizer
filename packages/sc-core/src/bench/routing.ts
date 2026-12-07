/**
 * Connections onto a modulator's own params (#238). A connection onto a
 * processor's param runs as one node. One onto a modulator's param runs once
 * for every node that modulator runs as, so each of them is moved on its own;
 * the same holds one level up, and so on. These two checks keep that finite:
 * no loop, and a cap on how many nodes the connections make together.
 * Pure and browser-safe.
 */

/** The most nodes all connections may run as together. */
export const MAX_CONNECTION_NODES = 128

interface Edge {
  readonly from: string
  readonly to: { readonly module: string }
}

/**
 * Would a connection from the modulator `from` onto the modulator `target`
 * close a loop: is `from` already moved, directly or through others, by `target`?
 */
export function closesLoop(connections: readonly Edge[], from: string, target: string): boolean {
  const seen = new Set<string>()
  const queue = [target]
  while (queue.length > 0) {
    const at = queue.pop() as string
    if (at === from) return true
    if (seen.has(at)) continue
    seen.add(at)
    // Everything `at` moves is moved by `target` too.
    for (const edge of connections) if (edge.from === at) queue.push(edge.to.module)
  }
  return false
}

/**
 * How many nodes the connections run as together. `isModulator` says whether
 * an id is a modulator's; the connections must hold no loop.
 */
export function connectionNodeCount(
  connections: readonly Edge[],
  isModulator: (id: string) => boolean,
): number {
  const nodesOf = new Map<string, number>()
  /** The nodes the modulator `id` runs as: one for every node of every connection from it. */
  const runs = (id: string): number => {
    const known = nodesOf.get(id)
    if (known !== undefined) return known
    nodesOf.set(id, 0)
    let total = 0
    for (const edge of connections) if (edge.from === id) total += nodes(edge)
    nodesOf.set(id, total)
    return total
  }
  const nodes = (edge: Edge): number => (isModulator(edge.to.module) ? runs(edge.to.module) : 1)
  return connections.reduce((sum, edge) => sum + nodes(edge), 0)
}
