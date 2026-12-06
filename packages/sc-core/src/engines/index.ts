/**
 * `@usyn/sc-core/engines` — the browser-safe entry (zod + data, no `node:*`)
 * the renderer, the MCP server and sc-core itself share.
 */
export {
  clampParam,
  defaultParams,
  ENGINE_IDS,
  ENGINES,
  type EngineDef,
  type EngineId,
  type EngineNeed,
  getEngine,
  type MacroDef,
  PARAM_GROUPS,
  type ParamCurve,
  type ParamDef,
  type ParamGroup,
  type ParamKind,
  type ParamScope,
  type ParamUnit,
  type PresetDef,
  presetParams,
  presetPerformance,
  RESERVED_CONTROLS,
  type SynthDefSelector,
  synthDefFor,
  synthDefNames,
} from './catalog.js'
export {
  ARP_SOURCE,
  type EngineCommand,
  type EngineCommandInput,
  type EngineOp,
  engineCommandSchema,
  engineIdSchema,
  isPedalOp,
  MAX_PLAY_NOTES,
  MAX_PLAY_SECONDS,
  MAX_PRESET_NAME,
  PEDAL_OPS,
  type PedalOp,
  splitEngineParams,
} from './commands.js'
// FM 4's routing table (pure data): the engine panel draws the chosen algorithm (#216).
export { FM4_ALGORITHMS, type Fm4Algorithm } from './defs/fm4.js'
export * from './mix/index.js'
export {
  clampValue,
  fromNorm,
  type ParamRange,
  quantize,
  toNorm,
} from './param-math.js'
export * from './perform/index.js'
export {
  factoryLookalike,
  factoryPreset,
  looksAlike,
  normalizeParams,
  normalizePresetName,
  type PresetEntry,
  type PresetListing,
  type PresetStatus,
  sameName,
  sameParams,
} from './presets.js'
export * from './randomize.js'
export {
  SLICE_BASE_NOTE,
  SLICE_CONTROLS,
  SLICE_ENGINE,
  SLICE_MAX,
  SLICE_MIN_GAP,
  SLICE_NONE,
  type SliceBlock,
  type SliceSpan,
  sliceBlockFrom,
  sliceEqualPoints,
  sliceIsKit,
  sliceNote,
  sliceOfNote,
  slicePoints,
  sliceSame,
  sliceSpans,
  sliceStale,
} from './slices.js'
export { isTrackSource, TRACK_SOURCE_PREFIX, trackSource } from './track-source.js'
