import {
  arpSettingsPatchSchema,
  engineCommandSchema,
  projectSeqSurface,
} from '@usyn/sc-core/engines'
import {
  mixParamsSchema,
  modParamsSchema,
  performParamsSchema,
  seqParamsSchema,
  setVolumeParamsSchema,
} from '@usyn/sc-core/protocol'
import { SNAPSHOT_POST_LINES, type UiSnapshot } from '../../shared/ipc-contract.js'
import {
  projectEngineResult,
  projectSnapshot,
  projectState,
  refusedMixPart,
  refusedSeqPart,
  surfaceChannelRole,
  surfaceEngineRole,
} from '../../shared/surface-policy.js'
import { clockSetPatchSchema } from '../clock-set-schema.js'
import type { InstrumentHost } from '../instrument-host.js'

/**
 * The slice of InstrumentHost a control surface reaches (#98). It holds no
 * `eval`, `boot`, `quit`, `record`, `postLog`, settings or scope method: the
 * surface server cannot call them, by type.
 */
export type SurfaceHost = Pick<
  InstrumentHost,
  | 'stopAll'
  | 'setVolume'
  | 'getState'
  | 'engine'
  | 'snapshot'
  | 'setClock'
  | 'setArp'
  | 'perform'
  | 'setPerform'
  | 'mix'
  | 'mod'
  | 'seq'
  | 'tapClock'
>

/** A call the policy turned away; its message goes back to the page. */
export class SurfaceRefusal extends Error {
  constructor(what: string) {
    super(`${what} is not available from a control surface`)
    this.name = 'SurfaceRefusal'
  }
}

export type SurfaceDispatch = (channel: unknown, args: readonly unknown[]) => Promise<unknown>

/**
 * One surface call: the policy first (`surface-policy.ts`), then the same
 * schemas the window's IPC handlers use (`ipc.ts`), then the host, as origin
 * `surface`. `seq` reads the shared event counter for the snapshot.
 */
export function createSurfaceDispatch(host: SurfaceHost, seq: () => number): SurfaceDispatch {
  return async (channel, args) => {
    const role = surfaceChannelRole(channel)
    if (role !== 'surface' && role !== 'perOp') throw new SurfaceRefusal(String(channel))
    const [first] = args
    // A switch over the allowed channels only; the default is unreachable while
    // the policy and this list agree, and refuses if they ever don't.
    switch (channel) {
      case 'sc:stopAll':
        return host.stopAll()
      case 'sc:setVolume':
        return host.setVolume(setVolumeParamsSchema.parse({ db: first }).db)
      case 'sc:getState':
        return projectState(host.getState())
      case 'sc:getSnapshot': {
        // The seq and the state in one synchronous step, as `sc:getSnapshot` in ipc.ts.
        const snapshot: UiSnapshot = { seq: seq(), ...host.snapshot(SNAPSHOT_POST_LINES) }
        return projectSnapshot(snapshot)
      }
      case 'sc:engine': {
        // The role is read from the parsed command, never the raw request.
        const cmd = engineCommandSchema.parse(first)
        if (surfaceEngineRole(cmd) !== 'surface') {
          throw new SurfaceRefusal(cmd.op === 'presets' ? `presets ${cmd.action}` : cmd.op)
        }
        return projectEngineResult(await host.engine(cmd, 'surface'))
      }
      case 'sc:setClock':
        return host.setClock(clockSetPatchSchema.parse(first))
      case 'sc:tapClock':
        return host.tapClock()
      case 'sc:setArp':
        return host.setArp(arpSettingsPatchSchema.parse(first))
      case 'sc:perform': {
        const request = performParamsSchema.parse(first)
        if (request.action === 'get') return host.perform(request.engine)
        const { action: _set, ...set } = request
        return host.setPerform(set)
      }
      case 'sc:mix': {
        // Per part, from the parsed request: delta listen is the Mac's (#174).
        const request = mixParamsSchema.parse(first)
        const refused = refusedMixPart(request)
        if (refused !== null) throw new SurfaceRefusal(`the mix's ${refused}`)
        return host.mix(request)
      }
      case 'sc:mod':
        return host.mod(modParamsSchema.parse(first))
      case 'sc:seq': {
        // Per part, from the parsed request: only the transport and the mutes (74.13).
        const request = seqParamsSchema.parse(first)
        const refused = refusedSeqPart(request)
        if (refused !== null) throw new SurfaceRefusal(`the sequencer's ${refused}`)
        // The answer is projected: no step, no set name, no position (#136).
        return projectSeqSurface(await host.seq(request, 'surface'))
      }
      default:
        throw new SurfaceRefusal(String(channel))
    }
  }
}
