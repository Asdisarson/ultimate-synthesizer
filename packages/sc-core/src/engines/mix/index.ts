/**
 * The mix's browser-safe logic (#83): channel strip state and the controls
 * each strip node is sent, the inserts' catalog, the returns and the master section's settings. The renderer,
 * main and the MCP share it.
 */

export {
  applyInsertPatch,
  defaultInsertParams,
  INSERT_TYPES,
  type Insert,
  type InsertParamSpec,
  type InsertPatch,
  type InsertType,
  insertDefName,
  insertParamSpecs,
  insertPatchSchema,
} from './inserts.js'
export {
  applyMasterPatch,
  DEFAULT_MASTER_SECTION,
  isDefaultMasterSection,
  MASTER_RANGES,
  type MasterPatch,
  type MasterSection,
  masterPatchSchema,
} from './master.js'
export {
  applyDelayPatch,
  applyReverbPatch,
  DEFAULT_RETURNS,
  DELAY_DEF_NAME,
  DELAY_MAX_SECONDS,
  DELAY_MIN_SECONDS,
  DELAY_RETURN,
  type DelayPatch,
  type DelayReturn,
  delayPatchSchema,
  delaySeconds,
  RETURN_LEVEL_MAX_DB,
  RETURN_LEVEL_MIN_DB,
  REVERB_RETURN,
  REVERB_TYPES,
  type Returns,
  type ReverbPatch,
  type ReverbReturn,
  type ReverbType,
  reverbDefName,
  reverbPatchSchema,
} from './returns.js'
export {
  applyStripPatch,
  DEFAULT_STRIP,
  defaultStrips,
  STRIP_LEVEL_MAX_DB,
  STRIP_LEVEL_MIN_DB,
  type StripControls,
  type StripPatch,
  type StripState,
  type Strips,
  stripControls,
  stripPatchSchema,
} from './strip.js'
