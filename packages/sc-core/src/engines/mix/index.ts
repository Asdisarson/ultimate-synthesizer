/**
 * The mix's browser-safe logic (#83): channel strip state and the controls
 * each strip node is sent. The renderer, main and the MCP share it.
 */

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
