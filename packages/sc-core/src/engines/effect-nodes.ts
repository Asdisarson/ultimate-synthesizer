import { ntpTimetag } from '../osc/timetag.js'
import type { OscMessage } from '../osc/types.js'

/** The slice of a port a retire needs. */
export interface RetirePort {
  nSet(nodeId: number, params: Record<string, number>): void
  nFree(nodeId: number): void
  sendBundle(timetag: bigint, messages: readonly OscMessage[]): number
}

/**
 * Fade `nodes` out (their `control` to 0: an insert's `bypass` goes to 1, so
 * `value` says which) and free them once the fade is done, by a bundle
 * timetagged `afterMs` ahead — a schedule, not a readiness guess. A bundle
 * that can't go out (scsynth's queue full) frees them at once instead: a
 * click at worst, never a node left behind. Inserts (#90) and returns (#91)
 * retire this way.
 */
export function retireNodes(
  port: RetirePort,
  nodes: readonly number[],
  opts: {
    readonly control: string
    readonly value: number
    readonly afterMs: number
    readonly now: number
  },
): void {
  for (const node of nodes) port.nSet(node, { [opts.control]: opts.value })
  try {
    port.sendBundle(
      ntpTimetag(opts.now + opts.afterMs),
      nodes.map((node): OscMessage => ({ address: '/n_free', args: [node] })),
    )
  } catch (err) {
    console.error(
      `[usyn] could not schedule the free of ${nodes.length} fading node(s), freeing now: ${err instanceof Error ? err.message : String(err)}`,
    )
    for (const node of nodes) port.nFree(node)
  }
}
