import { clockSettingsPatchSchema } from '@usyn/sc-core/engines'

/**
 * A clock set must change something, as the WS and MCP `clock` set
 * (clockParamsSchema). Shared by the window's IPC and the control surface's
 * dispatch, which must not import each other.
 */
export const clockSetPatchSchema = clockSettingsPatchSchema.refine(
  (patch) => patch.bpm !== undefined || patch.source !== undefined,
  'a clock set needs bpm or source',
)
